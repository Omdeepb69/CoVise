import type { NormalizedSystem } from "@covise/core";
import { isExternal, type Dependency } from "../connections.js";
import type { GeneratedFile } from "../types.js";
import { pyImports } from "./imports.js";
import { healthPy, middlewarePy } from "./service.js";
import { doc, file, type PythonContext } from "./shared.js";

export const SAGA_TABLE = "covise_saga";
export const SAGA_EVENT_TABLE = "covise_saga_event";

export function sagaDdl(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS "${schema}".${SAGA_TABLE} (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    step INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    data JSONB NOT NULL,
    results JSONB NOT NULL DEFAULT '{}'::jsonb,
    error TEXT,
    carrier JSONB NOT NULL DEFAULT '{}'::jsonb,
    next_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease_token TEXT,
    lease_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ${SAGA_TABLE}_due
    ON "${schema}".${SAGA_TABLE} (next_at) WHERE status IN ('running', 'compensating');
CREATE TABLE IF NOT EXISTS "${schema}".${SAGA_EVENT_TABLE} (
    id BIGSERIAL PRIMARY KEY,
    saga_id TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    step TEXT,
    kind TEXT NOT NULL,
    detail TEXT
);
CREATE INDEX IF NOT EXISTS ${SAGA_EVENT_TABLE}_saga
    ON "${schema}".${SAGA_EVENT_TABLE} (saga_id, id)`;
}

const num = (ctx: PythonContext, key: string, fallback: number) => {
  const v = ctx.node.config[key];
  return typeof v === "number" ? v : fallback;
};

function enginePy(ctx: PythonContext): string {
  const sessions = `resources.${ctx.sql!.ident}_sessions`;
  const http = ctx.deps.some((d) => d.protocol === "http");
  return `${doc(`Saga engine for ${ctx.node.id}: runs the sagas defined in app/sagas.py.

A saga is a list of steps, each a call to another service with an optional
compensation that undoes it. The engine keeps every saga's state in the
${SAGA_TABLE} table, so a crash or redeploy resumes where it stopped.

How a step runs:
- A replica claims a due saga with a lease (FOR UPDATE SKIP LOCKED), commits,
  then runs the step outside any transaction. If the replica dies, the lease
  expires after the step timeout plus 15 s and another replica runs the step again.
- Every call carries Idempotency-Key: <saga id>:<step> (":undo" for compensations),
  so a step that runs twice does its work once at a participant that honours keys.
- Results are written only by the lease holder (a fencing token), so a replica
  that lost its lease cannot overwrite newer progress.

What happens on failure:
- Retry (timeouts, 5xx, 429, 409 while the participant is still busy with the same
  key, an open circuit): the step is tried again with backoff, up to MAX_ATTEMPTS.
- Fail (any other 4xx, or an error in your step code): no retry.
- Either way, the saga then compensates: completed steps are undone in reverse.
  A step whose outcome is unknown (it kept timing out) is compensated too, so
  compensations must cope with "there was nothing to undo" (404 counts as undone).
- A compensation that is refused, or keeps failing UNDO_ATTEMPTS times, stops the
  saga in "failed": a person has to look at it. The history says what was undone.

Limits: a participant that committed and then answered 5xx stores that 5xx under
the key and replays it, so the step keeps failing and the saga compensates.
Polling for due sagas is not traced; each step is, as part of the trace of the
request that started the saga.`)}
import asyncio
import contextlib
import json
import random
import uuid
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Annotated, Any

import httpx
import structlog
from fastapi import APIRouter, Header, HTTPException, Request, status
from opentelemetry import propagate, trace
from opentelemetry.trace import Status, StatusCode
from sqlalchemy import (
    BigInteger,
    Column,
    DateTime,
    Integer,
    MetaData,
    Row,
    Table,
    Text,
    func,
    insert,
    or_,
    select,
    text,
    update,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import insert as pg_insert

${pyImports([
  ...(http ? ["from gen.circuit import CircuitOpen"] : []),
  "from gen.db import SCHEMA",
  "from gen.logging import current_request_id, get_logger",
  "from gen.resources import resources",
  "from gen.telemetry import inject, quiet",
])}

log = get_logger(__name__)
tracer = trace.get_tracer("covise.saga")

MAX_ATTEMPTS = ${num(ctx, "maxAttempts", 4)}
UNDO_ATTEMPTS = 10
STEP_TIMEOUT_SECONDS = ${num(ctx, "stepTimeoutSeconds", 30)}
LEASE_SECONDS = STEP_TIMEOUT_SECONDS + 15
CONCURRENCY = ${num(ctx, "concurrency", 8)}
POLL_SECONDS = 0.5
ACTIVE = ("running", "compensating")
# Saga ids derived from an Idempotency-Key are stable across retries of the start request.
NAMESPACE = uuid.UUID("6f1c8a4e-2b7d-4c1e-9a53-0d3f7e5b9c21")

# Its own metadata, not your models' Base: Alembic autogenerate leaves these tables alone,
# and the migrate job creates them (see migrations/env.py).
_metadata = MetaData(schema=SCHEMA)
sagas = Table(
    "${SAGA_TABLE}",
    _metadata,
    Column("id", Text, primary_key=True),
    Column("name", Text, nullable=False),
    Column("status", Text, nullable=False),
    Column("step", Integer, nullable=False),
    Column("attempts", Integer, nullable=False),
    Column("data", JSONB, nullable=False),
    Column("results", JSONB, nullable=False),
    Column("error", Text),
    Column("carrier", JSONB, nullable=False),
    Column("next_at", DateTime(timezone=True), nullable=False),
    Column("lease_token", Text),
    Column("lease_until", DateTime(timezone=True)),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("updated_at", DateTime(timezone=True), nullable=False),
)
events = Table(
    "${SAGA_EVENT_TABLE}",
    _metadata,
    Column("id", BigInteger, primary_key=True),
    Column("saga_id", Text, nullable=False),
    Column("at", DateTime(timezone=True), nullable=False, server_default=func.now()),
    Column("step", Text),
    Column("kind", Text, nullable=False),
    Column("detail", Text),
)


class Retry(Exception):
    """A failure worth trying again: the participant is down, slow, busy or rate limiting."""

    def __init__(self, message: str, retry_after: float | None = None) -> None:
        super().__init__(message)
        self.retry_after = retry_after


class Fail(Exception):
    """A refusal: trying again cannot help, so the saga compensates."""


def _retry_after(response: httpx.Response) -> float | None:
    try:
        return max(0.0, float(response.headers.get("Retry-After", "")))
    except ValueError:
        return None


@dataclass(frozen=True)
class StepContext:
    """What a step or compensation gets: the saga's input and the results of earlier steps."""

    saga_id: str
    saga: str
    step: str
    data: Mapping[str, Any]
    results: Mapping[str, Any]
    idempotency_key: str
    action_key: str
    compensating: bool = False

    async def call(
        self,
        client: httpx.AsyncClient,
        method: str,
        path: str,
        *,
        json: Any = None,
        key: str | None = None,
    ) -> Any:
        """One HTTP call carrying this step's Idempotency-Key. Returns the JSON body, or None.

        Raises Retry for answers worth retrying and Fail for refusals. In a compensation,
        404 and 410 mean already undone and return None.
        """
        try:
            headers = {"Idempotency-Key": key or self.idempotency_key}
            response = await client.request(method, path, json=json, headers=headers)${
              http
                ? `
        except CircuitOpen as exc:
            raise Retry(f"{exc.dependency} is failing (circuit open)", exc.retry_after) from exc`
                : ""
            }
        except httpx.TransportError as exc:
            raise Retry(f"{method} {path}: {type(exc).__name__}") from exc
        code = response.status_code
        if self.compensating and code in (404, 410):
            return None
        if code in (409, 429) or code >= 500:
            raise Retry(f"{method} {path} answered {code}", _retry_after(response))
        if code >= 400:
            raise Fail(f"{method} {path} answered {code}: {response.text[:200]}")
        return response.json() if response.content else None


Action = Callable[[StepContext], Awaitable[Any]]


@dataclass(frozen=True)
class Step:
    """One local transaction in another service, and how to undo it (None: it cannot be undone)."""

    name: str
    action: Action
    compensate: Action | None = None


@dataclass(frozen=True)
class Saga:
    name: str
    steps: Sequence[Step]

    def __post_init__(self) -> None:
        names = [s.name for s in self.steps]
        if not names:
            raise ValueError(f"saga {self.name} has no steps")
        if len(set(names)) != len(names):
            raise ValueError(f"saga {self.name} has two steps with the same name")


_sagas: dict[str, Saga] = {}


def register(*definitions: Saga) -> None:
    for definition in definitions:
        if definition.name in _sagas:
            raise ValueError(f"two sagas are named {definition.name}")
        _sagas[definition.name] = definition


class KeyReusedError(Exception):
    """The Idempotency-Key already started this saga with different input."""


def _json(value: Any) -> Any:
    return json.loads(json.dumps(value, default=str))


def _in(seconds: float) -> Any:
    return func.now() + text(f"interval '{seconds:.3f} seconds'")


async def start(name: str, data: Mapping[str, Any], *, key: str | None = None) -> tuple[str, bool]:
    """Start saga name with data. Returns its id and whether this call created it.

    With a key, starting again returns the same saga instead of a second one.
    """
    if name not in _sagas:
        raise KeyError(name)
    saga_id = str(uuid.uuid5(NAMESPACE, f"{name}\\x00{key}")) if key else str(uuid.uuid4())
    carrier: dict[str, Any] = {}
    inject(carrier)  # the steps continue the trace of the request that started the saga
    request_id = current_request_id()
    if request_id:
        carrier["x-request-id"] = request_id
    payload = _json(data)
    async with ${sessions}() as session, session.begin():
        created = (
            await session.execute(
                pg_insert(sagas)
                .values(
                    id=saga_id,
                    name=name,
                    status="running",
                    step=0,
                    attempts=0,
                    data=payload,
                    results={},
                    carrier=carrier,
                    next_at=func.now(),
                    created_at=func.now(),
                    updated_at=func.now(),
                )
                .on_conflict_do_nothing(index_elements=["id"])
                .returning(sagas.c.id)
            )
        ).first() is not None
        if created:
            await session.execute(insert(events).values(saga_id=saga_id, kind="started"))
        else:
            existing = await session.scalar(select(sagas.c.data).where(sagas.c.id == saga_id))
            if existing != payload:
                raise KeyReusedError(saga_id)
    if created:
        log.info("saga started", saga=name, saga_id=saga_id)
    return saga_id, created


async def describe(saga_id: str) -> dict[str, Any] | None:
    """A saga's state and history, for GET /sagas/{id}."""
    async with ${sessions}() as session:
        row = (await session.execute(select(sagas).where(sagas.c.id == saga_id))).first()
        if row is None:
            return None
        history = (await session.execute(select(events).where(events.c.saga_id == saga_id).order_by(events.c.id))).all()
    return {
        "id": row.id,
        "saga": row.name,
        "status": row.status,
        "error": row.error,
        "data": row.data,
        "results": row.results,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
        "history": [{"at": e.at, "step": e.step, "kind": e.kind, "detail": e.detail} for e in history],
    }


async def _claim(token: str) -> Row[Any] | None:
    async with ${sessions}() as session, session.begin():
        with quiet():
            due = (
                select(sagas.c.id)
                .where(
                    sagas.c.status.in_(ACTIVE),
                    sagas.c.next_at <= func.now(),
                    or_(sagas.c.lease_until.is_(None), sagas.c.lease_until < func.now()),
                )
                .order_by(sagas.c.next_at)
                .limit(1)
                .with_for_update(skip_locked=True)
                .scalar_subquery()
            )
            return (
                await session.execute(
                    update(sagas)
                    .where(sagas.c.id == due)
                    .values(lease_token=token, lease_until=_in(LEASE_SECONDS))
                    .returning(sagas)
                )
            ).first()


async def _save(row: Row[Any], token: str, values: dict[str, Any], *history: dict[str, Any]) -> bool:
    """Write progress and release the lease, only if this replica still holds it."""
    async with ${sessions}() as session, session.begin():
        result = await session.execute(
            update(sagas)
            .where(sagas.c.id == row.id, sagas.c.lease_token == token)
            .values(**values, lease_token=None, lease_until=None, updated_at=func.now())
        )
        if result.rowcount == 0:
            log.warning("saga lease lost: another replica took over this step")
            return False
        for event in history:
            await session.execute(insert(events).values(saga_id=row.id, **event))
    return True


async def _release(saga_id: str, token: str) -> None:
    with contextlib.suppress(Exception), quiet():
        async with ${sessions}() as session, session.begin():
            await session.execute(
                update(sagas)
                .where(sagas.c.id == saga_id, sagas.c.lease_token == token)
                .values(lease_token=None, lease_until=None)
            )


def _backoff(attempts: int, retry_after: float | None) -> float:
    delay = min(30.0, 0.5 * 2 ** (attempts - 1)) * random.uniform(0.8, 1.2)
    return max(delay, retry_after or 0.0)


def _context(row: Row[Any], step: Step, compensating: bool) -> StepContext:
    action_key = f"{row.id}:{step.name}"
    return StepContext(
        saga_id=row.id,
        saga=row.name,
        step=step.name,
        data=row.data,
        results=row.results,
        idempotency_key=f"{action_key}:undo" if compensating else action_key,
        action_key=action_key,
        compensating=compensating,
    )


async def _compensate_from(row: Row[Any], token: str, index: int, step: str, reason: str) -> None:
    log.warning("saga step failed, compensating", step=step, error=reason)
    await _save(
        row,
        token,
        {"status": "compensating", "step": index, "attempts": 0, "error": reason, "next_at": func.now()},
        {"step": step, "kind": "failed", "detail": reason},
    )


async def _forward(row: Row[Any], token: str, steps: list[Step]) -> None:
    step = steps[row.step]
    span = trace.get_current_span()
    try:
        async with asyncio.timeout(STEP_TIMEOUT_SECONDS):
            result = await step.action(_context(row, step, compensating=False))
    except (Retry, TimeoutError) as exc:
        reason = str(exc) or f"{step.name} took longer than {STEP_TIMEOUT_SECONDS}s"
        span.set_status(Status(StatusCode.ERROR, reason))
        attempts = row.attempts + 1
        if attempts < MAX_ATTEMPTS:
            delay = _backoff(attempts, getattr(exc, "retry_after", None))
            retry_in = round(delay, 2)
            log.warning("saga step failed, will retry", step=step.name, attempt=attempts, error=reason, wait_s=retry_in)
            await _save(
                row,
                token,
                {"attempts": attempts, "error": reason, "next_at": _in(delay)},
                {"step": step.name, "kind": "retry", "detail": reason},
            )
            return
        # The outcome is unknown (the last try may have done the work), so this step is undone too.
        await _compensate_from(row, token, row.step, step.name, f"{step.name} failed {attempts} times: {reason}")
        return
    except Fail as exc:
        span.set_status(Status(StatusCode.ERROR, str(exc)))
        # Refused: it did nothing, so compensation starts at the step before it.
        await _compensate_from(row, token, row.step - 1, step.name, str(exc))
        return
    except Exception as exc:
        span.record_exception(exc)
        span.set_status(Status(StatusCode.ERROR, type(exc).__name__))
        log.exception("saga step raised", step=step.name)
        await _compensate_from(row, token, row.step - 1, step.name, f"{type(exc).__name__}: {exc}")
        return
    results = {**row.results, step.name: _json(result)}
    done = row.step + 1 == len(steps)
    history = [{"step": step.name, "kind": "done"}] + ([{"kind": "completed"}] if done else [])
    saved = await _save(
        row,
        token,
        {"step": row.step + 1, "attempts": 0, "error": None, "results": results, "next_at": func.now()}
        | ({"status": "completed"} if done else {}),
        *history,
    )
    if saved and done:
        log.info("saga completed")


async def _backward(row: Row[Any], token: str, steps: list[Step]) -> None:
    if row.step < 0:
        kept = [s.name for s in steps if s.compensate is None and s.name in row.results]
        detail = "every completed step was undone"
        if kept:
            detail = f"undone, except steps that cannot be undone: {', '.join(kept)}"
        if await _save(row, token, {"status": "compensated"}, {"kind": "compensated", "detail": detail}):
            log.info("saga compensated", kept=kept)
        return
    step = steps[row.step]
    if step.compensate is None:
        history = (
            [{"step": step.name, "kind": "kept", "detail": "no compensation: its effect stays"}]
            if step.name in row.results
            else []
        )
        await _save(row, token, {"step": row.step - 1, "attempts": 0, "next_at": func.now()}, *history)
        return
    span = trace.get_current_span()
    try:
        async with asyncio.timeout(STEP_TIMEOUT_SECONDS):
            await step.compensate(_context(row, step, compensating=True))
    except Fail as exc:
        span.set_status(Status(StatusCode.ERROR, str(exc)))
        log.error("saga compensation refused: a person must finish undoing it", step=step.name, error=str(exc))
        failed = {"step": step.name, "kind": "undo_failed", "detail": str(exc)}
        await _save(row, token, {"status": "failed", "error": str(exc)}, failed)
        return
    except Exception as exc:
        reason = str(exc) or f"undoing {step.name} took longer than {STEP_TIMEOUT_SECONDS}s"
        span.set_status(Status(StatusCode.ERROR, reason))
        attempts = row.attempts + 1
        if attempts >= UNDO_ATTEMPTS:
            log.error("saga compensation keeps failing: a person must finish undoing it", step=step.name, error=reason)
            failed = {"step": step.name, "kind": "undo_failed", "detail": reason}
            await _save(row, token, {"status": "failed", "error": reason}, failed)
            return
        delay = _backoff(attempts, getattr(exc, "retry_after", None))
        log.warning("saga compensation failed, will retry", step=step.name, attempt=attempts, error=reason)
        await _save(
            row,
            token,
            {"attempts": attempts, "error": reason, "next_at": _in(delay)},
            {"step": step.name, "kind": "undo_retry", "detail": reason},
        )
        return
    undone = {"step": step.name, "kind": "undone"}
    await _save(row, token, {"step": row.step - 1, "attempts": 0, "next_at": func.now()}, undone)


async def _advance(row: Row[Any], token: str) -> None:
    definition = _sagas.get(row.name)
    if definition is None:
        reason = f"no saga named {row.name} is registered in app/sagas.py"
        await _save(row, token, {"status": "failed", "error": reason}, {"kind": "failed", "detail": reason})
        return
    steps = list(definition.steps)
    if row.status == "running" and row.step >= len(steps):
        await _save(row, token, {"status": "completed"}, {"kind": "completed"})
        return
    current = steps[row.step].name if 0 <= row.step < len(steps) else None
    carrier = dict(row.carrier or {})
    structlog.contextvars.bind_contextvars(request_id=carrier.get("x-request-id"), saga=row.name, saga_id=row.id)
    undo = row.status == "compensating"
    name = f"saga {row.name}: {'undo ' if undo else ''}{current}" if current else f"saga {row.name}: finish"
    attributes = {"covise.saga": row.name, "covise.saga.id": row.id, "covise.saga.attempt": row.attempts + 1}
    try:
        with tracer.start_as_current_span(name, context=propagate.extract(carrier), attributes=attributes):
            await (_backward if undo else _forward)(row, token, steps)
    finally:
        structlog.contextvars.unbind_contextvars("request_id", "saga", "saga_id")


class Runner:
    """Advances due sagas in the background, CONCURRENCY at a time, for the life of the process."""

    def __init__(self) -> None:
        self._stop = asyncio.Event()
        self._main: asyncio.Task[None] | None = None
        self._work: set[asyncio.Task[None]] = set()

    def start(self) -> None:
        self._stop = asyncio.Event()
        self._main = asyncio.create_task(self._run(), name="saga-runner")

    async def _sleep(self, seconds: float) -> None:
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(self._stop.wait(), seconds)

    async def _run(self) -> None:
        slots = asyncio.Semaphore(CONCURRENCY)
        failures = 0
        while not self._stop.is_set():
            await slots.acquire()
            token = uuid.uuid4().hex
            try:
                row = await _claim(token)
            except Exception as exc:
                slots.release()
                failures += 1
                error = f"{type(exc).__name__}: {exc}"
                log.warning("saga runner cannot reach the database, will retry", error=error, attempt=failures)
                await self._sleep(min(5.0, 0.5 * 2 ** min(failures, 4)))
                continue
            failures = 0
            if row is None:
                slots.release()
                await self._sleep(POLL_SECONDS)
                continue
            task = asyncio.create_task(self._advance(row, token, slots), name=f"saga-{row.id}")
            self._work.add(task)
            task.add_done_callback(self._work.discard)

    async def _advance(self, row: Row[Any], token: str, slots: asyncio.Semaphore) -> None:
        try:
            await _advance(row, token)
        except asyncio.CancelledError:
            await _release(row.id, token)  # shutting down: let another replica take it now
            raise
        except Exception:
            log.exception("saga runner error; the step runs again when its lease expires", saga_id=row.id)
        finally:
            slots.release()

    async def stop(self) -> None:
        self._stop.set()
        if self._main is not None:
            self._main.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._main
        if self._work:
            # Steps in flight get a moment to finish; the rest are released for another replica.
            _, pending = await asyncio.wait(self._work, timeout=5)
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)


runner = Runner()

router = APIRouter(prefix="/sagas", tags=["sagas"])


@router.post("/{name}", status_code=status.HTTP_202_ACCEPTED)
async def start_saga(
    name: str, request: Request, idempotency_key: Annotated[str | None, Header()] = None
) -> dict[str, Any]:
    """Start a saga with the JSON body as its input. Send an Idempotency-Key to make retries safe."""
    if name not in _sagas:
        known = ", ".join(sorted(_sagas)) or "none"
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"No saga named {name}. Known: {known}")
    raw = await request.body()
    try:
        data = json.loads(raw) if raw else {}
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "The body must be a JSON object") from exc
    if not isinstance(data, dict):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "The body must be a JSON object")
    try:
        saga_id, created = await start(name, data, key=idempotency_key)
    except KeyReusedError as exc:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "This Idempotency-Key already started a saga with a different body"
        ) from exc
    return {"id": saga_id, "saga": name, "created": created}


