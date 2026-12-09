import { doc, file, type PythonContext } from "./shared.js";
import { NATS_CONSUMER } from "./nats.js";
import { pyImports } from "./imports.js";
import type { GeneratedFile } from "../types.js";
import type { Channel } from "./channels.js";

export const HEARTBEAT_FILE = "/tmp/covise-heartbeat";

export function workerFiles(ctx: PythonContext): GeneratedFile[] {
  return [
    file(ctx, "gen/context.py", contextPy(ctx)),
    file(ctx, "gen/consumers.py", consumersPy(ctx)),
    file(ctx, "gen/main.py", mainPy(ctx)),
    file(ctx, "app/__init__.py", "", "scaffold"),
    {
      ...file(ctx, "app/handlers.py", handlersPy(ctx), "scaffold"),
      appendIfMissing: ctx.consumes.map((c) => ({ marker: `def ${c.fn}(`, text: `\n\n${handlerFn(c)}\n` })),
    },
    ...(ctx.sql ? [file(ctx, "app/models.py", modelsPy(), "scaffold")] : []),
  ];
}

function contextPy(ctx: PythonContext): string {
  return `${doc(`Metadata passed to every message handler in ${ctx.node.id}.`)}
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class MessageContext:
    source: str
    channel: str
    message_id: str | None
    attempt: int
    request_id: str | None = None
    key: str | None = None
    partition: int | None = None
    offset: int | None = None
`;
}

