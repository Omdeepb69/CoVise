import type { NormalizedNode, NormalizedSystem } from "@covise/core";
import { isExternal, settingsFields, type Dependency } from "../connections.js";
import { IDEMPOTENCY_TABLE, idempotencyDdl, usesIdempotency } from "./idempotency.js";
import { OUTBOX_TABLE, outboxDdl } from "./outbox.js";
import { SAGA_EVENT_TABLE, SAGA_TABLE, sagaDdl } from "./saga.js";
import { OFFSET_TABLE, STATE_TABLE, projectionDdl } from "./projection.js";
import { GENERATED_HEADER, pyIdent } from "../naming.js";
import type { GeneratedFile } from "../types.js";
import type { Channel } from "./channels.js";
import { pyImports } from "./imports.js";
import { otelRequirements } from "./telemetry.js";
import { authMode, authRequirements, authSettingsFields, forwardsAuth } from "./auth.js";

export type PythonKind = "service" | "worker" | "saga" | "projection";

/** Serves HTTP with FastAPI: services and saga orchestrators. */
export const servesHttp = (ctx: { kind: PythonKind }) => ctx.kind !== "worker";

export interface PythonContext {
  system: NormalizedSystem;
  node: NormalizedNode;
  kind: PythonKind;
  dir: string;
  deps: Dependency[];
  publishes: Channel[];
  consumes: Channel[];
  sql?: Dependency;
}

export const UV_IMAGE = "ghcr.io/astral-sh/uv:0.10.8";

export function doc(summary: string): string {
  return `"""${summary}\n\n${GENERATED_HEADER}\n"""`;
}

export function file(ctx: PythonContext, path: string, content: string, owner: "generated" | "scaffold" = "generated"): GeneratedFile {
  return { path: `${ctx.dir}/${path}`, content: content.endsWith("\n") ? content : `${content}\n`, owner };
}

const has = (ctx: PythonContext, protocol: Dependency["protocol"]) => ctx.deps.some((d) => d.protocol === protocol);

export function requirements(ctx: PythonContext): string {
  const reqs = ["pydantic-settings>=2.6,<3", "structlog>=24.4"];
  if (servesHttp(ctx)) reqs.push("fastapi>=0.115,<1", "uvicorn[standard]>=0.32,<1");
  if (has(ctx, "sql")) {
    reqs.push("sqlalchemy[asyncio]>=2.0.36,<2.1", "alembic>=1.14,<2");
    // The driver per database: asyncpg for PostgreSQL (and PgBouncer, replicas), aiomysql for MySQL.
    const sql = ctx.deps.filter((d) => d.protocol === "sql");
    if (sql.some((d) => d.target.type !== "mysql")) reqs.push("asyncpg>=0.30,<1");
    if (sql.some((d) => d.target.type === "mysql")) reqs.push("aiomysql>=0.2,<1");
  }
  if (has(ctx, "redis")) reqs.push("redis>=5.2,<7");
  if (has(ctx, "mongo")) reqs.push("pymongo>=4.13,<5");
  if (has(ctx, "search")) reqs.push("elasticsearch[async]>=9.1,<10");
  if (has(ctx, "cql")) reqs.push("cassandra-driver>=3.29,<4");
  if (has(ctx, "vector")) reqs.push("qdrant-client>=1.15,<2");
  if (has(ctx, "nats")) reqs.push("nats-py>=2.10,<3");
  if (has(ctx, "amqp")) reqs.push("aio-pika>=9.5,<10");
  // A read model imports aiokafka even before a topic is connected.
  if (has(ctx, "kafka") || ctx.kind === "projection") reqs.push("aiokafka>=0.12,<1");
  if (has(ctx, "s3")) reqs.push("boto3>=1.35,<2");
  // The saga engine imports httpx even before any participant is connected.
  if (has(ctx, "http") || ctx.kind === "saga") reqs.push("httpx>=0.28,<1");
  reqs.push(...authRequirements(ctx));
  reqs.push(...otelRequirements(ctx));
  return `# ${GENERATED_HEADER}\n# Add your own packages to ../requirements.txt.\n${reqs.sort().join("\n")}\n`;
}

export function settingsPy(ctx: PythonContext): string {
  const fields = [...ctx.deps.flatMap(settingsFields), ...authSettingsFields(ctx)];
  return `${doc(`Configuration for ${ctx.node.id}, read from environment variables.

Each field maps to an upper-case variable: db_url <- DB_URL. Docker Compose sets
them from the connections on the diagram; in the cloud they come from the task
definition and the secrets manager.`)}
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    service_name: str = "${ctx.node.id}"
    log_level: str = "INFO"
${fields.map((f) => `    ${f}`).join("\n")}


settings = Settings()
`;
}

export function loggingPy(ctx: PythonContext): string {
  return `${doc("Structured JSON logging. Every line carries the service name and, inside a request or message, its request_id.")}
import logging
import sys
from typing import Any

import structlog

from gen.settings import settings
from gen.telemetry import current_trace_ids


def _add_service(_: Any, __: str, event: dict[str, Any]) -> dict[str, Any]:
    event.setdefault("service", settings.service_name)
    return event


def _add_trace(_: Any, __: str, event: dict[str, Any]) -> dict[str, Any]:
    """Link each line to its trace, so the live view can show the logs of one request."""
    ids = current_trace_ids()
    if ids is not None:
        event.setdefault("trace_id", ids[0])
        event.setdefault("span_id", ids[1])
    return event


def configure_logging() -> None:
    shared: list[Any] = [
        structlog.contextvars.merge_contextvars,
        structlog.stdlib.add_log_level,
        structlog.stdlib.add_logger_name,
        structlog.processors.TimeStamper(fmt="iso", utc=True),
        _add_service,
        _add_trace,
    ]
    structlog.configure(
        processors=[*shared, structlog.stdlib.ProcessorFormatter.wrap_for_formatter],
        logger_factory=structlog.stdlib.LoggerFactory(),
        wrapper_class=structlog.stdlib.BoundLogger,
        cache_logger_on_first_use=True,
    )
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(
        structlog.stdlib.ProcessorFormatter(
            foreign_pre_chain=shared,
            processors=[
                structlog.stdlib.ProcessorFormatter.remove_processors_meta,
                structlog.processors.format_exc_info,
                structlog.processors.JSONRenderer(),
            ],
        )
    )
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(settings.log_level.upper())
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"${ctx.kind === "worker" || has(ctx, "kafka") ? ', "aiokafka"' : ""}):
        logger = logging.getLogger(name)
        logger.handlers.clear()
        logger.propagate = True
    logging.getLogger("uvicorn.access").disabled = True


def get_logger(name: str) -> structlog.stdlib.BoundLogger:
    return structlog.stdlib.get_logger(name)


def current_request_id() -> str | None:
    value = structlog.contextvars.get_contextvars().get("request_id")
    return str(value) if value else None
`;
}

