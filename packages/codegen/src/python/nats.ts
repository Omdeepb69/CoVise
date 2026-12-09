import { doc } from "./shared.js";

/** gen/nats.py: JetStream streams and publishing, shared by publishers and consumers. */
export function natsPy(): string {
  return `${doc(`NATS JetStream helpers: streams and publishing.

Each subject on the diagram has a stream that keeps its messages (by age and size),
and a dead-letter stream for <subject>.dlq. Every consuming block reads the stream
through its own durable consumer, so each block gets every message once, shared
among its replicas.`)}
import json
import re
import uuid
from collections.abc import Mapping
from typing import Any

from nats.js import JetStreamContext
from nats.js.api import RetentionPolicy, StreamConfig
from nats.js.errors import BadRequestError

from gen.logging import current_request_id, get_logger
from gen.telemetry import inject, producer_span

log = get_logger(__name__)
STREAM_IN_USE = 10058


def stream_name(subject: str) -> str:
    """Stream names cannot contain dots: orders.created is kept in ORDERS_CREATED."""
    return re.sub(r"[^A-Za-z0-9_-]", "_", subject).upper()


async def declare_stream(js: JetStreamContext, subject: str, *, max_age_s: float, max_bytes: int) -> None:
    """Create the subject's stream and its dead-letter stream, or bring them up to date.

    Every replica calls this at startup: creating a stream that exists with the same
    settings succeeds, and different settings (changed on the diagram) update it.
    """
    name = stream_name(subject)
    for stream, subjects in ((name, [subject]), (f"{name}_DLQ", [f"{subject}.dlq"])):
        config = StreamConfig(
            name=stream,
            subjects=subjects,
            retention=RetentionPolicy.LIMITS,
            max_age=max_age_s,
            max_bytes=max_bytes,
        )
        try:
            await js.add_stream(config)
        except BadRequestError as exc:
            if exc.err_code != STREAM_IN_USE:
                raise
            await js.update_stream(config)


async def publish_json(
    js: JetStreamContext,
    subject: str,
    payload: Mapping[str, Any],
    *,
    peer: str,
    message_id: str | None = None,
) -> str:
    """Publish and wait for JetStream to store it. Nats-Msg-Id drops a repeat within 2 minutes."""
    message_id = message_id or uuid.uuid4().hex
    headers: dict[str, str] = {"Nats-Msg-Id": message_id}
    request_id = current_request_id()
    if request_id:
        headers["x-request-id"] = request_id
    with producer_span("nats", subject, peer) as span:
        span.set_attribute("messaging.message.id", message_id)
        inject(headers)
        await js.publish(subject, json.dumps(payload, default=str).encode(), headers=headers, timeout=5)
    log.info("message published", subject=subject, message_id=message_id)
    return message_id
`;
}

/** consume_subject for gen/consumers.py. */
export const NATS_CONSUMER = `async def consume_subject(
    js: JetStreamContext,
    subject: str,
    handler: Handler,
    *,
    durable: str,
    peer: str,
    prefetch: int,
    max_retries: int,
    stop: asyncio.Event,
) -> None:
    """Consume one NATS subject through this block's durable JetStream consumer until stop is set.

    All replicas share the durable consumer, so each message goes to one of them. The
    server allows at most prefetch unacknowledged messages for the consumer as a whole.
    A message is acked only after the handler succeeds. On failure it is nak'd with a
    backoff and redelivered; after max_retries it is copied to <subject>.dlq and
    terminated. A handler running longer than 60s is presumed lost and redelivered.
    """
    subscription = await js.pull_subscribe(
        subject,
        durable=durable,
        stream=stream_name(subject),
        config=ConsumerConfig(
            ack_policy=AckPolicy.EXPLICIT,
            ack_wait=60,
            max_ack_pending=prefetch,
            max_deliver=max_retries + 2,
        ),
    )

    async def dead_letter(message: Msg, reason: str) -> None:
        headers = {**(message.headers or {}), "x-dead-letter-reason": reason}
        headers.pop("Nats-Msg-Id", None)
        await js.publish(f"{subject}.dlq", message.data, headers=headers, timeout=5)
        await message.term()

    async def on_message(message: Msg) -> None:
        headers = dict(message.headers or {})
        attempt = message.metadata.num_delivered - 1
        message_id = headers.get("Nats-Msg-Id")
        request_id = headers.get("x-request-id")
        structlog.contextvars.bind_contextvars(
            subject=subject, message_id=message_id, attempt=attempt, request_id=request_id
        )
        started = time.perf_counter()
        try:
            with consumer_span("nats", subject, peer, headers) as span:
                span.set_attribute("messaging.message.id", message_id or "")
                span.set_attribute("covise.attempt", attempt)
                try:
                    payload = json.loads(message.data)
                except ValueError as exc:
                    log.error("message is not valid JSON, dead-lettering")
                    mark_error(span, exc, "dead_letter")
                    await dead_letter(message, "invalid JSON")
                    return
                context = MessageContext(
                    source="nats",
                    channel=subject,
                    message_id=message_id,
                    attempt=attempt,
                    request_id=request_id,
                )
                try:
                    await handler(payload, context)
                except Exception as exc:
                    if attempt < max_retries:
                        delay = _backoff(attempt)
                        mark_error(span, exc, "retry")
                        log.warning("handler failed, retrying", exc_info=True, retry_in_s=delay)
                        await message.nak(delay=delay)
                    else:
                        mark_error(span, exc, "dead_letter")
                        log.error("handler failed, dead-lettering", exc_info=True)
                        await dead_letter(message, type(exc).__name__)
                    return
                await message.ack()
                span.set_attribute("covise.outcome", "ok")
                log.info("message handled", duration_ms=round((time.perf_counter() - started) * 1000, 2))
        finally:
            structlog.contextvars.clear_contextvars()

    log.info("consuming subject", subject=subject, durable=durable, max_ack_pending=prefetch)
    try:
        while not stop.is_set():
            try:
                # Waiting for messages is not traffic: nothing here makes a span.
                messages = await subscription.fetch(prefetch, timeout=5)
            except (NatsTimeoutError, TimeoutError):
                continue
            await asyncio.gather(*(on_message(m) for m in messages))
    finally:
        with contextlib.suppress(Exception):
            await subscription.unsubscribe()`;