function consumersPy(ctx: PythonContext): string {
  const amqp = ctx.consumes.filter((c) => c.kind === "amqp");
  const kafka = ctx.consumes.filter((c) => c.kind === "kafka");
  const nats = ctx.consumes.filter((c) => c.kind === "nats");
  const parts: string[] = [];
  const imports = new Set<string>([
    "import asyncio",
    "import json",
    "import time",
    "from collections.abc import Awaitable, Callable",
    "from typing import Any",
    "import structlog",
  ]);
  const gen = new Set<string>([
    "from gen.context import MessageContext",
    "from gen.logging import get_logger",
    "from gen.telemetry import consumer_span, mark_error",
  ]);

  parts.push(`Handler = Callable[[dict[str, Any], MessageContext], Awaitable[None]]


def _backoff(attempt: int) -> float:
    return float(min(30, 2**attempt))`);

  if (amqp.length) {
    imports.add("import aio_pika");
    imports.add("from aio_pika.abc import AbstractIncomingMessage, AbstractRobustConnection");
    gen.add("from gen.amqp import declare_queue");
    parts.push(`async def consume_queue(
    connection: AbstractRobustConnection,
    queue_name: str,
    handler: Handler,
    *,
    peer: str,
    prefetch: int,
    max_retries: int,
    stop: asyncio.Event,
) -> None:
    """Consume one RabbitMQ queue until stop is set.

    prefetch caps unacknowledged messages in flight on this replica. A message is
    acked only after the handler succeeds. On failure it is republished with an
    incremented x-attempt header after a backoff; after max_retries it is rejected
    and the broker moves it to <queue>.dlq.
    """
    channel = await connection.channel()
    await channel.set_qos(prefetch_count=prefetch)
    queue = await declare_queue(channel, queue_name)

    async def on_message(message: AbstractIncomingMessage) -> None:
        headers = dict(message.headers or {})
        attempt = int(headers.get("x-attempt", 0) or 0)
        request_id = headers.get("x-request-id")
        structlog.contextvars.bind_contextvars(
            queue=queue_name, message_id=message.message_id, attempt=attempt, request_id=request_id
        )
        started = time.perf_counter()
        carrier = {str(k): str(v) for k, v in headers.items() if isinstance(v, str)}
        try:
            with consumer_span("rabbitmq", queue_name, peer, carrier) as span:
                span.set_attribute("messaging.message.id", message.message_id or "")
                span.set_attribute("covise.attempt", attempt)
                try:
                    payload = json.loads(message.body)
                except ValueError as exc:
                    log.error("message is not valid JSON, dead-lettering")
                    mark_error(span, exc, "dead_letter")
                    await message.reject(requeue=False)
                    return
                context = MessageContext(
                    source="amqp",
                    channel=queue_name,
                    message_id=message.message_id,
                    attempt=attempt,
                    request_id=str(request_id) if request_id else None,
                )
                try:
                    await handler(payload, context)
                except Exception as exc:
                    if attempt < max_retries:
                        delay = _backoff(attempt)
                        mark_error(span, exc, "retry")
                        log.warning("handler failed, retrying", exc_info=True, retry_in_s=delay)
                        await asyncio.sleep(delay)
                        await channel.default_exchange.publish(
                            aio_pika.Message(
                                body=message.body,
                                content_type=message.content_type,
                                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
                                message_id=message.message_id,
                                headers={**headers, "x-attempt": attempt + 1},
                            ),
                            routing_key=queue_name,
                        )
                        await message.ack()
                    else:
                        mark_error(span, exc, "dead_letter")
                        log.error("handler failed, dead-lettering", exc_info=True)
                        await message.reject(requeue=False)
                    return
                await message.ack()
                span.set_attribute("covise.outcome", "ok")
                log.info("message handled", duration_ms=round((time.perf_counter() - started) * 1000, 2))
        finally:
            structlog.contextvars.clear_contextvars()

    tag = await queue.consume(on_message)
    log.info("consuming queue", queue=queue_name, prefetch=prefetch)
    try:
        await stop.wait()
    finally:
        await queue.cancel(tag)
        await channel.close()`);
  }

  if (nats.length) {
    imports.add("import contextlib");
    imports.add("from nats.aio.msg import Msg");
    imports.add("from nats.errors import TimeoutError as NatsTimeoutError");
    imports.add("from nats.js import JetStreamContext");
    imports.add("from nats.js.api import AckPolicy, ConsumerConfig");
    gen.add("from gen.nats import stream_name");
    parts.push(NATS_CONSUMER);
  }

  if (kafka.length) {
    imports.add("from aiokafka import AIOKafkaConsumer, AIOKafkaProducer, ConsumerRecord");
    imports.add("from opentelemetry.trace import Span");
    gen.add("from gen.retry import connect_with_retry");
    parts.push(`async def _start_consumer(topic: str, bootstrap_servers: str, group_id: str) -> AIOKafkaConsumer:
    consumer = AIOKafkaConsumer(
        topic,
        bootstrap_servers=bootstrap_servers,
        group_id=group_id,
        enable_auto_commit=False,
        auto_offset_reset="earliest",
    )
    try:
        await consumer.start()
    except Exception:
        await consumer.stop()
        raise
    return consumer


async def _dead_letter(producer: AIOKafkaProducer, topic: str, record: ConsumerRecord) -> None:
    await producer.send_and_wait(f"{topic}.dlt", record.value, key=record.key, headers=list(record.headers or []))


async def _handle_record(
    record: ConsumerRecord,
    topic: str,
    handler: Handler,
    dead_letters: AIOKafkaProducer,
    max_retries: int,
    peer: str,
) -> None:
    headers = {k: v.decode(errors="replace") for k, v in (record.headers or [])}
    key = record.key.decode(errors="replace") if record.key else None
    structlog.contextvars.bind_contextvars(
        topic=topic, partition=record.partition, offset=record.offset, key=key, request_id=headers.get("x-request-id")
    )
    started = time.perf_counter()
    try:
        with consumer_span("kafka", topic, peer, headers) as span:
            span.set_attribute("messaging.destination.partition.id", str(record.partition))
            span.set_attribute("messaging.kafka.offset", record.offset)
            await _process(record, topic, handler, dead_letters, max_retries, headers, key, span, started)
    finally:
        structlog.contextvars.clear_contextvars()


async def _process(
    record: ConsumerRecord,
    topic: str,
    handler: Handler,
    dead_letters: AIOKafkaProducer,
    max_retries: int,
    headers: dict[str, str],
    key: str | None,
    span: Span,
    started: float,
) -> None:
    try:
        payload = json.loads(record.value)
    except (TypeError, ValueError) as exc:
        log.error("record is not valid JSON, sending to dead-letter topic")
        mark_error(span, exc, "dead_letter")
        await _dead_letter(dead_letters, topic, record)
        return
    for attempt in range(max_retries + 1):
        context = MessageContext(
            source="kafka",
            channel=topic,
            # A stable id from the publisher when it sent one (the outbox does), so a resend is recognisable.
            message_id=headers.get("message-id") or f"{topic}:{record.partition}:{record.offset}",
            attempt=attempt,
            request_id=headers.get("x-request-id"),
            key=key,
            partition=record.partition,
            offset=record.offset,
        )
        span.set_attribute("covise.attempt", attempt)
        try:
            await handler(payload, context)
        except Exception as exc:
            if attempt < max_retries:
                delay = _backoff(attempt)
                span.add_event("retry", {"attempt": attempt, "error": type(exc).__name__})
                log.warning("handler failed, retrying", attempt=attempt, exc_info=True, retry_in_s=delay)
                await asyncio.sleep(delay)
                continue
            mark_error(span, exc, "dead_letter")
            log.error("handler failed, sending to dead-letter topic", attempt=attempt, exc_info=True)
            await _dead_letter(dead_letters, topic, record)
            return
        span.set_attribute("covise.outcome", "ok")
        log.info("message handled", duration_ms=round((time.perf_counter() - started) * 1000, 2))
        return


async def consume_topic(
    topic: str,
    handler: Handler,
    *,
    bootstrap_servers: str,
    dead_letters: AIOKafkaProducer,
    group_id: str,
    peer: str,
    max_retries: int,
    stop: asyncio.Event,
) -> None:
    """Consume one Kafka topic as part of consumer group group_id until stop is set.

    Replicas of this worker share the group, so Kafka splits partitions between
    them. Offsets are committed after each batch is processed: a crash replays the
    uncommitted batch (at-least-once), so handlers must be idempotent. Records within a
    partition are processed in order; a failing record blocks its partition until it
    succeeds or is sent to <topic>.dlt.
    """
    consumer = await connect_with_retry(topic, lambda: _start_consumer(topic, bootstrap_servers, group_id))
    log.info("consuming topic", topic=topic, group_id=group_id)
    try:
        while not stop.is_set():
            batches = await consumer.getmany(timeout_ms=1000, max_records=100)
            for records in batches.values():
                for record in records:
                    await _handle_record(record, topic, handler, dead_letters, max_retries, peer)
            if batches:
                await consumer.commit()
    finally:
        await consumer.stop()`);
  }

  return `${doc(`Message consumption loops for ${ctx.node.id}.`)}
${pyImports([...imports, ...gen])}

log = get_logger(__name__)


${parts.join("\n\n\n")}
`;
}

