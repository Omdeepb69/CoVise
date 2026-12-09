import type { GeneratedFile } from "../types.js";
import { depsPy, healthPy, middlewarePy } from "./service.js";
import { doc, file, type PythonContext } from "./shared.js";

export const OFFSET_TABLE = "covise_projection_offset";
export const STATE_TABLE = "covise_projection_state";

export function projectionDdl(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS "${schema}".${OFFSET_TABLE} (
    topic TEXT NOT NULL,
    partition INTEGER NOT NULL,
    "offset" BIGINT NOT NULL,
    PRIMARY KEY (topic, partition)
);
CREATE TABLE IF NOT EXISTS "${schema}".${STATE_TABLE} (
    id INTEGER PRIMARY KEY,
    epoch INTEGER NOT NULL,
    rebuilt_at TIMESTAMPTZ
);
INSERT INTO "${schema}".${STATE_TABLE} (id, epoch)
    VALUES (1, 0) ON CONFLICT (id) DO NOTHING`;
}

/** The read model's topics, as consumed from Kafka. Queues are refused by lint. */
const topics = (ctx: PythonContext) => ctx.consumes.filter((c) => c.kind === "kafka");

function enginePy(ctx: PythonContext): string {
  const sessions = `resources.${ctx.sql!.ident}_sessions`;
  const list = topics(ctx);
  const dep = list.length ? ctx.deps.find((d) => d.protocol === "kafka" && d.target.id === list[0]!.broker) : undefined;
  const brokers = new Set(list.map((c) => c.broker));
  const topicMap = list.map((c) => `    "${c.name}": "${c.broker}",`).join("\n");
  return `${doc(`Read model engine for ${ctx.node.id}: applies events from Kafka to the tables in app/models.py.

Exactly once, without Kafka transactions: each event is applied in a database
transaction that also stores the event's offset for its partition. A crash before
commit applies nothing and the event is read again; after commit the offset says
it is done, and a second delivery is skipped. On partition assignment the consumer
seeks to the offset stored in the database, not to the one in Kafka. Offsets are
also committed to Kafka afterwards, only so lag shows up in monitoring.

Rebuild (POST /projection/rebuild) clears your tables via app.projection.reset and
raises the epoch. Every event's transaction checks the epoch, so a replica still
reading from the middle of the topic applies nothing until it has gone back to the
start of what the topic still holds.

An event your projection fails on is retried with backoff, forever: skipping it would
leave the read model wrong without anyone noticing. It shows up as growing lag and in
GET /projection/status. A record that is not JSON can never be applied and goes to
<topic>.dlt.`)}
import asyncio
import contextlib
import json
import os
import signal
import socket
import time
from datetime import UTC, datetime
from typing import Any

import structlog
from aiokafka import AIOKafkaConsumer, ConsumerRecord, TopicPartition
from aiokafka.abc import ConsumerRebalanceListener
from aiokafka.errors import CommitFailedError, KafkaError
from fastapi import APIRouter, status
from sqlalchemy import BigInteger, Column, DateTime, Integer, MetaData, Table, Text, func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app import projection
from gen.context import EventContext
from gen.db import SCHEMA
from gen.logging import get_logger
from gen.resources import resources
from gen.retry import connect_with_retry
from gen.settings import settings
from gen.telemetry import consumer_span, mark_error, quiet

log = get_logger(__name__)

# Topic -> the Kafka block it lives on, from the diagram.
TOPICS: dict[str, str] = ${list.length ? `{\n${topicMap}\n}` : "{}"}
REPLICA = socket.gethostname()

_metadata = MetaData(schema=SCHEMA)
offsets = Table(
    "${OFFSET_TABLE}",
    _metadata,
    Column("topic", Text, primary_key=True),
    Column("partition", Integer, primary_key=True),
    Column("offset", BigInteger, nullable=False),
)
state = Table(
    "${STATE_TABLE}",
    _metadata,
    Column("id", Integer, primary_key=True),
    Column("epoch", Integer, nullable=False),
    Column("rebuilt_at", DateTime(timezone=True)),
)


async def _epoch(session: AsyncSession, *, share: bool = False) -> int:
    query = select(state.c.epoch).where(state.c.id == 1)
    return int(await session.scalar(query.with_for_update(read=True) if share else query) or 0)


async def _stored(topics: list[TopicPartition]) -> dict[TopicPartition, int]:
    if not topics:
        return {}
    with quiet():
        async with ${sessions}() as session:
            rows = await session.execute(select(offsets).where(offsets.c.topic.in_({tp.topic for tp in topics})))
    found = {TopicPartition(r.topic, r.partition): int(r.offset) for r in rows}
    return {tp: found[tp] for tp in topics if tp in found}


async def _seek(consumer: AIOKafkaConsumer, partitions: list[TopicPartition]) -> None:
    """Position each partition just after the last event applied, per the database."""
    stored = await _stored(partitions)
    fresh = [tp for tp in partitions if tp not in stored]
    for tp, offset in stored.items():
        consumer.seek(tp, offset + 1)
    if fresh:
        # Not offset 0: retention may already have deleted the oldest records.
        await consumer.seek_to_beginning(*fresh)
    if partitions:
        positions = {f"{tp.topic}/{tp.partition}": stored.get(tp) for tp in partitions}
        log.info("read model positioned", applied_offsets=positions)


class _Listener(ConsumerRebalanceListener):
    def __init__(self, runner: "Runner") -> None:
        self._runner = runner

    async def on_partitions_revoked(self, revoked: set[TopicPartition]) -> None:
        pass

    async def on_partitions_assigned(self, assigned: set[TopicPartition]) -> None:
        if self._runner.consumer is not None:
            await _seek(self._runner.consumer, sorted(assigned))


def _context(record: ConsumerRecord, headers: dict[str, str]) -> EventContext:
    return EventContext(
        topic=record.topic,
        partition=record.partition,
        offset=record.offset,
        key=record.key.decode(errors="replace") if record.key else None,
        timestamp=datetime.fromtimestamp(record.timestamp / 1000, UTC),
        message_id=headers.get("message-id"),
        request_id=headers.get("x-request-id"),
    )


class Stale(Exception):  # noqa: N818
    """A rebuild started: this replica must go back to the start of the topic."""


async def _commit(record: ConsumerRecord, epoch: int, event: dict[str, Any] | None, ctx: EventContext) -> bool:
    """Apply one event and store its offset, in one transaction. False when it was applied before."""
    async with ${sessions}() as session, session.begin():
        if await _epoch(session, share=True) != epoch:
            raise Stale
        await session.execute(
            pg_insert(offsets)
            .values(topic=record.topic, partition=record.partition, offset=-1)
            .on_conflict_do_nothing(index_elements=["topic", "partition"])
        )
        done = await session.scalar(
            select(offsets.c.offset)
            .where(offsets.c.topic == record.topic, offsets.c.partition == record.partition)
            .with_for_update()
        )
        if done is not None and record.offset <= done:
            return False
        if event is not None:
            await projection.apply(event, ctx, session)
        await session.execute(
            update(offsets)
            .where(offsets.c.topic == record.topic, offsets.c.partition == record.partition)
            .values(offset=record.offset)
        )
    return True


class Runner:
    """Consumes the read model's topics for the life of the process."""

    def __init__(self) -> None:
        self.consumer: AIOKafkaConsumer | None = None
        self.stuck: dict[str, Any] | None = None
        self.applied = 0
        self._stop = asyncio.Event()
        self._task: asyncio.Task[None] | None = None

    def start(self) -> None:
        self._stop = asyncio.Event()
        self._task = asyncio.create_task(self._run(), name="read-model-consumer")
        self._task.add_done_callback(self._crashed)

    def _crashed(self, task: asyncio.Task[None]) -> None:
        if task.cancelled() or task.exception() is None:
            return
        # A server that answers queries from a read model nobody updates any more looks healthy
        # and serves stale data forever. Stop instead, so Docker restarts the replica.
        log.error("read model consumer crashed, stopping the replica", exc_info=task.exception())
        os.kill(os.getpid(), signal.SIGTERM)

    async def stop(self) -> None:
        self._stop.set()
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task

    async def _start_consumer(self) -> AIOKafkaConsumer:
        consumer = AIOKafkaConsumer(
            bootstrap_servers=settings.${dep?.ident ?? "kafka"}_bootstrap_servers,
            group_id=settings.service_name,
            enable_auto_commit=False,
            auto_offset_reset="earliest",
        )
        try:
            await consumer.start()
        except Exception:
            await consumer.stop()
            raise
        return consumer

    async def _run(self) -> None:
        if not TOPICS:
            log.warning("read model has no topic to consume: connect it to a Kafka topic on the diagram")
            await self._stop.wait()
            return
        self.consumer = await connect_with_retry("${[...brokers].join(", ")}", self._start_consumer)
        self.consumer.subscribe(list(TOPICS), listener=_Listener(self))
        with quiet():
            async with ${sessions}() as session:
                epoch = await _epoch(session)
        log.info("consuming topics", topics=list(TOPICS), epoch=epoch)
        try:
            while not self._stop.is_set():
                batches = await self.consumer.getmany(timeout_ms=1000, max_records=100)
                try:
                    for records in batches.values():
                        for record in records:
                            await self._handle(record, epoch)
                except Stale:
                    epoch = await self._restart()
                    continue
                if batches:
                    with contextlib.suppress(CommitFailedError, KafkaError):
                        await self.consumer.commit()
                else:
                    with quiet():
                        async with ${sessions}() as session:
                            current = await _epoch(session)
                    if current != epoch:
                        epoch = await self._restart()
        finally:
            await self.consumer.stop()

    async def _restart(self) -> int:
        assert self.consumer is not None
        with quiet():
            async with ${sessions}() as session:
                epoch = await _epoch(session)
        log.info("read model rebuild: reading the topics again from the start", epoch=epoch)
        await _seek(self.consumer, sorted(self.consumer.assignment()))
        return epoch

    async def _handle(self, record: ConsumerRecord, epoch: int) -> None:
        headers = {k: v.decode(errors="replace") for k, v in (record.headers or [])}
        ctx = _context(record, headers)
        structlog.contextvars.bind_contextvars(
            topic=record.topic, partition=record.partition, offset=record.offset, request_id=ctx.request_id
        )
        started = time.perf_counter()
        try:
            with consumer_span("kafka", record.topic, TOPICS.get(record.topic, ""), headers) as span:
                span.set_attribute("messaging.destination.partition.id", str(record.partition))
                span.set_attribute("messaging.kafka.offset", record.offset)
                try:
                    event = json.loads(record.value)
                except (TypeError, ValueError) as exc:
                    log.error("record is not JSON, sending it to the dead-letter topic")
                    mark_error(span, exc, "dead_letter")
                    await self._dead_letter(record)
                    await _commit(record, epoch, None, ctx)
                    return
                await self._apply(record, epoch, event, ctx, span)
                log.info("event applied", duration_ms=round((time.perf_counter() - started) * 1000, 2))
        finally:
            structlog.contextvars.unbind_contextvars("topic", "partition", "offset", "request_id")

    async def _apply(self, record: ConsumerRecord, epoch: int, event: Any, ctx: EventContext, span: Any) -> None:
        attempt = 0
        while True:
            try:
                applied = await _commit(record, epoch, event, ctx)
            except Stale:
                raise
            except Exception as exc:
                attempt += 1
                delay = min(30.0, 0.5 * 2 ** min(attempt, 6))
                error = f"{type(exc).__name__}: {exc}"
                self.stuck = {"topic": record.topic, "partition": record.partition, "offset": record.offset}
                self.stuck |= {"error": error[:500], "attempts": attempt}
                if attempt == 1:
                    mark_error(span, exc, "retry")
                log.error("cannot apply event, retrying: fix app/projection.py", attempt=attempt, error=error)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop.wait(), delay)
                if self._stop.is_set():
                    raise asyncio.CancelledError from exc
                continue
            self.stuck = None
            span.set_attribute("covise.outcome", "ok" if applied else "duplicate")
            if applied:
                self.applied += 1
            return

    async def _dead_letter(self, record: ConsumerRecord) -> None:
        producer = resources.${dep?.ident ?? "kafka"}_producer
        headers = list(record.headers or [])
        await producer.send_and_wait(f"{record.topic}.dlt", record.value, key=record.key, headers=headers)

    async def status(self) -> dict[str, Any]:
        consumer = self.consumer
        partitions: list[TopicPartition] = []
        if consumer is not None:
            for topic in TOPICS:
                partitions += [TopicPartition(topic, p) for p in sorted(consumer.partitions_for_topic(topic) or [])]
        with quiet():
            async with ${sessions}() as session:
                epoch = await _epoch(session)
                row = (await session.execute(select(state.c.rebuilt_at).where(state.c.id == 1))).first()
            stored = await _stored(partitions)
            ends: dict[TopicPartition, int] = {}
            if consumer is not None and partitions:
                with contextlib.suppress(KafkaError, TimeoutError):
                    ends = await asyncio.wait_for(consumer.end_offsets(partitions), 5)
        rows = []
        for tp in partitions:
            end = ends.get(tp)
            applied = stored.get(tp)
            behind = None if end is None else max(0, end - (applied + 1 if applied is not None else 0))
            where = {"topic": tp.topic, "partition": tp.partition}
            rows.append({**where, "applied_offset": applied, "end_offset": end, "lag": behind})
        lags = [r["lag"] for r in rows if r["lag"] is not None]
        return {
            "replica": REPLICA,
            "epoch": epoch,
            "rebuilt_at": row.rebuilt_at if row else None,
            "lag": sum(lags) if len(lags) == len(rows) and rows else None,
            "partitions": rows,
            "stuck": self.stuck,
            "applied_by_this_replica": self.applied,
        }