export function retryPy(): string {
  return `${doc(`Startup retries for dependencies.

Containers start in parallel, so a database may still be booting when a service
starts. Retrying with exponential backoff and jitter turns that race into a short
wait instead of a crash loop. Jitter stops every replica retrying in lockstep.`)}
import asyncio
import random
from collections.abc import Awaitable, Callable

from gen.logging import get_logger

log = get_logger(__name__)


async def connect_with_retry[T](
    name: str,
    attempt: Callable[[], Awaitable[T]],
    *,
    attempts: int = 30,
    base_delay: float = 0.5,
    max_delay: float = 5.0,
) -> T:
    for number in range(1, attempts + 1):
        try:
            result = await attempt()
        except Exception as exc:
            if number == attempts:
                log.error("dependency unavailable, giving up", dependency=name, attempts=number)
                raise
            delay = min(max_delay, base_delay * 2 ** (number - 1)) * random.uniform(0.5, 1.0)
            log.warning(
                "dependency not ready, retrying",
                dependency=name,
                attempt=number,
                delay_s=round(delay, 2),
                error=str(exc),
            )
            await asyncio.sleep(delay)
        else:
            if number > 1:
                log.info("dependency connected", dependency=name, attempts=number)
            return result
    raise RuntimeError("unreachable")
`;
}

export function dbPy(ctx: PythonContext): string {
  const schema = pyIdent(ctx.node.id);
  return `${doc(`SQLAlchemy base for ${ctx.node.id}'s tables.

All tables live in the Postgres schema "${schema}", so services that share a
database server cannot collide on table names, and ownership is visible.`)}
from sqlalchemy import MetaData
from sqlalchemy.orm import DeclarativeBase

SCHEMA = "${schema}"

NAMING_CONVENTION = {
    "ix": "ix_%(column_0_label)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}


class Base(DeclarativeBase):
    metadata = MetaData(schema=SCHEMA, naming_convention=NAMING_CONVENTION)
`;
}

export function storagePy(): string {
  return `${doc(`Async wrapper around an S3 bucket.

boto3 is synchronous, so each call runs in a worker thread to keep the event loop free.`)}
import asyncio
from collections.abc import Callable
from typing import Any

from botocore.exceptions import ClientError

from gen.telemetry import client_span


class Bucket:
    def __init__(self, client: Any, name: str, peer: str) -> None:
        self.client = client
        self.name = name
        self.peer = peer

    async def _call(self, operation: str, method: Callable[..., Any], **kwargs: Any) -> Any:
        attributes = {"rpc.system": "aws-api", "rpc.service": "S3", "rpc.method": operation, "aws.s3.bucket": self.name}
        with client_span(f"S3.{operation}", self.peer, attributes):
            return await asyncio.to_thread(method, **kwargs)

    async def ensure(self) -> None:
        try:
            await self._call("HeadBucket", self.client.head_bucket, Bucket=self.name)
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") not in ("404", "NoSuchBucket", "NotFound"):
                raise
            try:
                await self._call("CreateBucket", self.client.create_bucket, Bucket=self.name)
            except ClientError as create_exc:
                code = create_exc.response.get("Error", {}).get("Code")
                if code not in ("BucketAlreadyOwnedByYou", "BucketAlreadyExists"):
                    raise

    async def exists(self) -> bool:
        try:
            await self._call("HeadBucket", self.client.head_bucket, Bucket=self.name)
        except ClientError:
            return False
        return True

    async def put(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> None:
        await self._call(
            "PutObject", self.client.put_object, Bucket=self.name, Key=key, Body=data, ContentType=content_type
        )

    async def get(self, key: str) -> tuple[bytes, str] | None:
        try:
            response = await self._call("GetObject", self.client.get_object, Bucket=self.name, Key=key)
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in ("NoSuchKey", "404"):
                return None
            raise
        body = await asyncio.to_thread(response["Body"].read)
        return body, response.get("ContentType", "application/octet-stream")

    async def delete(self, key: str) -> None:
        await self._call("DeleteObject", self.client.delete_object, Bucket=self.name, Key=key)

    def presigned_get_url(self, key: str, expires_in: int = 3600) -> str:
        return self.client.generate_presigned_url(
            "get_object", Params={"Bucket": self.name, "Key": key}, ExpiresIn=expires_in
        )
`;
}

function buckets(dep: Dependency): string[] {
  return [...new Set(dep.edges.map((e) => (e.protocol === "s3" ? e.config.bucket : "")).filter(Boolean))].sort();
}

export function bucketAttr(dep: Dependency, bucket: string): string {
  return `${dep.ident}_${pyIdent(bucket)}`;
}