function mainPy(ctx: PythonContext): string {
  const outbox = ctx.publishes.some((c) => c.outbox);
  const tasks: string[] = [];
  for (const c of ctx.consumes) {
    const dep = ctx.deps.find((d) => d.target.id === c.broker && d.protocol === c.kind)!;
    if (c.kind === "nats") {
      tasks.push(`consume_subject(
                resources.${dep.ident}_js,
                "${c.name}",
                handlers.${c.fn},
                durable="${ctx.node.id}",
                peer="${c.broker}",
                prefetch=${c.prefetch},
                max_retries=${c.maxRetries},
                stop=stop,
            )`);
    } else if (c.kind === "amqp") {
      tasks.push(`consume_queue(
                resources.${dep.ident},
                "${c.name}",
                handlers.${c.fn},
                peer="${c.broker}",
                prefetch=${c.prefetch},
                max_retries=${c.maxRetries},
                stop=stop,
            )`);
    } else {
      tasks.push(`consume_topic(
                "${c.name}",
                handlers.${c.fn},
                bootstrap_servers=settings.${dep.ident}_bootstrap_servers,
                dead_letters=resources.${dep.ident}_producer,
                group_id=settings.service_name,
                peer="${c.broker}",
                max_retries=${c.maxRetries},
                stop=stop,
            )`);
    }
  }
  const consumerImports = [
    ...(ctx.consumes.some((c) => c.kind === "amqp") ? ["consume_queue"] : []),
    ...(ctx.consumes.some((c) => c.kind === "nats") ? ["consume_subject"] : []),
    ...(ctx.consumes.some((c) => c.kind === "kafka") ? ["consume_topic"] : []),
  ];
  return `${doc(`Worker entrypoint for ${ctx.node.id}.

Runs one consumer per queue or topic connected on the diagram. If any consumer
crashes, the process exits non-zero so Docker restarts it: a half-working worker
that silently stopped consuming is worse than a visible restart.`)}
import asyncio
import contextlib
import signal
import sys
import time
from pathlib import Path

from app import handlers
${consumerImports.length ? `from gen.consumers import ${consumerImports.join(", ")}\n` : ""}from gen.logging import configure_logging, get_logger
${outbox ? "from gen.outbox import run_relay\n" : ""}from gen.resources import resources
from gen.settings import settings
from gen.telemetry import configure_telemetry, shutdown_telemetry

HEARTBEAT = Path("${HEARTBEAT_FILE}")
log = get_logger(__name__)


async def _heartbeat(stop: asyncio.Event) -> None:
    while not stop.is_set():
        await asyncio.to_thread(HEARTBEAT.write_text, str(time.time()))
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), timeout=5)


async def run() -> int:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)

    await resources.start()
    log.info("worker ready", service=settings.service_name)
    tasks = [
        asyncio.create_task(_heartbeat(stop), name="heartbeat"),
${outbox ? '        asyncio.create_task(run_relay(stop), name="outbox-relay"),\n' : ""}${tasks.map((t, i) => `        asyncio.create_task(\n            ${t},\n            name="consumer-${i + 1}",\n        ),`).join("\n")}
    ]
    exit_code = 0
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_EXCEPTION)
        for task in done:
            if not task.cancelled() and task.exception() is not None:
                log.error("consumer crashed", task=task.get_name(), exc_info=task.exception())
                exit_code = 1
    finally:
        stop.set()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await resources.stop()
        shutdown_telemetry()
        log.info("worker stopped")
    return exit_code


def main() -> None:
    configure_logging()
    configure_telemetry()
    sys.exit(asyncio.run(run()))


if __name__ == "__main__":
    main()
`;
}

