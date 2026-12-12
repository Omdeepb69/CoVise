import { doc, type PythonContext } from "./shared.js";
import { usesAuth } from "./auth.js";

export const IDEMPOTENCY_TABLE = "covise_idempotency";

export const usesIdempotency = (ctx: PythonContext): boolean =>
  ctx.kind === "service" && ctx.node.config.idempotencyKeys === true && ctx.sql !== undefined;

/** DDL run by the migrate job before Alembic, so the key table never needs a migration of yours. */
export function idempotencyDdl(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS "${schema}".${IDEMPOTENCY_TABLE} (
    key TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    status INTEGER,
    headers JSONB,
    body BYTEA,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ${IDEMPOTENCY_TABLE}_created
    ON "${schema}".${IDEMPOTENCY_TABLE} (created_at)`;
}

export function idempotencyPy(ctx: PythonContext): string {
  const auth = usesAuth(ctx);
  const sessions = `resources.${ctx.sql!.ident}_sessions`;
  return `${doc(`Idempotency keys for ${ctx.node.id}: a retried POST or PATCH does its work once.

A client that times out cannot tell whether its request went through. Retrying
can then charge a card or create an order twice. Clients send a unique
Idempotency-Key header (a UUID per operation, reused on every retry of it), and:

- First request with a key: the route runs. The key is written in the route's
  own database transaction, so it exists if and only if the route's work was
  committed. The response is then stored with it.
- Retry after it finished: the stored response is replayed (same status and
  body, errors included; an unhandled exception is replayed as a JSON 500) with
  "Idempotent-Replayed: true". The route does not run again.
- Retry while the first is still running: 409 with Retry-After.
- Same key, different request (method, path, query or body): 422.
- If the route rolled back or failed before committing, the key was never
  written, so a retry runs the route again, which is what you want.

Limits: only routes that take ${ctx.sql!.pascal}Session and commit are protected. A route that
writes nothing to the database (say, it only charges a card through a third party)
runs again on retry. A call to a third party, or a message sent with direct delivery,
is not part of that transaction; use outbox delivery for messages. Keys are
kept for ${24} hours. If the process dies after the commit but before the response
is stored, retries get 409 until the key expires: the work is done, but its
response is lost.`)}
import asyncio
import contextlib
import hashlib
import json

from opentelemetry import trace
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import Request
from starlette.types import ASGIApp, Message, Receive, Scope, Send

${auth ? "from gen.auth import user_from_header\n" : ""}from gen.db import SCHEMA
from gen.logging import get_logger
from gen.resources import resources
from gen.telemetry import quiet

log = get_logger(__name__)

HEADER = b"idempotency-key"
METHODS = frozenset({"POST", "PATCH"})
MAX_KEY_LENGTH = 255
MAX_BODY_BYTES = 1 << 20
KEEP_HOURS = 24
LOCK_TIMEOUT = "2s"
SWEEP_SECONDS = 600
STATE = "covise_idempotency"
INTERNAL_ERROR = b'{"detail":"Internal Server Error"}'
TABLE = f'"{SCHEMA}".${IDEMPOTENCY_TABLE}'
# Per-response or per-connection headers are not replayed.
NOT_STORED = frozenset({"content-length", "date", "server", "set-cookie", "x-request-id"})


class KeyInUse(Exception):
    """Another request holds or used this key. The middleware turns it into a response."""


async def claim(session: AsyncSession, request: Request) -> None:
    """Write the request's key in this session's transaction. Called by the session dependency."""
    held = getattr(request.state, STATE, None)
    if held is None:
        return
    key, fingerprint = held
    try:
        # A concurrent request with the same key holds the row: wait briefly, not for its whole run.
        await session.execute(text(f"SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'"))
        claimed = await session.execute(
            text(
                f"INSERT INTO {TABLE} AS t (key, fingerprint) VALUES (:key, :fingerprint) "
                "ON CONFLICT (key) DO UPDATE SET fingerprint = EXCLUDED.fingerprint, created_at = now(), "
                "status = NULL, headers = NULL, body = NULL "
                "WHERE t.created_at < now() - make_interval(hours => :hours) RETURNING key"
            ),
            {"key": key, "fingerprint": fingerprint, "hours": KEEP_HOURS},
        )
        taken = claimed.first() is None
        await session.execute(text("SET LOCAL lock_timeout = DEFAULT"))
    except DBAPIError as exc:  # usually a lock timeout: the other request is still running
        log.info("idempotency key busy", idempotency_key=key, error=type(exc.orig).__name__)
        await session.rollback()
        raise KeyInUse from exc
    if taken:
        await session.rollback()
        raise KeyInUse


def _fingerprint(scope: Scope, body: bytes) -> str:
    digest = hashlib.sha256()
    for part in (scope["method"].encode(), scope["path"].encode(), scope.get("query_string", b""), body):
        digest.update(len(part).to_bytes(8, "big"))
        digest.update(part)
    return digest.hexdigest()


${
    auth
      ? `async def _per_user(scope: Scope, key: str) -> str:
    """Keys belong to the user who sent them: reusing someone else's key must never replay their response.

    The token is checked here because this runs before the route. A bad or missing token
    gets the anonymous scope, and the route itself answers 401.
    """
    header = dict(scope.get("headers") or []).get(b"authorization")
    try:
        user = await user_from_header(header.decode("latin-1") if header else None)
    except Exception:
        user = None
    return f"{user.id if user else '-'}:{key}"


`
      : ""
  }def _valid(key: str) -> bool:
    return 0 < len(key) <= MAX_KEY_LENGTH and all(33 <= ord(c) <= 126 for c in key)


async def _respond(send: Send, status: int, headers: list[tuple[bytes, bytes]], body: bytes) -> None:
    headers = [*headers, (b"content-length", str(len(body)).encode())]
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


async def _problem(send: Send, status: int, detail: str, *, retry_after: bool = False) -> None:
    headers = [(b"content-type", b"application/json")]
    if retry_after:
        headers.append((b"retry-after", b"1"))
    await _respond(send, status, headers, json.dumps({"detail": detail}).encode())


def _mark(outcome: str) -> None:
    trace.get_current_span().set_attribute("covise.idempotency", outcome)


async def _answer_existing(key: str, fingerprint: str, send: Send) -> bool:
    """Answer from a key that was already used. False when the key is new."""
    async with ${sessions}() as session:
        row = (
            await session.execute(
                text(
                    f"SELECT fingerprint, status, headers, body FROM {TABLE} "
                    "WHERE key = :key AND created_at >= now() - make_interval(hours => :hours)"
                ),
                {"key": key, "hours": KEEP_HOURS},
            )
        ).first()
    if row is None:
        return False
    if row.fingerprint != fingerprint:
        _mark("mismatch")
        log.warning("idempotency key reused for a different request", idempotency_key=key)
        await _problem(send, 422, "This Idempotency-Key was already used for a different request.")
    elif row.status is None:
        _mark("in_progress")
        await _problem(send, 409, "A request with this Idempotency-Key is still in progress.", retry_after=True)
    else:
        _mark("replayed")
        log.info("idempotent replay", idempotency_key=key, status=row.status)
        headers = [(k.encode("latin-1"), v.encode("latin-1")) for k, v in row.headers or []]
        await _respond(send, row.status, [*headers, (b"idempotent-replayed", b"true")], bytes(row.body or b""))
    return True


async def _store(key: str, fingerprint: str, status: int, headers: list[list[str]], body: bytes) -> None:
    """Attach the response to the key. Matches nothing when the route did not commit."""
    try:
        async with ${sessions}() as session, session.begin():
            await session.execute(text(f"SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'"))
            await session.execute(
                text(
                    f"UPDATE {TABLE} SET status = :status, headers = CAST(:headers AS jsonb), body = :body "
                    "WHERE key = :key AND fingerprint = :fingerprint AND status IS NULL"
                ),
                {
                    "key": key,
                    "fingerprint": fingerprint,
                    "status": status,
                    "headers": json.dumps(headers),
                    "body": body,
                },
            )
    except Exception as exc:
        log.warning("could not store the response for an idempotency key", idempotency_key=key, error=str(exc))


async def _read_body(receive: Receive) -> bytes | None:
    chunks: list[bytes] = []
    size = 0
    while True:
        message = await receive()
        if message["type"] != "http.request":
            return None
        chunk = message.get("body", b"")
        size += len(chunk)
        if size > MAX_BODY_BYTES:
            return None
        chunks.append(chunk)
        if not message.get("more_body", False):
            return b"".join(chunks)


class IdempotencyMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["method"] not in METHODS:
            await self.app(scope, receive, send)
            return
        raw = dict(scope.get("headers") or []).get(HEADER)
        if raw is None:
            await self.app(scope, receive, send)
            return
        key = raw.decode("latin-1")
        if not _valid(key):
            await _problem(send, 400, f"Idempotency-Key must be 1 to {MAX_KEY_LENGTH} visible ASCII characters.")
            return
        body = await _read_body(receive)
        if body is None:
            await _problem(send, 413, f"Requests with an Idempotency-Key are limited to {MAX_BODY_BYTES} bytes.")
            return
${auth ? "        key = await _per_user(scope, key)\n" : ""}        fingerprint = _fingerprint(scope, body)
        if await _answer_existing(key, fingerprint, send):
            return
        scope.setdefault("state", {})[STATE] = (key, fingerprint)

        delivered = False

        async def replay_body() -> Message:
            nonlocal delivered
            if not delivered:
                delivered = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        status = 500
        headers: list[list[str]] = []
        chunks: list[bytes] = []

        async def capture(message: Message) -> None:
            nonlocal status, headers
            if message["type"] == "http.response.start":
                status = message["status"]
                headers = [
                    [k.decode("latin-1"), v.decode("latin-1")]
                    for k, v in message.get("headers", [])
                    if k.decode("latin-1").lower() not in NOT_STORED
                ]
            elif message["type"] == "http.response.body":
                chunks.append(message.get("body", b""))
            await send(message)

        try:
            await self.app(scope, replay_body, capture)
        except KeyInUse:
            if not await _answer_existing(key, fingerprint, send):
                _mark("in_progress")
                await _problem(send, 409, "A request with this Idempotency-Key is still in progress.", retry_after=True)
            return
        except Exception:
            # If the route committed before failing, its work is done: retries must not redo it.
            await _store(key, fingerprint, 500, [["content-type", "application/json"]], INTERNAL_ERROR)
            raise
        _mark("first")
        # Stored whatever the status, 5xx included: if the route committed, its work is done.
        await _store(key, fingerprint, status, headers, b"".join(chunks))


async def _sweep(stop: asyncio.Event) -> None:
    while not stop.is_set():
        try:
            async with ${sessions}() as session, session.begin():
                with quiet():
                    await session.execute(
                        text(f"DELETE FROM {TABLE} WHERE created_at < now() - make_interval(hours => :hours)"),
                        {"hours": KEEP_HOURS},
                    )
        except Exception as exc:
            log.warning("idempotency key cleanup failed", error=f"{type(exc).__name__}: {exc}")
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), SWEEP_SECONDS)


class Sweeper:
    """Deletes expired keys in the background for the life of the process."""

    def __init__(self) -> None:
        self._stop = asyncio.Event()
        self._task: asyncio.Task[None] | None = None

    def start(self) -> None:
        self._stop = asyncio.Event()
        self._task = asyncio.create_task(_sweep(self._stop), name="idempotency-sweeper")

    async def stop(self) -> None:
        self._stop.set()
        if self._task is not None:
            with contextlib.suppress(TimeoutError, asyncio.CancelledError):
                await asyncio.wait_for(self._task, 5)


sweeper = Sweeper()
`;
}