runner = Runner()

router = APIRouter(prefix="/projection", tags=["projection"])


@router.get("/status")
async def projection_status() -> dict[str, Any]:
    """How far behind the topics the read model is. lag 0: every event published so far is applied."""
    return await runner.status()


@router.post("/rebuild", status_code=status.HTTP_202_ACCEPTED)
async def rebuild() -> dict[str, Any]:
    """Clear the read model (app.projection.reset) and apply every event the topics still hold again.

    Queries see an empty or partial read model until it catches up: lag in /projection/status.
    """
    async with ${sessions}() as session, session.begin():
        # Locks the state row: no replica applies an event while the tables are cleared.
        epoch = int(
            await session.scalar(
                update(state)
                .where(state.c.id == 1)
                .values(epoch=state.c.epoch + 1, rebuilt_at=func.now())
                .returning(state.c.epoch)
            )
            or 0
        )
        await projection.reset(session)
        await session.execute(offsets.delete())
    log.warning("read model rebuild requested", epoch=epoch)
    return {"epoch": epoch}
`;
}

const CONTEXT = `"""What app/projection.py's apply gets besides the event."""
from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True, slots=True)
class EventContext:
    """Where an event came from. offset is unique within (topic, partition)."""

    topic: str
    partition: int
    offset: int
    key: str | None
    timestamp: datetime
    message_id: str | None
    request_id: str | None
