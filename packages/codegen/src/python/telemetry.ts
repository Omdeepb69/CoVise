import { doc, servesHttp, type PythonContext } from "./shared.js";
import { pyImports } from "./imports.js";
import { isRealtime } from "./realtime.js";

/**
 * One matched OpenTelemetry release set. The SDK (1.x) and the instrumentation
 * packages (0.x beta) are released together; mixing versions fails to resolve or
 * breaks at import time, so they are pinned exactly and upgraded together.
 */
export const OTEL_REQUIREMENTS = {
  core: ["opentelemetry-api==1.46.1", "opentelemetry-sdk==1.46.1", "opentelemetry-exporter-otlp-proto-http==1.46.1", "opentelemetry-instrumentation==0.67b1"],
  fastapi: "opentelemetry-instrumentation-fastapi==0.67b1",
  httpx: "opentelemetry-instrumentation-httpx==0.67b1",
  sqlalchemy: "opentelemetry-instrumentation-sqlalchemy==0.67b1",
  redis: "opentelemetry-instrumentation-redis==0.67b1",
  pymongo: "opentelemetry-instrumentation-pymongo==0.67b1",
};

export function otelRequirements(ctx: PythonContext): string[] {
  const has = (p: string) => ctx.deps.some((d) => d.protocol === p);
  return [
    ...OTEL_REQUIREMENTS.core,
    ...(servesHttp(ctx) ? [OTEL_REQUIREMENTS.fastapi] : []),
    ...(has("http") || has("vector") ? [OTEL_REQUIREMENTS.httpx] : []),
    ...(has("sql") ? [OTEL_REQUIREMENTS.sqlalchemy] : []),
    ...(has("redis") ? [OTEL_REQUIREMENTS.redis] : []),
    ...(has("mongo") ? [OTEL_REQUIREMENTS.pymongo] : []),
  ];
}

