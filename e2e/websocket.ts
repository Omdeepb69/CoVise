/**
 * WebSocket end to end: a chat service with two replicas behind the gateway, built through the
 * MCP tools. Two clients held by different replicas share a room: a message sent to one reaches
 * the other through Redis pub/sub. The live view shows connects and messages on the gateway's
 * connection, publishes on the Redis one, and the open sockets; an idle system shows no traffic.
 * Run with: npm run e2e:websocket
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PORT = 18191;
const root = mkdtempSync(join(tmpdir(), "covise-websocket-"));
const client = new Client({ name: "covise-e2e-websocket", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("packages/mcp/dist/covise-mcp.mjs"), "--root", root], stderr: "ignore" }));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 1_800_000 })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content[0]?.text ?? "";
  if (r.isError) throw new Error(`${name}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sh = (args: string[]) => spawnSync("docker", ["compose", ...args], { cwd: root, encoding: "utf8" });
const fails: string[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  log(ok ? "ok  " : "FAIL", name, ok ? "" : detail);
  if (!ok) fails.push(name);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Metrics = { nodes?: { id: string; gauges?: Record<string, string>[] }[]; connections?: { from: string; to: string; count?: number }[] };
const metrics = async () => (await call("get_live_metrics", { block: "realtime" })) as Metrics;
const traffic = (m: Metrics, from: string, to: string) => m.connections?.find((c) => c.from === from && c.to === to)?.count ?? 0;
const openSockets = (m: Metrics) => {
  const g = m.nodes?.find((n) => n.id === "realtime")?.gauges?.find((x) => "Open sockets" in x);
  return g ? Number(g["Open sockets"]) : undefined;
};

/** A socket in a room, with every message it receives. */
async function enter(room: string) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws/${room}`);
  const received: { host?: string; room?: string; text?: string }[] = [];
  let closed: number | undefined;
  ws.addEventListener("message", (e) => received.push(JSON.parse(String(e.data))));
  ws.addEventListener("close", (e) => (closed = e.code));
  await new Promise<void>((ok, fail) => {
    ws.addEventListener("open", () => ok(), { once: true });
    ws.addEventListener("error", () => fail(new Error("socket error")), { once: true });
  });
  for (let i = 0; i < 50 && !received[0]; i++) await wait(100);
  return { ws, received, host: received[0]?.host, closed: () => closed };
}

try {
  await call("add_block", { type: "nginx", id: "gateway", config: { hostPort: PORT } });
  await call("add_block", { type: "websocket-service", id: "realtime" });
  await call("add_block", { type: "redis", id: "cache" });
  await call("connect", { from: "gateway", to: "realtime" });
  const lonely = (await call("lint")) as { code: string }[];
  check("without Redis, the review warns that replicas cannot reach each other's sockets", lonely.some((d) => d.code === "websocket-no-fanout"), JSON.stringify(lonely));
  await call("connect", { from: "realtime", to: "cache" });
  const lint = (await call("lint")) as { code: string; severity: string }[];
  check("with Redis the design has no errors or fan-out warning", !lint.some((d) => d.severity === "error" || d.code === "websocket-no-fanout"), JSON.stringify(lint));
  await call("generate");
  const conf = readFileSync(join(root, "infra/gateway/nginx.conf"), "utf8");
  check("the gateway passes the upgrade on /ws/", conf.includes("location /ws/") && conf.includes("proxy_set_header Connection $connection_upgrade;"), conf.slice(0, 400));

  // The person's code: greet each socket with the replica that holds it, then chat.
  writeFileSync(
    join(root, "services/realtime/app/routes.py"),
    `import socket

from fastapi import APIRouter, WebSocket

from gen.realtime import hub

router = APIRouter()


@router.websocket("/ws/{room}")
async def chat(websocket: WebSocket, room: str) -> None:
    async with hub.connect(websocket, room):
        await websocket.send_json({"host": socket.gethostname()})
        async for text in hub.messages(websocket):
            await hub.publish(room, {"room": room, "text": text})