`;

function mainPy(ctx: PythonContext): string {
  return `${doc(`Application entrypoint for ${ctx.node.id}, a read model.

It applies events from Kafka to its own tables in the background and serves
queries from them (app/routes.py), plus GET /projection/status and POST /projection/rebuild.`)}
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.routes import router as app_router
from gen.health import router as health_router
from gen.logging import configure_logging, get_logger
from gen.middleware import RequestContextMiddleware
from gen.projection import router as projection_router
from gen.projection import runner
from gen.resources import resources
from gen.telemetry import configure_telemetry, instrument_app, shutdown_telemetry

configure_logging()
configure_telemetry()
log = get_logger(__name__)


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
app.include_router(projection_router)
app.include_router(app_router)
instrument_app(app)
`;
}

/** Items variant: some topic carries the item events a scaffolded service publishes. */
function itemsVariant(ctx: PythonContext, hasItems: (id: string) => boolean): boolean {
  return topics(ctx).some((c) => c.peers.some(hasItems));
}

const HEADER = (ctx: PythonContext, what: string) =>
  `"""${what} of the read model ${ctx.node.id}.

This file is yours: Covise created it once and never overwrites it.`;

function projectionPy(ctx: PythonContext, items: boolean): string {
  const names = topics(ctx).map((c) => `"${c.name}"`).join(", ") || "none yet";
  if (items) {
    return `${HEADER(ctx, "How events change the tables")}

apply runs once per event (topics: ${names}), inside a transaction that also records
the event as done, so writing "count = count + 1" is safe: it never runs twice for one
event. Raise to have the event retried; it blocks the read model until it succeeds, so
fix the code rather than catch everything. reset must empty every table apply writes:
POST /projection/rebuild calls it and then applies every event again.
"""
from typing import Any