export function resourcesPy(ctx: PythonContext): string {
  const imports = new Set<string>(["from typing import Any"]);
  const fromGen = new Set<string>([
    "from gen.logging import get_logger",
    "from gen.retry import connect_with_retry",
    "from gen.settings import settings",
    "from gen.telemetry import quiet",
  ]);
  const init: string[] = [];
  const props: string[] = [];
  const start: string[] = [];
  const stop: string[] = [];
  const checks: string[] = [];
  const helpers: string[] = [];

  const prop = (name: string, type: string, dependency: string) => {
    init.push(`        self._${name}: ${type} | None = None`);
    props.push(`    @property
    def ${name}(self) -> ${type}:
        if self._${name} is None:
            raise RuntimeError("${dependency} is not connected yet: resources.start() has not finished")
        return self._${name}
`);
  };

  for (const dep of ctx.deps) {
    const p = dep.ident;
    const id = dep.target.id;
    switch (dep.protocol) {
      case "sql": {
        imports.add("from sqlalchemy import text");
        imports.add("from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine");
        const pool = Math.max(...dep.edges.map((e) => (e.protocol === "sql" ? e.config.poolSize : 5)));
        fromGen.add("from gen.telemetry import instrument_engine");
        prop(`${p}_engine`, "AsyncEngine", id);
        prop(`${p}_sessions`, "async_sessionmaker[AsyncSession]", id);
        start.push(`        engine = create_async_engine(
            settings.${p}_url,
            pool_size=${pool},
            max_overflow=${pool},
            pool_timeout=10,
            pool_pre_ping=True,
            pool_recycle=1800,
        )
        instrument_engine(engine)
        await connect_with_retry("${id}", lambda: _ping_sql(engine))
        self._${p}_engine = engine
        self._${p}_sessions = async_sessionmaker(engine, expire_on_commit=False)`);
        stop.push(`        if self._${p}_engine is not None:
            await self._${p}_engine.dispose()`);
        checks.push(`        checks["${id}"] = await _check(_ping_sql(self.${p}_engine))`);
        if (!helpers.some((h) => h.includes("_ping_sql"))) {
          helpers.push(`async def _ping_sql(engine: "AsyncEngine") -> None:
    async with engine.connect() as connection:
        await connection.execute(text("SELECT 1"))`);
        }
        break;
      }
      case "nats": {
        imports.add("import nats");
        imports.add("from nats.aio.client import Client as NatsClient");
        imports.add("from nats.js import JetStreamContext");
        fromGen.add("from gen.nats import declare_stream");
        prop(p, "NatsClient", id);
        prop(`${p}_js`, "JetStreamContext", id);
        const maxAge = Number(dep.target.config.maxAgeHours ?? 24) * 3600;
        const maxBytes = Number(dep.target.config.maxMbPerStream ?? 256) * 1024 * 1024;
        const subjects = [...new Set([...ctx.publishes, ...ctx.consumes].filter((c) => c.kind === "nats" && c.broker === id).map((c) => c.name))].sort();
        start.push(`        ${p} = await connect_with_retry(
            "${id}",
            lambda: nats.connect(settings.${p}_url, name=settings.service_name, max_reconnect_attempts=-1),
        )
        self._${p} = ${p}
        self._${p}_js = ${p}.jetstream()${subjects
          .map((s) => `
        await declare_stream(self._${p}_js, "${s}", max_age_s=${maxAge}, max_bytes=${maxBytes})`)
          .join("")}`);
        stop.push(`        if self._${p} is not None:
            await self._${p}.drain()`);
        checks.push(`        checks["${id}"] = "ok" if self.${p}.is_connected else "disconnected"`);
        break;
      }
      case "mongo": {
        imports.add("from pymongo import AsyncMongoClient");
        imports.add("from pymongo.asynchronous.database import AsyncDatabase");
        const pool = Math.max(...dep.edges.map((e) => (e.protocol === "mongo" ? e.config.poolSize : 20)));
        prop(`${p}_client`, "AsyncMongoClient[dict[str, Any]]", id);
        prop(p, "AsyncDatabase[dict[str, Any]]", id);
        imports.add("from typing import Any");
        // Each service keeps its collections in its own database, like its own SQL schema.
        start.push(`        ${p}_client: AsyncMongoClient[dict[str, Any]] = AsyncMongoClient(
            settings.${p}_url, maxPoolSize=${pool}, serverSelectionTimeoutMS=5000, appname=settings.service_name
        )
        await connect_with_retry("${id}", lambda: ${p}_client.admin.command("ping"))
        self._${p}_client = ${p}_client
        self._${p} = ${p}_client.get_database("${pyIdent(ctx.node.id)}")`);
        stop.push(`        if self._${p}_client is not None:
            await self._${p}_client.close()`);
        checks.push(`        checks["${id}"] = await _check(self.${p}_client.admin.command("ping"))`);
        break;
      }
      case "search": {
        imports.add("from elasticsearch import AsyncElasticsearch");
        const cfg = dep.edges.find((e) => e.protocol === "search")?.config ?? { connections: 10, timeoutSeconds: 10 };
        prop(p, "AsyncElasticsearch", id);
        // Its spans come from the client itself. Probes go through the transport, which is not traced.
        start.push(`        ${p} = AsyncElasticsearch(
            settings.${p}_url, connections_per_node=${cfg.connections}, request_timeout=${cfg.timeoutSeconds}
        )
        await connect_with_retry("${id}", lambda: _ping_search(${p}))
        self._${p} = ${p}`);
        stop.push(`        if self._${p} is not None:
            await self._${p}.close()`);
        checks.push(`        checks["${id}"] = await _check(_ping_search(self.${p}))`);
        if (!helpers.some((h) => h.includes("_ping_search"))) {
          helpers.push(`async def _ping_search(client: "AsyncElasticsearch") -> None:
    """Cluster health without a trace: the transport sits below the client's own spans."""
    response = await client.transport.perform_request("GET", "/_cluster/health", headers={"accept": "application/json"})
    if response.body.get("status") == "red":
        raise RuntimeError("cluster health is red")`);
        }
        break;
      }
      case "cql": {
        fromGen.add("from gen.cql import CqlSession, connect_cql");
        const cfg = dep.edges.find((e) => e.protocol === "cql")?.config ?? { consistency: "LOCAL_QUORUM", timeoutSeconds: 10 };
        prop(p, "CqlSession", id);
        // Each service keeps its tables in its own keyspace, like its own SQL schema.
        start.push(`        self._${p} = await connect_with_retry(
            "${id}",
            lambda: connect_cql(
                settings.${p}_hosts.split(","),
                peer="${id}",
                keyspace="${pyIdent(ctx.node.id)}",
                consistency="${cfg.consistency}",
                timeout_s=${cfg.timeoutSeconds},
            ),
        )`);
        stop.push(`        if self._${p} is not None:
            await self._${p}.close()`);
        checks.push(`        checks["${id}"] = "ok" if self.${p}.is_up() else "no node is up"`);
        break;
      }
      case "vector": {
        imports.add("from qdrant_client import AsyncQdrantClient");
        fromGen.add("from gen.telemetry import register_peer");
        const cfg = dep.edges.find((e) => e.protocol === "vector")?.config ?? { timeoutSeconds: 10 };
        prop(p, "AsyncQdrantClient", id);
        start.push(`        ${p} = AsyncQdrantClient(url=settings.${p}_url, timeout=${Math.max(1, Math.round(cfg.timeoutSeconds))}, check_compatibility=False)
        register_peer(settings.${p}_url, "${id}", system="qdrant")
        await connect_with_retry("${id}", ${p}.get_collections)
        self._${p} = ${p}`);
        stop.push(`        if self._${p} is not None:
            await self._${p}.close()`);
        checks.push(`        checks["${id}"] = await _check(self.${p}.get_collections())`);
        break;
      }
      case "redis": {
        imports.add("from redis.asyncio import Redis");
        const prefix = dep.edges[0]?.protocol === "redis" ? dep.edges[0].config.keyPrefix : "";
        prop(p, "Redis", id);
        init.push(`        self.${p}_key_prefix = "${prefix}"`);
        start.push(`        ${p} = Redis.from_url(settings.${p}_url, decode_responses=True, socket_timeout=5, health_check_interval=30)
        await connect_with_retry("${id}", ${p}.ping)
        self._${p} = ${p}`);
        stop.push(`        if self._${p} is not None:
            await self._${p}.aclose()`);
        checks.push(`        checks["${id}"] = await _check(self.${p}.ping())`);
        break;
      }
      case "amqp": {
        imports.add("import aio_pika");
        imports.add("from aio_pika.abc import AbstractChannel, AbstractRobustConnection");
        prop(p, "AbstractRobustConnection", id);
        prop(`${p}_channel`, "AbstractChannel", id);
        const queues = ctx.publishes.filter((c) => c.kind === "amqp" && c.broker === id).map((c) => c.name);
        if (queues.length) fromGen.add("from gen.amqp import declare_queue");
        start.push(`        ${p} = await connect_with_retry(
            "${id}",
            lambda: aio_pika.connect_robust(
                settings.${p}_url,
                client_properties={"connection_name": settings.service_name},
            ),
        )
        self._${p} = ${p}
        self._${p}_channel = await ${p}.channel(publisher_confirms=True)${queues
          .map((q) => `\n        await declare_queue(self._${p}_channel, "${q}")`)
          .join("")}`);
        stop.push(`        if self._${p} is not None:
            await self._${p}.close()`);
        checks.push(`        checks["${id}"] = "ok" if not self.${p}.is_closed else "closed"`);
        break;
      }
      case "kafka": {
        imports.add("from aiokafka import AIOKafkaProducer");
        imports.add("import asyncio");
        fromGen.add("from gen.kafka import start_producer");
        prop(`${p}_producer`, "AIOKafkaProducer", id);
        start.push(`        self._${p}_producer = await connect_with_retry(
            "${id}", lambda: start_producer(settings.${p}_bootstrap_servers)
        )`);
        stop.push(`        if self._${p}_producer is not None:
            await self._${p}_producer.stop()`);
        const topic = dep.edges.find((e) => e.protocol === "kafka")?.config;
        const probe = topic && "topic" in topic ? topic.topic : undefined;
        if (probe) {
          checks.push(`        checks["${id}"] = await _check(
            asyncio.wait_for(self.${p}_producer.partitions_for("${probe}"), 3)
        )`);
        }
        break;
      }
      case "s3": {
        imports.add("import boto3");
        imports.add("from botocore.config import Config as BotoConfig");
        fromGen.add("from gen.storage import Bucket");
        prop(p, "Any", id);
        const names = buckets(dep);
        for (const b of names) prop(bucketAttr(dep, b), "Bucket", id);
        start.push(`        ${p} = boto3.client(
            "s3",
            endpoint_url=settings.${p}_endpoint,
            aws_access_key_id=settings.${p}_access_key,
            aws_secret_access_key=settings.${p}_secret_key,
            region_name=settings.${p}_region,
            config=BotoConfig(
                s3={"addressing_style": "path"},
                retries={"max_attempts": 3, "mode": "standard"},
                connect_timeout=3,
                read_timeout=10,
            ),
        )
        self._${p} = ${p}${names
          .map(
            (b) => `
        self._${bucketAttr(dep, b)} = Bucket(${p}, "${b}", "${id}")
        await connect_with_retry("${id}", self._${bucketAttr(dep, b)}.ensure)`,
          )
          .join("")}`);
        for (const b of names) {
          checks.push(`        checks["${id}/${b}"] = "ok" if await self.${bucketAttr(dep, b)}.exists() else "missing"`);
        }
        break;
      }
      case "http": {
        imports.add("import httpx");
        fromGen.add("from gen.telemetry import register_peer");
        const external = isExternal(dep.target);
        const first = dep.edges[0];
        const cfg = first?.protocol === "http" ? first.config : { timeoutMs: 5000, retries: 2, circuitBreaker: false, failureThreshold: 5, openSeconds: 10 };
        const inner = `httpx.AsyncHTTPTransport(retries=${cfg.retries})`;
        if (cfg.circuitBreaker) fromGen.add("from gen.circuit import CircuitBreakerTransport");
        const transport = cfg.circuitBreaker
          ? `CircuitBreakerTransport(
                ${inner},
                dependency="${id}",
                failure_threshold=${cfg.failureThreshold},
                open_seconds=${cfg.openSeconds},
            )`
          : inner;
        prop(p, "httpx.AsyncClient", id);
        // Third parties get their credentials; internal services get our request id. Never the other way round.
        // A service that checks tokens gets the caller's, so it knows who the user is.
        const forward = !external && forwardsAuth(ctx) && authMode(dep.target) !== "none";
        const extra = external
          ? authHeaders(dep)
          : `event_hooks={"request": [_propagate_request_id${forward ? ", _forward_authorization" : ""}]}`;
        start.push(`        self._${p} = httpx.AsyncClient(
            base_url=settings.${p}_base_url,
            timeout=httpx.Timeout(${(cfg.timeoutMs / 1000).toFixed(1)}, connect=${Math.min(2, cfg.timeoutMs / 1000).toFixed(1)}),
            transport=${transport},${extra ? `\n            ${extra},` : ""}
        )
        register_peer(settings.${p}_base_url, "${id}")`);
        stop.push(`        if self._${p} is not None:
            await self._${p}.aclose()`);
        if (external) break;
        fromGen.add("from gen.logging import current_request_id");
        if (!helpers.some((h) => h.includes("_propagate_request_id"))) {
          helpers.push(`async def _propagate_request_id(request: "httpx.Request") -> None:
    request_id = current_request_id()
    if request_id:
        request.headers["X-Request-ID"] = request_id`);
        }
        if (forward && !helpers.some((h) => h.includes("_forward_authorization"))) {
          fromGen.add("from gen.middleware import current_authorization");
          helpers.push(`async def _forward_authorization(request: "httpx.Request") -> None:
    """Pass the caller's token on to internal services that check tokens. Never to third parties."""
    authorization = current_authorization()
    if authorization and "Authorization" not in request.headers:
        request.headers["Authorization"] = authorization`);
        }
        break;
      }
    }
  }

  const hasChecks = checks.length > 0;
  // A block with no connections yet uses neither: unused imports would fail the linter.
  const used = [...start, ...helpers].join("\n");
  for (const [name, line] of [
    ["connect_with_retry", "from gen.retry import connect_with_retry"],
    ["settings.", "from gen.settings import settings"],
  ] as const) {
    if (!used.includes(name)) fromGen.delete(line);
  }
  return `${doc(`Connections to every dependency drawn on the diagram for ${ctx.node.id}.

Use the module-level \`resources\` object. Each attribute raises a clear error if
used before start() has connected it.`)}
${pyImports([...imports, ...fromGen])}