@router.get("/{saga_id}")
async def get_saga(saga_id: str) -> dict[str, Any]:
    """Status, step results and history of one saga."""
    found = await describe(saga_id)
    if found is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such saga")
    return found
`;
}

function mainPy(ctx: PythonContext): string {
  return `${doc(`Application entrypoint for ${ctx.node.id}, a saga orchestrator.

It serves POST /sagas/{name} and GET /sagas/{id}, and runs the sagas registered
from app/sagas.py in the background.`)}
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.sagas import SAGAS
from gen.health import router as health_router
from gen.logging import configure_logging, get_logger
from gen.middleware import RequestContextMiddleware
from gen.resources import resources
from gen.saga import register, runner
from gen.saga import router as saga_router
from gen.telemetry import configure_telemetry, instrument_app, shutdown_telemetry

configure_logging()
configure_telemetry()
log = get_logger(__name__)
register(*SAGAS)


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    await resources.start()
    runner.start()
    log.info("service ready")
    try:
        yield
    finally:
        log.info("service stopping")
        await runner.stop()
        await resources.stop()
        shutdown_telemetry()


app = FastAPI(title="${ctx.node.id}", lifespan=lifespan)
app.add_middleware(RequestContextMiddleware)
app.include_router(health_router)
app.include_router(saga_router)
instrument_app(app)
`;
}

type Kind = "items" | "read" | "external";

interface Participant {
  dep: Dependency;
  kind: Kind;
}

/** Participants in the order the scaffolded saga calls them: undoable first, third parties last. */
export function participants(system: NormalizedSystem, ctx: PythonContext, hasItems: (id: string) => boolean): Participant[] {
  const order = system.edges.filter((e) => e.from === ctx.node.id && e.protocol === "http").map((e) => e.to);
  const rank: Record<Kind, number> = { items: 0, read: 1, external: 2 };
  return ctx.deps
    .filter((d) => d.protocol === "http")
    .map((dep): Participant => ({ dep, kind: isExternal(dep.target) ? "external" : hasItems(dep.target.id) ? "items" : "read" }))
    .sort((a, b) => rank[a.kind] - rank[b.kind] || order.indexOf(a.dep.target.id) - order.indexOf(b.dep.target.id));
}

function sagasPy(ctx: PythonContext, parts: Participant[]): string {
  const fns: string[] = [];
  const steps: string[] = [];
  const typing = new Set<string>(["from typing import Any"]);
  for (const { dep, kind } of parts) {
    const p = dep.ident;
    const id = dep.target.id;
    if (kind === "items") {
      fns.push(`async def create_${p}_item(ctx: StepContext) -> Any:
    return await ctx.call(resources.${p}, "POST", "/items", json=_item(ctx))