from sqlalchemy import delete, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ItemStats, ItemView
from gen.context import EventContext


async def apply(event: dict[str, Any], ctx: EventContext, session: AsyncSession) -> None:
    kind = event.get("type")
    if kind == "item.created":
        # A plain insert, not an upsert: if an event were ever applied twice this would fail
        # loudly instead of hiding it.
        row = {"id": event["item_id"], "name": event["name"], "created_at": ctx.timestamp}
        await session.execute(insert(ItemView).values(**row))
        await _count(session, live=1, created=1)
    elif kind == "item.deleted":
        removed = await session.execute(delete(ItemView).where(ItemView.id == event["item_id"]).returning(ItemView.id))
        if removed.first() is not None:  # it may predate what the topic still holds
            await _count(session, live=-1, created=0)


async def _count(session: AsyncSession, *, live: int, created: int) -> None:
    await session.execute(insert(ItemStats).values(id=1, live=0, created=0).on_conflict_do_nothing())
    await session.execute(
        update(ItemStats)
        .where(ItemStats.id == 1)
        .values(live=ItemStats.live + live, created=ItemStats.created + created)
    )


async def reset(session: AsyncSession) -> None:
    await session.execute(delete(ItemView))
    await session.execute(delete(ItemStats))
`;
  }
  return `${HEADER(ctx, "How events change the tables")}

