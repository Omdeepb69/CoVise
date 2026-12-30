import { usesIdempotency } from "./idempotency.js";
import { isExternal } from "../connections.js";
import { bucketAttr, doc, file, type PythonContext } from "./shared.js";
import type { GeneratedFile } from "../types.js";
import { pascal, pyIdent } from "../naming.js";
import { pyImports } from "./imports.js";
import { isRealtime, realtimePy, realtimeRoutesPy } from "./realtime.js";
import { forwardsAuth, usesAuth } from "./auth.js";

export function serviceFiles(ctx: PythonContext): GeneratedFile[] {
  return [
    file(ctx, "gen/main.py", mainPy(ctx)),
    file(ctx, "gen/health.py", healthPy(ctx)),
    file(ctx, "gen/middleware.py", middlewarePy(ctx)),
    file(ctx, "gen/deps.py", depsPy(ctx)),
    file(ctx, "app/__init__.py", "", "scaffold"),
    ...(isRealtime(ctx) ? [file(ctx, "gen/realtime.py", realtimePy(ctx))] : []),
    file(ctx, "app/routes.py", isRealtime(ctx) ? realtimeRoutesPy(ctx) : routesPy(ctx), "scaffold"),
    ...(ctx.sql ? [file(ctx, "app/models.py", modelsPy(), "scaffold")] : []),
  ];
}

function mainPy(ctx: PythonContext): string {
  const outbox = ctx.publishes.some((c) => c.outbox);
  const idempotency = usesIdempotency(ctx);
  const realtime = isRealtime(ctx);
  return `${doc(`Application entrypoint for ${ctx.node.id}.

Startup order: configure logging, connect every dependency (with retries), then
accept traffic. Shutdown reverses it, so in-flight requests finish before
connections close.`)}
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.routes import router as app_router
from gen.health import router as health_router
${idempotency ? "from gen.idempotency import IdempotencyMiddleware, sweeper\n" : ""}from gen.logging import configure_logging, get_logger
from gen.middleware import RequestContextMiddleware
${outbox ? "from gen.outbox import relay\n" : ""}${realtime ? "from gen.realtime import hub\n" : ""}from gen.resources import resources
from gen.telemetry import configure_telemetry, instrument_app, shutdown_telemetry

configure_logging()
configure_telemetry()
log = get_logger(__name__)


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    await resources.start()${realtime ? "\n    await hub.start()" : ""}${outbox ? "\n    relay.start()" : ""}${idempotency ? "\n    sweeper.start()" : ""}
    log.info("service ready")
    try:
        yield
    finally:
        log.info("service stopping")${outbox ? "\n        await relay.stop()" : ""}${idempotency ? "\n        await sweeper.stop()" : ""}
${realtime ? "        await hub.stop()\n" : ""}        await resources.stop()
        shutdown_telemetry()


app = FastAPI(${
    ctx.node.config.apiDocs === false
      ? `\n    title="${ctx.node.id}",\n    lifespan=lifespan,\n    # API docs are off: strangers cannot list the routes.\n    docs_url=None,\n    redoc_url=None,\n    openapi_url=None,\n`
      : `title="${ctx.node.id}", lifespan=lifespan`
  })${
    idempotency ? "\n# Inside the request context, so replays still get their own request id and log line.\napp.add_middleware(IdempotencyMiddleware)" : ""
  }
app.add_middleware(RequestContextMiddleware)
app.include_router(health_router)
app.include_router(app_router)
instrument_app(app)
`;
}

export function healthPy(ctx: PythonContext): string {
  return `${doc(`Health endpoints for ${ctx.node.id}.

/healthz (liveness): the process is running. A failure here makes Docker restart it.
/readyz (readiness): every hard dependency answers. A failure here takes the
replica out of rotation without restarting it.`)}
from fastapi import APIRouter, Response, status

from gen.resources import resources

router = APIRouter(include_in_schema=False)


@router.get("/healthz")
async def healthz() -> dict[str, str]:
    return {"status": "ok"}


@router.get("/readyz")
async def readyz(response: Response) -> dict[str, object]:
    checks = await resources.check()
    ready = all(value == "ok" for value in checks.values())
    if not ready:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return {"status": "ok" if ready else "degraded", "checks": checks}
`;
}

export function middlewarePy(ctx: PythonContext): string {
  const forward = forwardsAuth(ctx);
  return `${doc(`Request context: a request id on every log line and an access log with latency.

The gateway sets X-Request-ID; it is forwarded to every downstream HTTP call,
queue message and Kafka record, so one id follows a request through the system.${
    forward ? "\nThe caller's Authorization header is kept too, for services this one calls that check tokens." : ""
  }`)}