log = get_logger(__name__)


class Resources:
    def __init__(self) -> None:
${init.length ? init.join("\n") : "        pass"}

${props.join("\n")}
    async def start(self) -> None:
        with quiet():
            await self._start()
        log.info("resources started", dependencies=${JSON.stringify(ctx.deps.map((d) => d.target.id))})

    async def _start(self) -> None:
${start.length ? start.join("\n") : "        return None"}

    async def stop(self) -> None:
${stop.length ? [...stop].reverse().join("\n") : "        return None"}

    async def check(self) -> dict[str, str]:
        """Readiness of each dependency this process cannot work without.

        HTTP dependencies are deliberately excluded: if a downstream service is down,
        this one should stay up and degrade, not be pulled from the load balancer too.
        """
        checks: dict[str, str] = {}
${hasChecks ? `        with quiet():\n${checks.map((c) => c.replace(/^/gm, "    ")).join("\n")}\n` : ""}        return checks


async def _check(probe: Any) -> str:
    try:
        await probe
    except Exception as exc:
        return f"error: {type(exc).__name__}"
    return "ok"

${helpers.join("\n\n\n")}${helpers.length ? "\n\n\n" : ""}resources = Resources()
`;
}

export function cqlPy(): string {
  return `${doc(`Cassandra through the DataStax driver, awaited from asyncio.

The driver does its I/O on its own thread. execute() hands the query over and awaits the
result without blocking the event loop, fetching every page. Each query is a client span
named after its first word (SELECT, INSERT...), so it shows on the diagram's connection.`)}
import asyncio
from collections.abc import Mapping, Sequence
from typing import Any

