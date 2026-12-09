/**
 * NATS end to end: an API publishes jobs to a subject, two worker replicas share one durable
 * JetStream consumer, built through the MCP tools. Every job is handled once; a worker's span
 * continues the publisher's trace; with the workers stopped, the backlog is visible on the bus
 * and drains when they return; a failing job is retried, then dead-lettered; an idle system
 * (workers polling) shows no traffic. Run with: npm run e2e:nats
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PORT = 18192;
const base = `http://localhost:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "covise-nats-"));
const client = new Client({ name: "covise-e2e-nats", version: "0" });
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

type Queue = { name: string; ready: number; unacked: number; consumers: number; dead: number };
type Metrics = { nodes?: { id: string; queues?: Queue[] }[]; connections?: { from: string; to: string; count?: number }[] };
const metrics = async () => (await call("get_live_metrics", { block: "bus" })) as Metrics;
const traffic = (m: Metrics, from: string) => m.connections?.find((c) => c.from === from && c.to === "bus")?.count ?? 0;
const queue = (m: Metrics) => m.nodes?.find((n) => n.id === "bus")?.queues?.find((q) => q.name === "jobs → worker");

/** JSON log lines of a service, with the replica that wrote them. */
function logs(service: string): { replica: string; line: Record<string, unknown> }[] {
  const out: { replica: string; line: Record<string, unknown> }[] = [];
  for (const raw of sh(["logs", "--no-color", service]).stdout.split("\n")) {
    const m = /^(\S+)\s+\|\s+(\{.*\})\s*$/.exec(raw);
    if (!m) continue;
    try {
      out.push({ replica: m[1]!, line: JSON.parse(m[2]!) });
    } catch {
      // not a JSON line
    }
  }
  return out;
}
const done = () => logs("worker").filter((l) => l.line.event === "job done");
const send = async (job: string, fail = false) => {
  const r = await fetch(`${base}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ job, ...(fail ? { fail: true } : {}) }) });
  if (r.status !== 202) throw new Error(`POST /events: ${r.status} ${await r.text()}`);
};

try {
  await call("add_block", { type: "nginx", id: "gateway", config: { hostPort: PORT } });
  await call("add_block", { type: "fastapi-service", id: "api" });
  await call("add_block", { type: "nats", id: "bus" });
  await call("add_block", { type: "worker", id: "worker", config: { replicas: 2 } });
  await call("connect", { from: "gateway", to: "api" });
  await call("connect", { from: "api", to: "bus", config: { subject: "jobs" } });
  await call("connect", { from: "worker", to: "bus", config: { mode: "consume", subject: "jobs", maxRetries: 1 } });
  const lint = (await call("lint")) as { code: string; severity: string }[];
  check("the design has no errors, and the subject has a consumer", !lint.some((d) => d.severity === "error" || d.code === "no-consumer" || d.code === "idle-worker"), JSON.stringify(lint));
  await call("generate");

  // The person's code: do the job, or fail when asked to.
  writeFileSync(
    join(root, "services/worker/app/handlers.py"),
    `from typing import Any

from gen.context import MessageContext
from gen.logging import get_logger

log = get_logger(__name__)


async def handle_jobs(payload: dict[str, Any], ctx: MessageContext) -> None:
    if payload.get("fail"):
        raise RuntimeError("asked to fail")
    log.info("job done", job=payload["job"], attempt=ctx.attempt)
`,
  );

  let run = (await call("run")) as { phase: string; message?: string };
  for (let i = 0; i < 120 && run.phase === "starting"; i++) {
    await wait(5000);
    run = (await call("status")) as { phase: string; message?: string };
  }
  check("the system runs", run.phase === "running", JSON.stringify(run).slice(0, 1500));

  // Idle: the workers poll the stream every 5s; that is not traffic.
  await wait(12_000);
  const idle = await metrics();
  check("an idle system shows no traffic (polling is not traffic)", traffic(idle, "api") === 0 && traffic(idle, "worker") === 0, JSON.stringify(idle.connections));

  for (let i = 1; i <= 10; i++) await send(`a${i}`);
  for (let i = 0; i < 40 && done().length < 10; i++) await wait(500);
  const first = done();
  const jobs = first.map((l) => String(l.line.job)).sort();
  check("every job is handled exactly once", jobs.join() === Array.from({ length: 10 }, (_, i) => `a${i + 1}`).sort().join(), jobs.join());
  check("both worker replicas share the work", new Set(first.map((l) => l.replica)).size === 2, [...new Set(first.map((l) => l.replica))].join());

  const published = logs("api").find((l) => l.line.event === "message published")?.line;
  const handled = first.find((l) => l.line.message_id === published?.message_id)?.line;
  check("the worker's span continues the publisher's trace", !!published?.trace_id && handled?.trace_id === published.trace_id, `${published?.trace_id} ${handled?.trace_id}`);

  let live = await metrics();
  for (let i = 0; i < 10 && !(traffic(live, "api") > 0 && traffic(live, "worker") > 0); i++) {
    await wait(1500);
    live = await metrics();
  }
  check("publishes and deliveries show on api → bus and worker → bus", traffic(live, "api") > 0 && traffic(live, "worker") > 0, JSON.stringify(live.connections));

  // Backlog: with every worker down, the stream keeps the messages and the bus shows them.
  sh(["stop", "worker"]);
  for (let i = 1; i <= 20; i++) await send(`b${i}`);
  for (let i = 0; i < 20 && !(queue(live)?.ready === 20 && queue(live)?.consumers === 0); i++) {
    await wait(1500);
    live = await metrics();
  }
  check("with the workers stopped, the bus shows 20 waiting and no consumer", queue(live)?.ready === 20 && queue(live)?.consumers === 0, JSON.stringify(queue(live)));
  sh(["start", "worker"]);
  for (let i = 0; i < 40 && !(queue(live)?.ready === 0 && done().length >= 30); i++) {
    await wait(1500);
    live = await metrics();
  }
  check("the backlog drains when they come back", queue(live)?.ready === 0 && done().length === 30, `${JSON.stringify(queue(live))} handled ${done().length}`);
  check("and the bus sees them polling again", (queue(live)?.consumers ?? 0) > 0, JSON.stringify(queue(live)));

  // A failing job: tried, retried once (maxRetries: 1), then dead-lettered.
  await send("bad", true);
  for (let i = 0; i < 30 && queue(live)?.dead !== 1; i++) {
    await wait(1000);
    live = await metrics();
  }
  const worker = logs("worker").map((l) => l.line);
  check("a failing job is retried once", worker.filter((l) => l.event === "handler failed, retrying").length === 1, String(worker.filter((l) => l.event === "handler failed, retrying").length));
  check("then dead-lettered, and the bus counts it", worker.some((l) => l.event === "handler failed, dead-lettering") && queue(live)?.dead === 1, JSON.stringify(queue(live)));
} catch (e) {
  fails.push(String(e));
  log("ERROR", String(e));
  log(sh(["ps", "-a"]).stdout);
  log(sh(["logs", "--tail", "30", "worker", "api", "bus"]).stdout);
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