`,
  );

  let run = (await call("run")) as { phase: string; message?: string };
  for (let i = 0; i < 120 && run.phase === "starting"; i++) {
    await wait(5000);
    run = (await call("status")) as { phase: string; message?: string };
  }
  check("the system runs", run.phase === "running", JSON.stringify(run).slice(0, 1500));

  // Idle: health checks and the Redis subscription must not look like traffic.
  await wait(12_000);
  const idle = await metrics();
  check(
    "an idle system shows no traffic (the subscription waiting on Redis is not traffic)",
    traffic(idle, "gateway", "realtime") === 0 && traffic(idle, "realtime", "cache") === 0,
    JSON.stringify(idle.connections),
  );

  const a = await enter("lobby");
  let b = await enter("lobby");
  for (let i = 0; i < 10 && b.host === a.host; i++) {
    b.ws.close();
    b = await enter("lobby");
  }
  check("two clients are held by different replicas", !!a.host && !!b.host && a.host !== b.host, `${a.host} ${b.host}`);

  a.ws.send("hello from a");
  for (let i = 0; i < 50 && !b.received.some((m) => m.text === "hello from a"); i++) await wait(100);
  check("a message sent on one replica reaches the socket on the other (Redis pub/sub)", b.received.some((m) => m.text === "hello from a"), JSON.stringify(b.received));
  check("and the sender's own socket", a.received.some((m) => m.text === "hello from a"), JSON.stringify(a.received));

  let live = await metrics();
  for (let i = 0; i < 15 && !(openSockets(live) === 2 && traffic(live, "gateway", "realtime") > 0 && traffic(live, "realtime", "cache") > 0); i++) {
    await wait(1500);
    live = await metrics();
  }
  check("the live view counts 2 open sockets across the replicas", openSockets(live) === 2, JSON.stringify(live.nodes?.find((n) => n.id === "realtime")));
  check("connects and messages show on gateway → realtime", traffic(live, "gateway", "realtime") > 0, JSON.stringify(live.connections));
  check("publishes show on realtime → cache", traffic(live, "realtime", "cache") > 0, JSON.stringify(live.connections));

  // Hold the sockets a while, so a span covering a whole socket would stand out.
  await wait(4000);
  a.ws.close();
  b.ws.close();
  for (let i = 0; i < 15 && openSockets(live) !== 0; i++) {
    await wait(1500);
    live = await metrics();
  }
  check("closing both brings the count back to 0", openSockets(live) === 0, String(openSockets(live)));
  // FastAPI's own span for a socket would last as long as the socket (5s+ here) and swamp latency.
  type Node = { id: string; inbound?: { count: number; p99_ms: number } };
  const inbound = ((await metrics()) as { nodes?: Node[] }).nodes?.find((n) => n.id === "realtime")?.inbound;
  check("no span covers a whole socket: realtime's inbound p99 stays under 1s", !!inbound && inbound.p99_ms < 1000, JSON.stringify(inbound));

  // Shutdown: an open socket is closed promptly, and stop does not wait out the grace period.
  const c = await enter("lobby");
  // nginx stops first (it depends on the service); a graceful stop would wait for the socket forever.
  const started = Date.now();
  sh(["stop", "gateway"]);
  const took = (Date.now() - started) / 1000;
  await call("stop");
  for (let i = 0; i < 20 && c.closed() === undefined; i++) await wait(100);
  // The gateway stops first and drops the socket (1006); either way the client is told to reconnect.
  check("stop closes open sockets", c.closed() !== undefined, String(c.closed()));
  check("the gateway stops within its 5s shutdown timeout with a socket open (not Docker's 10s kill)", took < 8, `${took.toFixed(1)}s`);
  log(`gateway stopped in ${took.toFixed(1)}s, socket closed with ${c.closed()}`);
} catch (e) {
  fails.push(String(e));
  log("ERROR", String(e));
  log(sh(["ps", "-a"]).stdout);
  log(sh(["logs", "--tail", "40", "realtime", "gateway"]).stdout);
} finally {
  try {
    await call("stop");
  } catch (e) {
    log("stop failed", String(e));
  }
  await client.close();
  spawnSync("docker", ["compose", "down", "-v", "--remove-orphans"], { cwd: root, stdio: "ignore" });
  rmSync(root, { recursive: true, force: true });
  log(fails.length ? `FAILED: ${fails.join("; ")}` : "ALL OK");
  process.exitCode = fails.length ? 1 : 0;
}