async def delete_${p}_item(ctx: StepContext) -> None:
    # Needs DELETE /items/{item_id} on ${id}. Covise scaffolds it in new projects; add it to an older app/routes.py.
    created = ctx.results.get(ctx.step)
    if created is None:
        # The create kept failing, so whether it happened is unknown. Replaying it with its own
        # key returns the item if ${id} created it (or creates it now): either way we learn what to delete.
        created = await ctx.call(resources.${p}, "POST", "/items", json=_item(ctx), key=ctx.action_key)
    await ctx.call(resources.${p}, "DELETE", f"/items/{created['id']}")`);
      steps.push(`        Step("create_${p}_item", create_${p}_item, compensate=delete_${p}_item),`);
    } else if (kind === "read") {
      fns.push(`async def check_${p}(ctx: StepContext) -> Any:
    # A read changes nothing, so it needs no compensation.
    return await ctx.call(resources.${p}, "GET", "/")`);
      steps.push(`        Step("check_${p}", check_${p}),`);
    } else {
      fns.push(`async def notify_${p}(ctx: StepContext) -> Any:
    # A third party's action often cannot be undone (a charge, an email). With no compensation
    # it stays done if a later step fails, so steps like this go last.
    return await ctx.call(resources.${p}, "POST", "/", json=dict(ctx.data))`);
      steps.push(`        Step("notify_${p}", notify_${p}),`);
    }
  }
  const items = parts.some((p) => p.kind === "items");
  const body = parts.length
    ? `${items ? `def _item(ctx: StepContext) -> dict[str, Any]:
    # Built only from the saga's input and id: a retry must send exactly the same body, or a
    # participant with idempotency keys refuses it (422).
    return {"name": str(ctx.data.get("name") or f"saga {ctx.saga_id[:8]}")}


` : ""}${fns.join("\n\n\n")}