apply runs once per event (topics: ${names}), inside a transaction that also records
the event as done, so writing "count = count + 1" is safe: it never runs twice for one
event. Raise to have the event retried; it blocks the read model until it succeeds, so
fix the code rather than catch everything. reset must empty every table apply writes:
POST /projection/rebuild calls it and then applies every event again.
"""
from typing import Any

from sqlalchemy import delete, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import EventCount
from gen.context import EventContext


async def apply(event: dict[str, Any], ctx: EventContext, session: AsyncSession) -> None:
    kind = str(event.get("type") or "unknown")
    await session.execute(insert(EventCount).values(type=kind, count=0).on_conflict_do_nothing())
    await session.execute(update(EventCount).where(EventCount.type == kind).values(count=EventCount.count + 1))


async def reset(session: AsyncSession) -> None:
    await session.execute(delete(EventCount))
`;
}

function modelsPy(ctx: PythonContext, items: boolean): string {
  const head = `${HEADER(ctx, "Tables")}

They are shaped for the questions readers ask, not like the writer's tables. After
changing them, create a migration (alembic revision --autogenerate -m "...") and
rebuild: POST /projection/rebuild.
"""`;
  if (items) {
    return `${head}
from datetime import datetime

from sqlalchemy import DateTime, String
from sqlalchemy.orm import Mapped, mapped_column

from gen.db import Base


class ItemView(Base):
    __tablename__ = "item_views"

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=False)
    name: Mapped[str] = mapped_column(String(200))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ItemStats(Base):
    """One row (id 1): items that exist now, and items ever created."""

    __tablename__ = "item_stats"

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=False)
    live: Mapped[int]
    created: Mapped[int]
`;
  }
  return `${head}
from sqlalchemy import String
from sqlalchemy.orm import Mapped, mapped_column

from gen.db import Base


class EventCount(Base):
    __tablename__ = "event_counts"

    type: Mapped[str] = mapped_column(String(200), primary_key=True)
    count: Mapped[int]