export function telemetryPy(ctx: PythonContext): string {
  // Qdrant's client speaks HTTP through httpx: traced like any HTTP call, then tagged as Qdrant.
  const has = (p: string) => ctx.deps.some((d) => d.protocol === p || (p === "http" && d.protocol === "vector"));
  const imports = [
    "import os",
    "from collections.abc import Iterator, Mapping, MutableMapping",
    "from contextlib import contextmanager",
    "from typing import Any",
    "from opentelemetry import context, propagate, trace",
    "from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter",
    "from opentelemetry.instrumentation.utils import is_instrumentation_enabled, suppress_instrumentation",
    "from opentelemetry.sdk.trace import TracerProvider",
    "from opentelemetry.sdk.trace.export import BatchSpanProcessor",
    "from opentelemetry.trace import Span, SpanKind, Status, StatusCode",
  ];
  if (has("redis")) imports.push("from opentelemetry.instrumentation.redis import RedisInstrumentor");
  if (has("mongo")) imports.push("from opentelemetry.instrumentation.pymongo import PymongoInstrumentor");
  if (has("http")) {
    imports.push("from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor");
    imports.push("from urllib.parse import urlsplit");
  }
  if (has("sql")) {
    imports.push("from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor");
    imports.push("from sqlalchemy.ext.asyncio import AsyncEngine");
  }
  const realtime = isRealtime(ctx);
  if (realtime) {
    imports.push("import socket");
    imports.push("from collections.abc import Callable, Iterable");
    imports.push("from opentelemetry import metrics");
    imports.push("from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter");
    imports.push("from opentelemetry.metrics import CallbackOptions, Observation");
    imports.push("from opentelemetry.sdk.metrics import MeterProvider");
    imports.push("from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader");
  }
  if (servesHttp(ctx)) {
    imports.push("from fastapi import FastAPI");
    imports.push("from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor");
  }

  const instrument: string[] = [];
  if (has("redis")) instrument.push("    RedisInstrumentor().instrument(tracer_provider=provider)");
  if (has("mongo")) instrument.push("    PymongoInstrumentor().instrument(tracer_provider=provider)");
  if (has("http")) {
    instrument.push("    HTTPXClientInstrumentor().instrument(\n        tracer_provider=provider, request_hook=_tag_peer, async_request_hook=_tag_peer_async\n    )");
  }

  const extras: string[] = [];
  if (has("http")) {
    extras.push(`def register_peer(base_url: str, node: str, system: str | None = None) -> None:
    """Name the diagram block behind a base URL, so a call to api.openai.com lands on its edge.

    Matched by host and path prefix, longest prefix first, so two APIs behind one host stay apart.
    system names a database spoken to over HTTP (qdrant), so its calls count as that database's.
    """
    parts = urlsplit(base_url)
    if parts.hostname:
        _PEERS.append((parts.hostname, parts.path.rstrip("/"), node, system))
        _PEERS.sort(key=lambda peer: len(peer[1]), reverse=True)


def _tag_peer(span: Span, request: Any) -> None:
    url = request[1]  # RequestInfo(method, url, headers, stream, extensions)
    if hasattr(url, "host"):
        host, path = url.host, url.path
    else:
        host, path = url[1].decode("ascii", "replace"), url[3].decode("ascii", "replace").split("?")[0]
    for peer_host, prefix, node, system in _PEERS:
        if host == peer_host and (not prefix or path == prefix or path.startswith(prefix + "/")):
            if span.is_recording():
                span.set_attribute(PEER, node)
                if system:
                    span.set_attribute("db.system.name", system)
            return


async def _tag_peer_async(span: Span, request: Any) -> None:
    _tag_peer(span, request)`);
  }
  if (servesHttp(ctx)) {
    extras.push(`def instrument_app(app: FastAPI) -> None:
    """Trace every request except health probes, which would otherwise look like real traffic.${realtime ? "\n\n    WebSockets (ws://) are left to gen.realtime, which traces each connect and message:\n    a span for the whole socket would last minutes.\n    " : ""}"""
    if _provider is not None:
        FastAPIInstrumentor.instrument_app(
            app,
            tracer_provider=_provider,
            excluded_urls="/healthz,/readyz${realtime ? ",^wss?://" : ""}",
            exclude_spans=["receive", "send"],
        )`);
  }
  if (realtime) {
    extras.push(`def observe_connections(count: Callable[[], int]) -> None:
    """Report this process's open WebSockets every 2s, as covise.websocket.connections."""
    if _meters is None:
        return
    instance = f"{socket.gethostname()}:{os.getpid()}"

    def observe(_: CallbackOptions) -> Iterable[Observation]:
        yield Observation(count(), {"instance": instance})

    _meters.get_meter("covise").create_observable_gauge(
        "covise.websocket.connections", callbacks=[observe], unit="{connection}", description="Open WebSockets"
    )`);
  }
  if (has("sql")) {
    extras.push(`def instrument_engine(engine: AsyncEngine) -> None:
    if _provider is not None:
        SQLAlchemyInstrumentor().instrument(engine=engine.sync_engine, tracer_provider=_provider)`);
  }

  return `${doc(`Tracing for ${ctx.node.id} with OpenTelemetry.

Spans go to the OTel collector over OTLP (OTEL_EXPORTER_OTLP_ENDPOINT), which
forwards them to the Covise live view, or to any backend you point it at.
Library instrumentation covers HTTP, SQL and Redis. Messaging and object storage
spans are created here, so each one names the block it talks to (covise.peer)
and carries the trace across queues and topics in message headers.

Health checks and startup connection attempts run with instrumentation
suppressed: they happen on a timer, and tracing them would show traffic on an
idle system.`)}
${pyImports(imports)}

PEER = "covise.peer"
_provider: TracerProvider | None = None
tracer = trace.get_tracer("covise")${realtime ? "\n_meters: MeterProvider | None = None" : ""}${has("http") ? '\n_PEERS: list[tuple[str, str, str, str | None]] = []' : ""}


def configure_telemetry() -> None:
    """Set up tracing once per process. Does nothing when no OTLP endpoint is set."""
    global _provider
    if _provider is not None or not os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT"):
        return
    if os.environ.get("OTEL_SDK_DISABLED", "").lower() == "true":
        return
    provider = TracerProvider()
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(), schedule_delay_millis=500))
    trace.set_tracer_provider(provider)
    _provider = provider${realtime ? `
    global _meters
    _meters = MeterProvider(metric_readers=[PeriodicExportingMetricReader(OTLPMetricExporter(), export_interval_millis=2000)])
    metrics.set_meter_provider(_meters)` : ""}
${instrument.join("\n")}${instrument.length ? "\n" : ""}

def shutdown_telemetry() -> None:
    """Flush buffered spans. Call on shutdown so the last requests are not lost."""
    if _provider is not None:
        _provider.shutdown()${realtime ? "\n    if _meters is not None:\n        _meters.shutdown()" : ""}


${extras.join("\n\n\n")}${extras.length ? "\n\n\n" : ""}@contextmanager
def quiet() -> Iterator[None]:
    """Run without creating spans: for probes and retries that are not user traffic."""
    with suppress_instrumentation():
        yield


def current_trace_ids() -> tuple[str, str] | None:
    span_context = trace.get_current_span().get_span_context()
    if not span_context.is_valid:
        return None
    return format(span_context.trace_id, "032x"), format(span_context.span_id, "016x")


def inject(carrier: MutableMapping[str, Any]) -> None:
    """Write the current trace context (traceparent) into message headers."""
    propagate.inject(carrier)


def mark_error(span: Span, exc: BaseException, outcome: str) -> None:
    span.record_exception(exc)
    span.set_status(Status(StatusCode.ERROR, type(exc).__name__))
    span.set_attribute("covise.outcome", outcome)


@contextmanager
def producer_span(system: str, destination: str, peer: str) -> Iterator[Span]:
    with _span(
        f"{destination} publish",
        SpanKind.PRODUCER,
        {
            "messaging.system": system,
            "messaging.destination.name": destination,
            "messaging.operation.type": "send",
            PEER: peer,
        },
    ) as span:
        yield span


@contextmanager
def consumer_span(system: str, destination: str, peer: str, headers: Mapping[str, str]) -> Iterator[Span]:
    """Continue the publisher's trace: the handler's work becomes part of the request that caused it."""
    parent = propagate.extract(dict(headers))
    token = context.attach(parent)
    try:
        with _span(
            f"{destination} process",
            SpanKind.CONSUMER,
            {
                "messaging.system": system,
                "messaging.destination.name": destination,
                "messaging.operation.type": "process",
                PEER: peer,
            },
        ) as span:
            yield span
    finally:
        context.detach(token)


@contextmanager
def client_span(name: str, peer: str, attributes: Mapping[str, Any]) -> Iterator[Span]:
    with _span(name, SpanKind.CLIENT, {**attributes, PEER: peer}) as span:
        yield span


@contextmanager
def _span(name: str, kind: SpanKind, attributes: Mapping[str, Any]) -> Iterator[Span]:
    if not is_instrumentation_enabled():
        yield trace.INVALID_SPAN
        return
    with tracer.start_as_current_span(name, kind=kind, attributes=dict(attributes)) as span:
        yield span
`;
}