example = Saga(
    "example",
    steps=[
${steps.join("\n")}
    ],
)

SAGAS = [example]`
    : `# Connect ${ctx.node.id} to the services it coordinates on the diagram and generate again
# to get an example saga calling them.
SAGAS: list[Saga] = []`;
  const imports = pyImports([
    ...(parts.length ? [...typing, "from gen.resources import resources", "from gen.saga import Saga, Step, StepContext"] : ["from gen.saga import Saga"]),
  ]);
  return `"""Sagas run by ${ctx.node.id}. This file is yours: Covise created it once and never overwrites it.

Each Step has an action and, when it can be undone, a compensation. Start a saga with
POST /sagas/<name> and a JSON body (its input), and follow it with GET /sagas/<id>.

In a step, call participants with ctx.call(...): it sends the step's Idempotency-Key and
turns answers into Retry (try again later) or Fail (compensate). Raise Retry or Fail
yourself for your own checks. ctx.results holds what earlier steps returned.
"""
${imports}

${parts.length ? "\n" : ""}${body}
`;
}

const MODELS = `"""Database models for this orchestrator. This file is yours: Covise created it once.

Saga state lives in Covise's own tables (see gen/saga.py); add models here only for
data of your own, then create a migration:
    alembic revision --autogenerate -m "describe the change"
"""
from gen.db import Base

__all__ = ["Base"]
`;

export function sagaFiles(ctx: PythonContext, hasItems: (id: string) => boolean): GeneratedFile[] {
  const parts = participants(ctx.system, ctx, hasItems);
  return [
    file(ctx, "gen/main.py", mainPy(ctx)),
    file(ctx, "gen/health.py", healthPy(ctx)),
    file(ctx, "gen/middleware.py", middlewarePy(ctx)),
    ...(ctx.sql ? [file(ctx, "gen/saga.py", enginePy(ctx))] : []),
    file(ctx, "app/__init__.py", "", "scaffold"),
    file(ctx, "app/sagas.py", sagasPy(ctx, parts), "scaffold"),
    file(ctx, "app/models.py", MODELS, "scaffold"),
  ];
}