from cassandra import ConsistencyLevel
from cassandra.cluster import EXEC_PROFILE_DEFAULT, Cluster, ExecutionProfile, ResponseFuture, Session
from cassandra.io.asyncioreactor import AsyncioConnection
from cassandra.policies import DCAwareRoundRobinPolicy, LoadBalancingPolicy, TokenAwarePolicy
from cassandra.query import PreparedStatement, Statement, dict_factory

from gen.telemetry import client_span

Query = str | Statement | PreparedStatement
Params = Sequence[Any] | Mapping[str, Any] | None


class CqlSession:
    """One service's keyspace. Rows come back as dicts."""

    def __init__(self, cluster: Cluster, session: Session, peer: str, keyspace: str) -> None:
        self._cluster = cluster
        self._session = session
        self._peer = peer
        self.keyspace = keyspace

    @property
    def driver(self) -> Session:
        """The driver's own session, for what this wrapper does not cover (batches, paging state)."""
        return self._session

    async def execute(
        self, query: Query, params: Params = None, *, consistency: str | None = None
    ) -> list[dict[str, Any]]:
        """Run one query and return all its rows.

        consistency (ONE, QUORUM...) overrides the level set on the diagram's connection.
        """
        operation = _operation(query)
        attributes = {"db.system.name": "cassandra", "db.namespace": self.keyspace, "db.operation.name": operation}
        with client_span(operation, self._peer, attributes):
            profile = consistency if consistency is not None else EXEC_PROFILE_DEFAULT
            return await _rows(self._session.execute_async(query, params, execution_profile=profile))

    async def prepare(self, query: str) -> PreparedStatement:
        """Parse a query once on the server; executing the result skips parsing every time."""
        return await asyncio.to_thread(self._session.prepare, query)

    def is_up(self) -> bool:
        return any(host.is_up for host in self._cluster.metadata.all_hosts())

    async def close(self) -> None:
        await asyncio.to_thread(self._cluster.shutdown)


