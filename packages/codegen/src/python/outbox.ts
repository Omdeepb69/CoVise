import type { Channel } from "./channels.js";
import { doc, type PythonContext } from "./shared.js";

export const OUTBOX_TABLE = "covise_outbox";

export const outboxChannels = (ctx: PythonContext): Channel[] => ctx.publishes.filter((c) => c.outbox);

/** DDL run by the migrate job before Alembic, so the outbox never needs a migration of yours. */
export function outboxDdl(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS "${schema}".${OUTBOX_TABLE} (
    id BIGSERIAL PRIMARY KEY,
    channel TEXT NOT NULL,
    message_id TEXT NOT NULL,
    key TEXT,
    payload JSONB NOT NULL,
    headers JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ${OUTBOX_TABLE}_pending
    ON "${schema}".${OUTBOX_TABLE} (id) WHERE sent_at IS NULL`;
}

export function outboxPy(ctx: PythonContext): string {
  const channels = outboxChannels(ctx);
  const sessions = `resources.${ctx.sql!.ident}_sessions`;
  const imports = new Set<string>();
  const branches = channels.map((c) => {
    const dep = ctx.deps.find((d) => d.target.id === c.broker && d.protocol === c.kind)!;
    if (c.kind === "amqp") {
      imports.add("from gen.amqp import publish_json");
      return `    if row.channel == "${c.key}":
        await publish_json(
            resources.${dep.ident}_channel, "${c.name}", row.payload, peer="${c.broker}", message_id=row.message_id
        )
        return True`;
    }
    imports.add("from gen.kafka import send_json");
    return `    if row.channel == "${c.key}":
        await send_json(
            resources.${dep.ident}_producer,
            "${c.name}",
            row.payload,
            peer="${c.broker}",
            key=row.key,
            message_id=row.message_id,
        )
        return True`;
  });

  return `${doc(`Transactional outbox for ${ctx.node.id}.

The problem it solves: "commit to the database, then publish" is two writes to two
systems. If the process dies between them, the data is saved but the message is
lost (or, publishing first, the message goes out for data that never committed).

The fix: stage() writes the message into the ${OUTBOX_TABLE} table inside your own
transaction, so it commits or rolls back together with your data. A relay running
in every replica then sends committed messages and marks them sent.

Guarantees: a message whose transaction committed is sent at least once, even if
the broker is down for hours. It can be sent twice (sent, then the replica dies
before marking it), so consumers dedupe on the message id, which stays the same
on every resend. Replicas share the work with FOR UPDATE SKIP LOCKED, so they do
not send the same row at the same time. Messages are usually delayed by about
200ms (the polling interval).

Ordering: each relay sends in staging order, but replicas relay in parallel, so
two messages staged by different replicas can arrive in either order. That
includes Kafka records with the same key. If order matters, put a version or
timestamp in the payload and have the consumer ignore stale ones.

The relay's polling is not traced, so an idle system shows no database traffic;
each send is traced and continues the trace of the request that staged it.`)}
import asyncio
import contextlib
import json
import time
import uuid
from collections.abc import Mapping
from typing import Any

import structlog
from opentelemetry import context, propagate
from sqlalchemy import (
    BigInteger,
    Column,
    DateTime,
    MetaData,
    Row,
    Table,
    Text,
    delete,
    func,
    insert,
    select,
    text,
    update,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession

${[
    ...imports,
    "from gen.db import SCHEMA",
    "from gen.logging import current_request_id, get_logger",
    "from gen.resources import resources",
    "from gen.telemetry import inject, quiet",
  ]
    .sort()
    .join("\n")}

log = get_logger(__name__)

POLL_SECONDS = 0.2
BATCH_SIZE = 100
SEND_TIMEOUT_SECONDS = 10
KEEP_SENT_SECONDS = 3600

# Its own metadata, not your models' Base: Alembic autogenerate leaves this table alone,
# and the migrate job creates it (see migrations/env.py).
outbox = Table(
    "${OUTBOX_TABLE}",
    MetaData(schema=SCHEMA),
    Column("id", BigInteger, primary_key=True),
    Column("channel", Text, nullable=False),
    Column("message_id", Text, nullable=False),
    Column("key", Text),
    Column("payload", JSONB, nullable=False),
    Column("headers", JSONB, nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False, server_default=func.now()),
    Column("sent_at", DateTime(timezone=True)),
)


async def stage(
    session: AsyncSession,
    channel: str,
    payload: Mapping[str, Any],
    *,
    message_id: str | None = None,
    key: str | None = None,
) -> str:
    """Add a message to the outbox in the caller's transaction. It is sent after commit."""
    message_id = message_id or uuid.uuid4().hex
    headers: dict[str, Any] = {}
    inject(headers)  # the relay continues this request's trace
    request_id = current_request_id()
    if request_id:
        headers["x-request-id"] = request_id
    await session.execute(
        insert(outbox).values(
            channel=channel,
            message_id=message_id,
            key=key,
            payload=json.loads(json.dumps(payload, default=str)),
            headers=headers,
        )
    )
    return message_id


async def _send(row: Row[Any]) -> bool:
${branches.join("\n")}
    return False


async def _deliver(row: Row[Any]) -> None:
    headers: dict[str, Any] = dict(row.headers or {})
    token = context.attach(propagate.extract(headers))
    structlog.contextvars.bind_contextvars(request_id=headers.get("x-request-id"))
    try:
        known = await asyncio.wait_for(_send(row), SEND_TIMEOUT_SECONDS)
        if not known:
            # The connection was removed from the diagram while messages were waiting.
            log.error(
                "outbox message dropped: its channel is no longer on the diagram",
                channel=row.channel,
                message_id=row.message_id,
            )
    finally:
        structlog.contextvars.unbind_contextvars("request_id")
        context.detach(token)


async def relay_once() -> int:
    """Send one batch of committed messages. Returns how many were sent."""
    sent: list[int] = []
    failure: Exception | None = None
    async with ${sessions}() as session, session.begin():
        with quiet():
            rows = (
                await session.execute(
                    select(outbox)
                    .where(outbox.c.sent_at.is_(None))
                    .order_by(outbox.c.id)
                    .limit(BATCH_SIZE)
                    .with_for_update(skip_locked=True)
                )
            ).all()
        for row in rows:
            try:
                await _deliver(row)
            except Exception as exc:  # broker down: keep the rest for the next attempt
                failure = exc
                break
            sent.append(row.id)
        if sent:
            with quiet():
                await session.execute(update(outbox).where(outbox.c.id.in_(sent)).values(sent_at=func.now()))
    if failure is not None:
        raise failure
    return len(sent)


async def _cleanup() -> None:
    async with ${sessions}() as session, session.begin():
        with quiet():
            await session.execute(
                delete(outbox).where(outbox.c.sent_at < func.now() - text(f"interval '{KEEP_SENT_SECONDS} seconds'"))
            )


async def run_relay(stop: asyncio.Event) -> None:
    """Send staged messages until stop is set. Backs off while the broker is unreachable."""
    failures = 0
    last_cleanup = 0.0
    while not stop.is_set():
        try:
            sent = await relay_once()
            if failures:
                log.info("outbox relay recovered", after_attempts=failures)
            failures = 0
        except Exception as exc:
            failures += 1
            sent = 0
            log.warning(
                "outbox relay could not send, will retry",
                error=f"{type(exc).__name__}: {exc}",
                attempt=failures,
            )
        if time.monotonic() - last_cleanup > 60:
            last_cleanup = time.monotonic()
            try:
                await _cleanup()
            except Exception as exc:
                log.warning("outbox cleanup failed", error=f"{type(exc).__name__}: {exc}")
        if sent == BATCH_SIZE:
            continue
        delay = POLL_SECONDS if not failures else min(5.0, 0.5 * 2 ** min(failures, 4))
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), delay)


class Relay:
    """Runs run_relay as a background task for the life of the process."""

    def __init__(self) -> None:
        self._stop = asyncio.Event()
        self._task: asyncio.Task[None] | None = None

    def start(self) -> None:
        self._stop = asyncio.Event()
        self._task = asyncio.create_task(run_relay(self._stop), name="outbox-relay")

    async def stop(self) -> None:
        self._stop.set()
        if self._task is not None:
            try:
                await asyncio.wait_for(self._task, SEND_TIMEOUT_SECONDS)
            except TimeoutError:
                self._task.cancel()


relay = Relay()
`;
}
