import { doc, type PythonContext } from "./shared.js";
import { pyImports } from "./imports.js";

/** A WebSocket service: a FastAPI service that holds sockets (websocket-service blocks). */
export const isRealtime = (ctx: PythonContext) => ctx.node.type === "websocket-service";

/** The Redis connection rooms fan out through, if the block has one. */
export function fanout(ctx: PythonContext) {
  return ctx.deps.find((d) => d.protocol === "redis");
}

export function realtimePy(ctx: PythonContext): string {
  const redis = fanout(ctx);
  const prefix = redis?.edges[0]?.protocol === "redis" ? redis.edges[0].config.keyPrefix : "";
  const imports = [
    "import asyncio",
    "import json",
    "from collections import defaultdict",
    "from collections.abc import AsyncIterator",
    "from contextlib import asynccontextmanager, suppress",
    "from typing import Any",
    "from fastapi import WebSocket, WebSocketDisconnect",
    "from opentelemetry import context, trace",
    "from opentelemetry.trace import Span, SpanKind, Status, StatusCode",
    "from gen.logging import get_logger",
    "from gen.telemetry import observe_connections, tracer",
    ...(redis ? ["from gen.resources import resources", "from gen.telemetry import quiet"] : []),
  ];

  const delivery = redis
    ? `Messages go through Redis pub/sub on ${redis.target.id}:
hub.publish(room, message) reaches every socket in the room on every replica,
because each replica subscribes and delivers to its own.`
    : `There is no Redis connection, so
hub.publish(room, message) reaches only the sockets in this process. With more
than one replica, connect this block to Redis on the diagram.`;

  return `${doc(`Open WebSockets for ${ctx.node.id}, grouped in rooms.

Each socket lives in one process on one replica. ${delivery}

Tracing: every connect and every received message is a short server span, named for
the gateway in front (X-Covise-Caller), so the live view shows them on the connection.
The socket itself is not a span: it would last minutes and hide every other latency.`)}
${pyImports(imports)}

log = get_logger(__name__)
${redis ? `CHANNEL_PREFIX = "${prefix}${ctx.node.id}:room:"\n` : ""}

def _server_span(websocket: WebSocket, name: str) -> Span:
    route = getattr(websocket.scope.get("route"), "path", websocket.url.path)
    return tracer.start_span(
        f"{name} {route}",
        kind=SpanKind.SERVER,
        attributes={
            "covise.caller": websocket.headers.get("x-covise-caller", ""),
            "covise.route": route,
            "network.protocol.name": "websocket",
        },
    )


class Hub:
    def __init__(self) -> None:
        self._rooms: dict[str, set[WebSocket]] = defaultdict(set)
        self._listener: asyncio.Task[None] | None = None

    @property
    def connections(self) -> int:
        """Open sockets in this process."""
        return sum(len(sockets) for sockets in self._rooms.values())

    async def start(self) -> None:
        observe_connections(lambda: self.connections)${redis ? "\n        self._listener = asyncio.create_task(self._listen())" : ""}

    async def stop(self) -> None:
        """Close every socket with 1001 (going away): clients should reconnect, with backoff."""
        if self._listener is not None:
            self._listener.cancel()
            with suppress(asyncio.CancelledError):
                await self._listener
        for sockets in list(self._rooms.values()):
            for websocket in list(sockets):
                with suppress(Exception):
                    await websocket.close(code=1001, reason="server shutting down")
        self._rooms.clear()

    @asynccontextmanager
    async def connect(self, websocket: WebSocket, room: str) -> AsyncIterator[None]:
        """Accept the socket and keep it in room until the block ends."""
        span = _server_span(websocket, "WS connect")
        try:
            await websocket.accept()
        except Exception as exc:
            span.record_exception(exc)
            span.set_status(Status(StatusCode.ERROR, type(exc).__name__))
            raise
        finally:
            span.end()
        self._rooms[room].add(websocket)
        try:
            yield
        finally:
            sockets = self._rooms.get(room)
            if sockets is not None:
                sockets.discard(websocket)
                if not sockets:
                    del self._rooms[room]

    async def messages(self, websocket: WebSocket) -> AsyncIterator[str]:
        """Each text message until the client disconnects. Your handling of one is its span."""
        while True:
            try:
                text = await websocket.receive_text()
            except WebSocketDisconnect:
                return
            span = _server_span(websocket, "WS message")
            token = context.attach(trace.set_span_in_context(span))
            try:
                yield text
            finally:
                with suppress(Exception):
                    context.detach(token)
                span.end()

    async def publish(self, room: str, message: Any) -> None:
        """Send message (JSON) to every socket in room${redis ? ", on every replica" : " in this process"}."""
        data = json.dumps(message)
${
  redis
    ? `        await resources.${redis.ident}.publish(CHANNEL_PREFIX + room, data)`
    : "        await self._deliver(room, data)"
}

    async def _deliver(self, room: str, data: str) -> None:
        for websocket in list(self._rooms.get(room, ())):
            try:
                await websocket.send_text(data)
            except Exception:
                # Gone: its connect() block removes it when the handler ends.
                continue
${
  redis
    ? `
    async def _listen(self) -> None:
        """Deliver what any replica publishes. Reconnects when Redis goes away."""
        while True:
            try:
                with quiet():
                    pubsub = resources.${redis.ident}.pubsub(ignore_subscribe_messages=True)
                    await pubsub.psubscribe(CHANNEL_PREFIX + "*")
                try:
                    while True:
                        with quiet():
                            message = await pubsub.get_message(timeout=None)
                        if message and message["type"] == "pmessage":
                            await self._deliver(message["channel"][len(CHANNEL_PREFIX) :], message["data"])
                finally:
                    with suppress(Exception), quiet():
                        await pubsub.aclose()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("lost the Redis subscription, reconnecting", error=str(exc))
                await asyncio.sleep(1)
`
    : ""
}

hub = Hub()
`;
}

export function realtimeRoutesPy(ctx: PythonContext): string {
  const path = ctx.system.edges.find((e) => e.to === ctx.node.id && e.protocol === "ws")?.config;
  const prefix = path && "path" in path ? path.path.replace(/\/+$/, "") : "/ws";
  return `${doc(`Routes for ${ctx.node.id}. This file is yours: Covise created it once and never overwrites it.

A WebSocket route: hub.connect accepts the socket and puts it in a room, hub.messages
yields what the client sends, and hub.publish sends to everyone in the room.`)}
from fastapi import APIRouter, WebSocket

from gen.realtime import hub

router = APIRouter()


@router.get("/")
async def index() -> dict[str, str]:
    return {"service": "${ctx.node.id}", "status": "ok"}


@router.websocket("${prefix}/{room}")
async def room(websocket: WebSocket, room: str) -> None:
    async with hub.connect(websocket, room):
        async for text in hub.messages(websocket):
            await hub.publish(room, {"room": room, "text": text})
`;
}