function modelsPy(): string {
  return `"""Database models for this worker. This file is yours: Covise never overwrites it.

After adding models, create a migration:
    alembic revision --autogenerate -m "describe the change"
"""
from gen.db import Base

__all__ = ["Base"]
`;
}

function handlersPy(ctx: PythonContext): string {
  const fns = ctx.consumes.map(handlerFn);
  return handlersModule(ctx, fns);
}

function handlerFn(c: Channel): string {
  return `async def ${c.fn}(payload: dict[str, Any], ctx: MessageContext) -> None:
    """One ${c.kind === "amqp" ? "message from queue" : c.kind === "nats" ? "message on subject" : "record from topic"} "${c.name}" on ${c.broker}${c.peers.length ? `, published by ${c.peers.join(", ")}` : ""}.

    Raise to retry (with backoff, up to ${c.maxRetries} times) and then dead-letter.
    """
    log.info("processing", channel=ctx.channel, payload=payload)`;
}

function handlersModule(ctx: PythonContext, fns: string[]): string {
  return `"""Message handlers for ${ctx.node.id}. This file is yours: Covise created it once and never overwrites it.

Delivery is at-least-once: after a crash or retry the same message can arrive
again, so every handler must be idempotent. Use ctx.message_id to detect repeats,
or make the work naturally repeatable (upserts, "set" rather than "increment").
Use connections from gen.resources, for example: async with resources.db_sessions() as session.
"""
from typing import Any

from gen.context import MessageContext
from gen.logging import get_logger

log = get_logger(__name__)


${fns.join("\n\n\n")}
`;
}