async def connect_cql(hosts: list[str], *, peer: str, keyspace: str, consistency: str, timeout_s: float) -> CqlSession:
    """Connect, create the keyspace if needed (replication 1: one node), and use it."""
    # One profile per consistency level, so a query can ask for another level by name. They share
    # one routing policy: send each query to a node that owns its partition, in the local datacenter.
    routing = TokenAwarePolicy(DCAwareRoundRobinPolicy())
    profiles: dict[object, ExecutionProfile] = {
        level: _profile(level, timeout_s, routing) for level in ("ONE", "LOCAL_ONE", "QUORUM", "LOCAL_QUORUM", "ALL")
    }
    profiles[EXEC_PROFILE_DEFAULT] = _profile(consistency, timeout_s, routing)
    cluster = Cluster(
        hosts,
        connection_class=AsyncioConnection,
        execution_profiles=profiles,
        protocol_version=5,
        connect_timeout=5,
    )
    try:
        session = await asyncio.to_thread(cluster.connect)
        await asyncio.to_thread(
            session.execute,
            f"CREATE KEYSPACE IF NOT EXISTS {keyspace} "
            "WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}",
        )
        session.set_keyspace(keyspace)
    except BaseException:
        await asyncio.to_thread(cluster.shutdown)
        raise
    return CqlSession(cluster, session, peer, keyspace)


def _profile(consistency: str, timeout_s: float, routing: LoadBalancingPolicy) -> ExecutionProfile:
    return ExecutionProfile(
        load_balancing_policy=routing,
        consistency_level=getattr(ConsistencyLevel, consistency),
        request_timeout=timeout_s,
        row_factory=dict_factory,
    )


def _operation(query: Query) -> str:
    text = query if isinstance(query, str) else getattr(query, "query_string", "")
    return text.split(None, 1)[0].upper() if text.strip() else "CQL"


async def _rows(future: ResponseFuture) -> list[dict[str, Any]]:
    loop = asyncio.get_running_loop()
    done: asyncio.Future[list[dict[str, Any]]] = loop.create_future()
    rows: list[dict[str, Any]] = []

    def settle(error: BaseException | None) -> None:
        if done.done():
            return
        if error is None:
            done.set_result(rows)
        else:
            done.set_exception(error)

    def on_page(page: list[dict[str, Any]] | None) -> None:
        # Called on the driver's thread, once per page. Statements without rows (INSERT, CREATE) pass None.
        try:
            rows.extend(page or ())
            if future.has_more_pages:
                future.start_fetching_next_page()
                return
        except Exception as exc:
            loop.call_soon_threadsafe(settle, exc)
            return
        loop.call_soon_threadsafe(settle, None)

    def on_error(error: BaseException) -> None:
        loop.call_soon_threadsafe(settle, error)

    future.add_callbacks(on_page, on_error)
    return await done
`;
}

export function amqpPy(): string {
  return `${doc("RabbitMQ topology and publishing helpers.")}
import json
import uuid
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any

import aio_pika
from aio_pika.abc import AbstractChannel, AbstractQueue

from gen.logging import current_request_id, get_logger
from gen.telemetry import inject, producer_span

log = get_logger(__name__)


async def declare_queue(channel: AbstractChannel, name: str) -> AbstractQueue:
    """Declare a durable quorum queue and its dead-letter queue <name>.dlq.

    Quorum queues replicate across brokers and survive restarts. Messages rejected
    after their final retry move to the DLQ instead of being lost or retried forever.
    """
    await channel.declare_queue(f"{name}.dlq", durable=True, arguments={"x-queue-type": "quorum"})
    return await channel.declare_queue(
        name,
        durable=True,
        arguments={
            "x-queue-type": "quorum",
            "x-dead-letter-exchange": "",
            "x-dead-letter-routing-key": f"{name}.dlq",
        },
    )


async def publish_json(
    channel: AbstractChannel,
    queue: str,
    payload: Mapping[str, Any],
    *,
    peer: str,
    message_id: str | None = None,
    headers: Mapping[str, Any] | None = None,
) -> str:
    message_id = message_id or uuid.uuid4().hex
    all_headers: dict[str, Any] = dict(headers or {})
    request_id = current_request_id()
    if request_id:
        all_headers.setdefault("x-request-id", request_id)
    with producer_span("rabbitmq", queue, peer) as span:
        span.set_attribute("messaging.message.id", message_id)
        inject(all_headers)
        await channel.default_exchange.publish(
            aio_pika.Message(
                body=json.dumps(payload, default=str).encode(),
                content_type="application/json",
                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
                message_id=message_id,
                timestamp=datetime.now(UTC),
                headers=all_headers,
            ),
            routing_key=queue,
            mandatory=True,
        )
    log.info("message published", queue=queue, message_id=message_id)
    return message_id
`;
}

export function kafkaPy(): string {
  return `${doc("Kafka producer helpers.")}
import json
from collections.abc import Mapping
from typing import Any

from aiokafka import AIOKafkaProducer

from gen.logging import current_request_id, get_logger
from gen.settings import settings
from gen.telemetry import inject, producer_span

log = get_logger(__name__)


async def start_producer(bootstrap_servers: str) -> AIOKafkaProducer:
    """Idempotent producer with acks=all: no duplicates from producer retries, no loss on leader failover."""
    producer = AIOKafkaProducer(
        bootstrap_servers=bootstrap_servers,
        client_id=settings.service_name,
        acks="all",
        enable_idempotence=True,
        linger_ms=5,
    )
    try:
        await producer.start()
    except Exception:
        await producer.stop()
        raise
    return producer