import time
import uuid
${forward ? "from contextvars import ContextVar\n" : ""}from typing import Any

import structlog
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from gen.logging import get_logger

log = get_logger("access")
QUIET_PATHS = {"/healthz", "/readyz"}${
    forward
      ? `
# Not a log field: a token in the logs is a token anyone with log access can use.
_authorization: ContextVar[str | None] = ContextVar("authorization", default=None)


def current_authorization() -> str | None:
    """The Authorization header of the request being handled, if it had one."""
    return _authorization.get()
`
      : ""
  }


class RequestContextMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = dict(scope.get("headers") or [])
        request_id = headers.get(b"x-request-id", b"").decode() or uuid.uuid4().hex
        structlog.contextvars.clear_contextvars()
        structlog.contextvars.bind_contextvars(request_id=request_id)${
          forward ? '\n        authorization = _authorization.set(headers.get(b"authorization", b"").decode("latin-1") or None)' : ""
        }
        started = time.perf_counter()
        status_code = 500

        async def send_with_id(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = message["status"]
                message["headers"] = [*message.get("headers", []), (b"x-request-id", request_id.encode())]
            await send(message)

        try:
            await self.app(scope, receive, send_with_id)
        except Exception:
            log.exception("unhandled error", method=scope["method"], path=scope["path"])
            raise
        finally:
            if scope["path"] not in QUIET_PATHS:
                fields: dict[str, Any] = {
                    "method": scope["method"],
                    "path": scope["path"],
                    "status": status_code,
                    "duration_ms": round((time.perf_counter() - started) * 1000, 2),
                }
                (log.warning if status_code >= 500 else log.info)("request", **fields)
            structlog.contextvars.clear_contextvars()${forward ? "\n            _authorization.reset(authorization)" : ""}
`;
}

export function depsPy(ctx: PythonContext): string {
  const imports = new Set<string>(["from typing import Annotated", "from fastapi import Depends"]);
  const body: string[] = [];
  for (const dep of ctx.deps) {
    switch (dep.protocol) {
      case "sql":
        imports.add("from collections.abc import AsyncIterator");
        imports.add("from sqlalchemy.ext.asyncio import AsyncSession");
        if (usesIdempotency(ctx) && dep.target.id === ctx.sql?.target.id) {
          imports.add("from fastapi import Request");
          imports.add("from gen.idempotency import claim");
          body.push(`async def _${dep.ident}_session(request: Request) -> AsyncIterator[AsyncSession]:
    async with resources.${dep.ident}_sessions() as session:
        # With an Idempotency-Key, the key is written first in this transaction: it commits with your work.
        await claim(session, request)
        yield session


${dep.pascal}Session = Annotated[AsyncSession, Depends(_${dep.ident}_session)]
"""A session on ${dep.target.id}, closed after the request. Call await session.commit() to persist."""`);
          break;
        }
        body.push(`async def _${dep.ident}_session() -> AsyncIterator[AsyncSession]:
    async with resources.${dep.ident}_sessions() as session:
        yield session


${dep.pascal}Session = Annotated[AsyncSession, Depends(_${dep.ident}_session)]
"""A session on ${dep.target.id}, closed after the request. Call await session.commit() to persist."""`);
        break;
      case "redis":
        imports.add("from redis.asyncio import Redis");
        body.push(`${dep.pascal}Redis = Annotated[Redis, Depends(lambda: resources.${dep.ident})]`);
        break;
      case "mongo":
        imports.add("from typing import Any");
        imports.add("from pymongo.asynchronous.database import AsyncDatabase");
        body.push(`${dep.pascal}Db = Annotated[AsyncDatabase[dict[str, Any]], Depends(lambda: resources.${dep.ident})]
"""This service's own database on ${dep.target.id}: db["collection"].insert_one(...), find_one(...), and so on."""`);
        break;
      case "search":
        imports.add("from elasticsearch import AsyncElasticsearch");
        body.push(`${dep.pascal}Elastic = Annotated[AsyncElasticsearch, Depends(lambda: resources.${dep.ident})]
"""Elasticsearch on ${dep.target.id}. Name indices after this service ("${ctx.node.id}-..."): the cluster is shared."""`);
        break;
      case "cql":
        imports.add("from gen.cql import CqlSession");
        body.push(`${dep.pascal}Cql = Annotated[CqlSession, Depends(lambda: resources.${dep.ident})]
"""This service's own keyspace on ${dep.target.id}: await cql.execute("SELECT ... WHERE id = %s", [id])."""`);
        break;
      case "vector":
        imports.add("from qdrant_client import AsyncQdrantClient");
        body.push(`${dep.pascal}Qdrant = Annotated[AsyncQdrantClient, Depends(lambda: resources.${dep.ident})]
"""Qdrant on ${dep.target.id}. Name collections after this service ("${ctx.node.id}-..."): the server is shared."""`);
        break;
      case "http":
        imports.add("import httpx");
        body.push(`${dep.pascal}Client = Annotated[httpx.AsyncClient, Depends(lambda: resources.${dep.ident})]
"""HTTP client for ${dep.target.id} with timeouts, connect retries and request-id propagation."""`);
        break;
      case "s3":
        imports.add("from gen.storage import Bucket");
        for (const edge of dep.edges) {
          if (edge.protocol !== "s3") continue;
          const attr = bucketAttr(dep, edge.config.bucket);
          const name = `${pascal(edge.config.bucket)}Bucket`;
          if (body.some((b) => b.startsWith(name))) continue;
          body.push(`${name} = Annotated[Bucket, Depends(lambda: resources.${attr})]`);
        }
        break;
      default:
        break;
    }
  }
  // Who is calling, from gen/auth.py: re-exported so routes import every dependency from one place.
  const auth = ctx.kind === "service" && usesAuth(ctx);
  const authNames = ["CurrentUser", "OptionalUser", "User", "require_role"];
  if (!body.length && !auth) {
    return `${doc(`FastAPI dependencies for ${ctx.node.id}. Use them as handler parameter types.

There are none yet: connect ${ctx.node.id} to a database, cache, storage or service on the diagram.`)}
`;
  }
  const exported = [...authNames, ...exportedNames(body)].map((n) => `"${n}"`);
  const oneLine = `__all__ = [${exported.join(", ")}]`;
  // ruff's line limit is 120: past it, one name a line, as ruff format would write it.
  const allLine = oneLine.length <= 120 ? oneLine : `__all__ = [\n${exported.map((n) => `    ${n},\n`).join("")}]`;
  const authLines = auth ? `\n${allLine}\n` : "";
  const importLines = body.length
    ? pyImports([...imports, ...(auth ? [`from gen.auth import ${authNames.join(", ")}`] : []), "from gen.resources import resources"])
    : pyImports([`from gen.auth import ${authNames.join(", ")}`]);
  return `${doc(`FastAPI dependencies for ${ctx.node.id}. Use them as handler parameter types.${
    auth ? "\n\nuser: CurrentUser requires a login; see gen/auth.py." : ""
  }`)}
${importLines}
${authLines}${body.length ? `${/^(async def|def|class) /.test(body[0] ?? "") ? "\n\n" : "\n"}${body.join("\n\n\n")}\n` : ""}`;
}

/** The public names a deps.py body defines: DbSession, CacheRedis... */
function exportedNames(body: string[]): string[] {
  return body.flatMap((b) => [...b.matchAll(/^([A-Z]\w*) = Annotated/gm)].map((m) => m[1]!));
}

function modelsPy(): string {
  return `"""Database models. This file is yours: Covise created it once and never overwrites it.

After changing models, create a migration:
    alembic revision --autogenerate -m "describe the change"
"""
from datetime import datetime

from sqlalchemy import DateTime, String, func
from sqlalchemy.orm import Mapped, mapped_column

from gen.db import Base


class Item(Base):
    __tablename__ = "items"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
`;
}

function routesPy(ctx: PythonContext): string {
  const sql = ctx.sql;
  const redis = ctx.deps.find((d) => d.protocol === "redis");
  const s3 = ctx.deps.find((d) => d.protocol === "s3");
  const https = ctx.deps.filter((d) => d.protocol === "http");
  const typing = new Set<string>();
  const fastapi = new Set<string>(["APIRouter"]);
  const extra = new Set<string>();
  const gen = new Set<string>();
  const routes: string[] = [];

  routes.push(`@router.get("/")
async def index() -> dict[str, str]:
    return {"service": "${ctx.node.id}", "status": "ok"}`);

  const emits = ctx.publishes.map((c) =>
    c.kind !== "kafka"
      ? `    await ${c.fn}(event, message_id=f"item.created:{item.id}")`
      : `    await ${c.fn}(event, key=str(item.id))`,
  );
  for (const c of ctx.publishes) gen.add(`from gen.messaging import ${c.fn}`);

  if (sql) {
    extra.add("from datetime import datetime");
    extra.add("from pydantic import BaseModel, ConfigDict, Field");
    extra.add("from sqlalchemy import select");
    fastapi.add("HTTPException").add("status");
    gen.add(`from gen.deps import ${sql.pascal}Session`);
    extra.add("from app.models import Item");
    routes.push(`class ItemIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)


class ItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    created_at: datetime`);
    const staged = ctx.publishes.filter((c) => c.outbox);
    const direct = ctx.publishes.filter((c) => !c.outbox);
    const event = `    event = {"type": "item.created", "item_id": item.id, "name": item.name}`;
    const stagedLines = staged.map((c) =>
      c.kind === "amqp"
        ? `    await ${c.fn}(event, session=session, message_id=f"item.created:{item.id}")`
        : `    await ${c.fn}(event, session=session, key=str(item.id), message_id=f"item.created:{item.id}")`,
    );
    const directLines = emits.filter((_, i) => !ctx.publishes[i]!.outbox);
    routes.push(`@router.post("/items", status_code=status.HTTP_201_CREATED)
async def create_item(body: ItemIn, session: ${sql.pascal}Session) -> ItemOut:
    item = Item(name=body.name)
    session.add(item)${
      staged.length
        ? `
    await session.flush()  # assigns item.id, still inside the transaction
${event}
    # Outbox: the event is written in this same transaction, so it exists if and only if
    # the item does. The relay sends it after commit, even if the broker is down now.
${stagedLines.join("\n")}`
        : ""
    }
    await session.commit()
    await session.refresh(item)${
      direct.length
        ? `
    # Dual write: the row is committed, then the event is published. If the process
    # dies in between, the event is lost. Set the connection's delivery to "outbox" to fix this.
${staged.length ? "" : `${event}\n`}${directLines.join("\n")}`
        : ""
    }
    return ItemOut.model_validate(item)`);
    routes.push(`@router.get("/items")