`;
}

function routesPy(ctx: PythonContext, items: boolean): string {
  const sessions = `${ctx.sql!.pascal}Session`;
  const head = `${HEADER(ctx, "Queries")}

Reads come only from this read model's tables, never from the writer's database. They
are eventually consistent: a write is visible here once its event is applied, usually
within milliseconds; GET /projection/status shows how far behind the read model is.
"""`;
  if (items) {
    return `${head}
from datetime import datetime

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select

from app.models import ItemStats, ItemView
from gen.deps import ${sessions}

router = APIRouter()


class ItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    created_at: datetime


class StatsOut(BaseModel):
    live: int
    created: int


@router.get("/")
async def index() -> dict[str, str]:
    return {"service": "${ctx.node.id}", "status": "ok"}


@router.get("/items")
async def list_items(session: ${sessions}, limit: int = 50) -> list[ItemOut]:
    rows = await session.scalars(select(ItemView).order_by(ItemView.id.desc()).limit(min(limit, 200)))
    return [ItemOut.model_validate(row) for row in rows]


@router.get("/stats")
async def stats(session: ${sessions}) -> StatsOut:
    row = await session.get(ItemStats, 1)
    return StatsOut(live=row.live, created=row.created) if row else StatsOut(live=0, created=0)
`;
  }
  return `${head}
from fastapi import APIRouter
from sqlalchemy import select

from app.models import EventCount
from gen.deps import ${sessions}

router = APIRouter()


@router.get("/")
async def index() -> dict[str, str]:
    return {"service": "${ctx.node.id}", "status": "ok"}


@router.get("/events/counts")
async def event_counts(session: ${sessions}) -> dict[str, int]:
    rows = await session.scalars(select(EventCount).order_by(EventCount.type))
    return {row.type: row.count for row in rows}
`;
}

/** The first migration for the scaffolded tables. */
export function projectionMigration(schema: string, items: boolean): string {
  const tables = items
    ? `    op.create_table(
        "item_views",
        sa.Column("id", sa.Integer(), autoincrement=False, nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_item_views"),
        schema="${schema}",
    )
    op.create_table(
        "item_stats",
        sa.Column("id", sa.Integer(), autoincrement=False, nullable=False),
        sa.Column("live", sa.Integer(), nullable=False),
        sa.Column("created", sa.Integer(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_item_stats"),
        schema="${schema}",
    )`
    : `    op.create_table(
        "event_counts",
        sa.Column("type", sa.String(length=200), nullable=False),
        sa.Column("count", sa.Integer(), nullable=False),
        sa.PrimaryKeyConstraint("type", name="pk_event_counts"),
        schema="${schema}",
    )`;
  const drops = items
    ? `    op.drop_table("item_stats", schema="${schema}")\n    op.drop_table("item_views", schema="${schema}")`
    : `    op.drop_table("event_counts", schema="${schema}")`;
  return `"""Create the read model's tables.

Revision ID: 0001
Revises:
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0001"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
${tables}


def downgrade() -> None:
${drops}
`;
}

export function projectionFiles(ctx: PythonContext, hasItems: (id: string) => boolean): GeneratedFile[] {
  const items = itemsVariant(ctx, hasItems);
  return [
    file(ctx, "gen/main.py", mainPy(ctx)),
    file(ctx, "gen/health.py", healthPy(ctx)),
    file(ctx, "gen/middleware.py", middlewarePy(ctx)),
    file(ctx, "gen/deps.py", depsPy(ctx)),
    file(ctx, "gen/context.py", CONTEXT),
    ...(ctx.sql ? [file(ctx, "gen/projection.py", enginePy(ctx))] : []),
    file(ctx, "app/__init__.py", "", "scaffold"),
    file(ctx, "app/projection.py", projectionPy(ctx, items), "scaffold"),
    file(ctx, "app/models.py", modelsPy(ctx, items), "scaffold"),
    ...(ctx.sql
      ? [
          file(ctx, "app/routes.py", routesPy(ctx, items), "scaffold"),
          file(ctx, "migrations/versions/0001_create_read_model.py", projectionMigration(ctx.node.id, items), "scaffold"),
        ]
      : []),
  ];
}