async def send_json(
    producer: AIOKafkaProducer,
    topic: str,
    value: Mapping[str, Any],
    *,
    peer: str,
    key: str | None = None,
    message_id: str | None = None,
) -> None:
    carrier: dict[str, str] = {}
    if message_id:
        carrier["message-id"] = message_id
    request_id = current_request_id()
    if request_id:
        carrier["x-request-id"] = request_id
    with producer_span("kafka", topic, peer) as span:
        inject(carrier)
        metadata = await producer.send_and_wait(
            topic,
            json.dumps(value, default=str).encode(),
            key=key.encode() if key is not None else None,
            headers=[(k, v.encode()) for k, v in carrier.items()],
        )
        span.set_attribute("messaging.destination.partition.id", str(metadata.partition))
    log.info("record sent", topic=topic, partition=metadata.partition, offset=metadata.offset, key=key)
`;
}

export function messagingPy(ctx: PythonContext): string {
  const parts: string[] = [];
  let sessionImport = false;
  const genImports = new Set<string>();
  if (ctx.publishes.some((c) => !c.outbox)) genImports.add("from gen.resources import resources");
  for (const c of ctx.publishes) {
    const dep = ctx.deps.find((d) => d.target.id === c.broker && d.protocol === c.kind)!;
    if (c.outbox) {
      genImports.add("from gen.outbox import stage");
      sessionImport = true;
      const what = c.kind === "amqp" ? `queue "${c.name}"` : `topic "${c.name}"`;
      parts.push(`async def ${c.fn}(
    ${c.kind === "amqp" ? "payload" : "value"}: Mapping[str, Any],
    *,
    session: AsyncSession,
    ${c.kind === "kafka" ? "key: str | None = None,\n    " : ""}message_id: str | None = None,
) -> str:
    """Stage one ${c.kind === "amqp" ? "message" : "record"} for ${what} on ${c.broker}, in session's transaction (outbox delivery).

    Nothing is sent until you commit: then the outbox relay sends it, even if ${c.broker}
    is down right now. If you roll back, it is never sent. It may be delivered twice;
    consumers dedupe on message_id, so pass a stable one (for example "order-created:42").
    Consumed by: ${c.peers.join(", ") || "nobody yet (Covise lint: no-consumer)"}.
    """
    return await stage(session, "${c.key}", ${c.kind === "amqp" ? "payload" : "value"}, message_id=message_id${c.kind === "kafka" ? ", key=key" : ""})`);
      continue;
    }
    if (c.kind === "nats") {
      genImports.add("from gen.nats import publish_json");
      parts.push(`async def ${c.fn}(payload: Mapping[str, Any], *, message_id: str | None = None) -> str:
    """Publish one message to subject "${c.name}" on ${c.broker}, once JetStream has stored it.

    Consumed by: ${c.peers.join(", ") || "nobody yet (Covise lint: no-consumer)"}. Each of them gets it once.
    Pass a stable message_id (for example "order-created:42"): a repeat within 2 minutes is dropped.
    """
    return await publish_json(
        resources.${dep.ident}_js, "${c.name}", payload, peer="${c.broker}", message_id=message_id
    )`);
      continue;
    }
    if (c.kind === "amqp") {
      genImports.add("from gen.amqp import publish_json");
      parts.push(`async def ${c.fn}(payload: Mapping[str, Any], *, message_id: str | None = None) -> str:
    """Publish one message to queue "${c.name}" on ${c.broker}.

    Consumed by: ${c.peers.join(", ") || "nobody yet (Covise lint: no-consumer)"}.
    Pass a stable message_id (for example "order-created:42") so consumers can drop duplicates.
    """
    return await publish_json(
        resources.${dep.ident}_channel, "${c.name}", payload, peer="${c.broker}", message_id=message_id
    )`);
    } else {
      genImports.add("from gen.kafka import send_json");
      parts.push(`async def ${c.fn}(value: Mapping[str, Any], *, key: str | None = None) -> None:
    """Append one record to topic "${c.name}" on ${c.broker} (${c.partitions} partitions).

    Records with the same key go to the same partition, so they are consumed in order.
    Consumer groups: ${c.peers.join(", ") || "none yet (Covise lint: no-consumer)"}.
    """
    await send_json(resources.${dep.ident}_producer, "${c.name}", value, peer="${c.broker}", key=key)`);
    }
  }
  return `${doc(`Publishing for ${ctx.node.id}: one typed function per queue or topic on the diagram.`)}
${pyImports([
  "from collections.abc import Mapping",
  "from typing import Any",
  ...(sessionImport ? ["from sqlalchemy.ext.asyncio import AsyncSession"] : []),
  ...genImports,
])}


${parts.join("\n\n\n")}
`;
}

export function dockerfile(ctx: PythonContext): string {
  const py = String(ctx.node.config.pythonVersion ?? "3.12");
  const service = servesHttp(ctx);
  const processes = Number(ctx.node.config.processes ?? 1);
  const cmd = service
    ? `["uvicorn", "gen.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "${processes}", "--proxy-headers", "--forwarded-allow-ips", "*", "--no-access-log", "--timeout-graceful-shutdown", "20"]`
    : `["python", "-m", "gen.main"]`;
  return `# syntax=docker/dockerfile:1.7
# ${GENERATED_HEADER}

FROM python:${py}-slim AS build
COPY --from=${UV_IMAGE} /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
RUN uv venv /opt/venv
COPY gen/requirements.txt /tmp/gen-requirements.txt
COPY requirements.txt /tmp/requirements.txt
RUN --mount=type=cache,target=/root/.cache/uv \\
    uv pip install --python /opt/venv/bin/python -r /tmp/gen-requirements.txt -r /tmp/requirements.txt

FROM python:${py}-slim
ENV PATH=/opt/venv/bin:$PATH PYTHONPATH=/srv PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
RUN useradd --system --uid 10001 --no-create-home app
WORKDIR /srv
COPY --from=build /opt/venv /opt/venv
COPY --chown=app:app . .
USER app
${service ? "EXPOSE 8000\n" : ""}CMD ${cmd}
`;
}