async def list_items(session: ${sql.pascal}Session, limit: int = 50) -> list[ItemOut]:
    rows = await session.scalars(select(Item).order_by(Item.id.desc()).limit(min(limit, 200)))
    return [ItemOut.model_validate(row) for row in rows]`);
    if (redis) {
      fastapi.add("Response");
      gen.add(`from gen.deps import ${redis.pascal}Redis`);
      gen.add("from gen.resources import resources");
      routes.push(`@router.get("/items/{item_id}")
async def get_item(item_id: int, session: ${sql.pascal}Session, cache: ${redis.pascal}Redis, response: Response) -> ItemOut:
    """Cache-aside: read the cache, fall back to the database, then fill the cache.

    The TTL bounds staleness: after an update, readers may see the old value for up to 60s.
    """
    key = f"{resources.${redis.ident}_key_prefix}item:{item_id}"
    cached = await cache.get(key)
    if cached is not None:
        response.headers["X-Cache"] = "HIT"
        return ItemOut.model_validate_json(cached)
    item = await session.get(Item, item_id)
    if item is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Item not found")
    result = ItemOut.model_validate(item)
    await cache.set(key, result.model_dump_json(), ex=60)
    response.headers["X-Cache"] = "MISS"
    return result`);
    } else {
      routes.push(`@router.get("/items/{item_id}")
async def get_item(item_id: int, session: ${sql.pascal}Session) -> ItemOut:
    item = await session.get(Item, item_id)
    if item is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Item not found")
    return ItemOut.model_validate(item)`);
    }
    const key = redis ? `\n    await cache.delete(f"{resources.${redis.ident}_key_prefix}item:{item_id}")  # or readers see it for up to 60s` : "";
    const gone = `    event = {"type": "item.deleted", "item_id": item_id}`;
    const stagedGone = staged.map((c) =>
      c.kind === "amqp"
        ? `    await ${c.fn}(event, session=session, message_id=f"item.deleted:{item_id}")`
        : `    await ${c.fn}(event, session=session, key=str(item_id), message_id=f"item.deleted:{item_id}")`,
    );
    const directGone = direct.map((c) =>
      c.kind !== "kafka" ? `    await ${c.fn}(event, message_id=f"item.deleted:{item_id}")` : `    await ${c.fn}(event, key=str(item_id))`,
    );
    routes.push(`@router.delete("/items/{item_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_item(item_id: int, session: ${sql.pascal}Session${redis ? `, cache: ${redis.pascal}Redis` : ""}) -> None:
    """Delete an item. A saga uses this to undo creating one. 404 when it is already gone."""
    item = await session.get(Item, item_id)
    if item is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Item not found")
    await session.delete(item)${
      staged.length ? `\n${gone}\n    # Keyed like item.created, so Kafka consumers see the two in order.\n${stagedGone.join("\n")}` : ""
    }
    await session.commit()${key}${direct.length ? `\n${staged.length ? "" : `${gone}\n`}${directGone.join("\n")}` : ""}`);
  } else if (ctx.publishes.length) {
    typing.add("from typing import Any");
    extra.add("import uuid");
    fastapi.add("status");
    routes.push(`@router.post("/events", status_code=status.HTTP_202_ACCEPTED)