export const DOCKERIGNORE = `__pycache__/
*.pyc
.venv/
.env
.pytest_cache/
.mypy_cache/
tests/
`;

export function userRequirements(): string {
  return `# Your own Python dependencies for this service, one per line.
# Covise manages the ones it needs in gen/requirements.txt.
`;
}

export function alembicFiles(ctx: PythonContext): GeneratedFile[] {
  const dep = ctx.sql!;
  const schema = pyIdent(ctx.node.id);
  const covise = [
    ...(ctx.publishes.some((c) => c.outbox) ? [{ module: "gen/outbox.py", ddl: outboxDdl(schema) }] : []),
    ...(usesIdempotency(ctx) ? [{ module: "gen/idempotency.py", ddl: idempotencyDdl(schema) }] : []),
    ...(ctx.kind === "saga" ? [{ module: "gen/saga.py", ddl: sagaDdl(schema) }] : []),
    ...(ctx.kind === "projection" ? [{ module: "gen/projection.py", ddl: projectionDdl(schema) }] : []),
  ];
  const out: GeneratedFile[] = [
    file(
      ctx,
      "alembic.ini",
      `# Alembic configuration for ${ctx.node.id}. Create a migration with:
#   alembic revision --autogenerate -m "describe the change"
[alembic]
script_location = %(here)s/migrations
prepend_sys_path = .
`,
      "scaffold",
    ),
    file(
      ctx,
      "migrations/env.py",
      `${doc(`Alembic environment for ${ctx.node.id}.

Migrations run once, from a dedicated one-shot container, before any replica starts.
Running them from every replica at boot would race when replicas start together.`)}
import asyncio

from alembic import context
from sqlalchemy import text
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import create_async_engine

import app.models  # noqa: F401  (registers your models on the metadata)
from gen.db import SCHEMA, Base
from gen.logging import configure_logging
from gen.settings import settings

configure_logging()
target_metadata = Base.metadata
VERSION_TABLE = "alembic_version"
COVISE_TABLES = {
    "${IDEMPOTENCY_TABLE}",
    "${OUTBOX_TABLE}",
    "${SAGA_TABLE}",
    "${SAGA_EVENT_TABLE}",
    "${OFFSET_TABLE}",
    "${STATE_TABLE}",
}


def _include(name: str | None, type_: str, _: object) -> bool:
    """Autogenerate looks only at this service's schema, and leaves Covise's outbox table alone."""
    if type_ == "schema":
        return name == SCHEMA
    return not (type_ == "table" and name in COVISE_TABLES)


def run_offline() -> None:
    context.configure(
        url=settings.${dep.ident}_url,
        target_metadata=target_metadata,
        literal_binds=True,
        version_table=VERSION_TABLE,
        version_table_schema=SCHEMA,
        include_schemas=True,
    )
    with context.begin_transaction():
        context.run_migrations()


def _run(connection: Connection) -> None:
    # Quoted the way this database quotes names: "api" in PostgreSQL, \`api\` in MySQL.
    schema = connection.dialect.identifier_preparer.quote_schema(SCHEMA)
    connection.execute(text(f"CREATE SCHEMA IF NOT EXISTS {schema}"))${
      covise.length
        ? `
    # Covise's own tables (${covise.map((t) => t.module).join(", ")}), created here so they never need a
    # migration of yours.
${covise
  .flatMap((t) => t.ddl.split(";\n"))
  .map((stmt) => `    connection.execute(text("""${stmt}"""))`)
  .join("\n")}`
        : ""
    }
    connection.commit()
    context.configure(
        connection=connection,
        target_metadata=target_metadata,
        version_table=VERSION_TABLE,
        version_table_schema=SCHEMA,
        include_schemas=True,
        include_name=_include,
        compare_type=True,
    )
    with context.begin_transaction():
        context.run_migrations()


async def run_online() -> None:
    engine = create_async_engine(settings.${dep.ident}_url)
    try:
        async with engine.connect() as connection:
            await connection.run_sync(_run)
    finally:
        await engine.dispose()


if context.is_offline_mode():
    run_offline()
else:
    asyncio.run(run_online())
`,
    ),
    file(
      ctx,
      "migrations/script.py.mako",
      `"""\${message}

Revision ID: \${up_revision}
Revises: \${down_revision | comma,n}
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
\${imports if imports else ""}

revision: str = \${repr(up_revision)}
down_revision: str | None = \${repr(down_revision)}
branch_labels: str | Sequence[str] | None = \${repr(branch_labels)}
depends_on: str | Sequence[str] | None = \${repr(depends_on)}


def upgrade() -> None:
    \${upgrades if upgrades else "pass"}


def downgrade() -> None:
    \${downgrades if downgrades else "pass"}
`,
      "scaffold",
    ),
  ];
  if (ctx.kind === "service") {
    out.push(
      file(
        ctx,
        "migrations/versions/0001_create_items.py",
        `"""Create the items table.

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
    op.create_table(
        "items",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_items"),
        schema="${schema}",
    )


def downgrade() -> None:
    op.drop_table("items", schema="${schema}")
`,
        "scaffold",
      ),
    );
  } else if (ctx.kind !== "projection") {
    out.push(file(ctx, "migrations/versions/.keep", "", "scaffold"));
  }
  return out;
}

function authHeaders(dep: Dependency): string {
  const scheme = dep.target.config.authScheme;
  if (scheme === "bearer") return `headers={"Authorization": f"Bearer {settings.${dep.ident}_api_key}"}`;
  if (scheme === "header") return `headers={${JSON.stringify(String(dep.target.config.authHeader))}: settings.${dep.ident}_api_key}`;
  return "";
}