async def accept_event(body: dict[str, Any]) -> dict[str, str]:
    """Accept work and return immediately; consumers process it asynchronously."""
    event_id = uuid.uuid4().hex
    event = {"id": event_id, **body}
${ctx.publishes
  .map((c) => (c.kind !== "kafka" ? `    await ${c.fn}(event, message_id=event_id)` : `    await ${c.fn}(event, key=event_id)`))
  .join("\n")}
    return {"id": event_id}`);
  }

  if (s3) {
    const bucket = s3.edges[0]?.protocol === "s3" ? s3.edges[0].config.bucket : "uploads";
    const typeName = `${pascal(bucket)}Bucket`;
    fastapi.add("HTTPException").add("Request").add("Response").add("status").add("Path");
    typing.add("from typing import Annotated");
    gen.add(`from gen.deps import ${typeName}`);
    routes.push(`FileKey = Annotated[str, Path(pattern=r"^[A-Za-z0-9._-]{1,200}$")]


@router.put("/files/{key}", status_code=status.HTTP_201_CREATED)
async def upload_file(key: FileKey, request: Request, bucket: ${typeName}) -> dict[str, object]:
    """Stores the request body in "${bucket}". For large files, hand out presigned URLs instead."""
    data = await request.body()
    await bucket.put(key, data, request.headers.get("content-type", "application/octet-stream"))
    return {"key": key, "size": len(data)}


@router.get("/files/{key}")
async def download_file(key: FileKey, bucket: ${typeName}) -> Response:
    found = await bucket.get(key)
    if found is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="File not found")
    data, content_type = found
    return Response(content=data, media_type=content_type)`);
  }

  for (const dep of https) {
    typing.add("from typing import Any");
    extra.add("import httpx");
    typing.add("import math");
    gen.add("from gen.circuit import CircuitOpen");
    fastapi.add("HTTPException");
    fastapi.add("status");
    gen.add(`from gen.deps import ${dep.pascal}Client`);
    const name = dep.target.id;
    const external = isExternal(dep.target);
    routes.push(`@router.get("/upstream/${name}")
async def call_${pyIdent(name)}(client: ${dep.pascal}Client) -> dict[str, Any]:
    """Calls ${name} synchronously: this request waits, and its latency includes theirs.

    Their failures are translated, not passed through: your clients learn whether to
    retry (503 with Retry-After, 504) or not (502), and never see ${external ? "a provider's" : "an internal"} error body.
    """
    try:
        response = await client.get("/")
        response.raise_for_status()
    except httpx.TimeoutException as exc:
        raise HTTPException(status.HTTP_504_GATEWAY_TIMEOUT, "${name} did not answer in time") from exc
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == status.HTTP_429_TOO_MANY_REQUESTS:
            retry_after = exc.response.headers.get("Retry-After", "1")
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE, "${name} is rate limiting us", headers={"Retry-After": retry_after}
            ) from exc
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"${name} failed with {exc.response.status_code}") from exc
    except CircuitOpen as exc:  # we stopped calling ${name} for a while after repeated failures
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "${name} is failing, not calling it for now",
            headers={"Retry-After": str(math.ceil(exc.retry_after))},
        ) from exc
    except httpx.TransportError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "${name} is unreachable") from exc
    return {"upstream": response.json()}`);
  }

  const importBlock = pyImports([...typing, ...extra, `from fastapi import ${[...fastapi].join(", ")}`, ...gen]);
  return `"""HTTP routes for ${ctx.node.id}. This file is yours: Covise created it once and never overwrites it.

Dependencies come from gen/deps.py and publishers from gen/messaging.py; both
update automatically when you change connections on the diagram.
"""
${importBlock}

router = APIRouter()


${routes.join("\n\n\n")}
`;
}
