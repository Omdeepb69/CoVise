import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { normalize, parseSystem, type LiveSnapshot, type TraceSpan, type TraceSummary } from "@covise/core";
import { registry } from "@covise/blocks";
import { createServer, explainBottleneck, formatTrace } from "../src/index.js";

let root: string;
let client: Client;
let close: () => Promise<void>;

const START = `# Shop: a comment the tools must keep.
version: 1
name: shop
nodes:
  api:
    type: fastapi-service # the API
  db:
    type: postgres
  mq:
    type: rabbitmq
edges:
  - from: api
    to: db
  - from: api
    to: mq
    config:
      queue: orders
  - from: api
    to: mq
    config:
      queue: emails
layout:
  api: { x: 0, y: 0 }
  db: { x: 376, y: 0 }
  mq: { x: 376, y: 124 }
`;

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content[0]!.text;
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { error: !!r.isError, text, json };
}

const file = () => readFileSync(join(root, "system.yaml"), "utf8");

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "covise-mcp-"));
  writeFileSync(join(root, "system.yaml"), START);
  const created = createServer({ root });
  close = created.close;
  const [a, b] = InMemoryTransport.createLinkedPair();
  await created.server.connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
});

afterEach(async () => {
  await client.close();
  await close();
  rmSync(root, { recursive: true, force: true });
});

describe("MCP server", () => {
  it("edits system.yaml like the designer: comments kept, ids and positions chosen, review returned", async () => {
    const added = await call("add_block", { type: "worker" });
    expect(added.error).toBe(false);
    expect(added.json.id).toBe("worker");
    expect(file()).toContain("# Shop: a comment the tools must keep.");
    expect(file()).toContain("type: fastapi-service # the API");
    const layout = parseSystem(file()).ok ? (parseSystem(file()) as { model: { layout: Record<string, { x: number; y: number }> } }).model.layout : {};
    const others = ["api", "db", "mq"].map((id) => layout[id]!);
    expect(others.every((p) => Math.abs(p.x - layout.worker!.x) >= 300 || Math.abs(p.y - layout.worker!.y) >= 100)).toBe(true);
    // A worker with nothing to consume is reported, not refused.
    expect(added.json.review.issues.some((i: { where: string }) => i.where === "worker")).toBe(true);
    expect((await call("add_block", { type: "worker" })).json.id).toBe("worker-2");

    const connected = await call("connect", { from: "worker", to: "mq", config: { mode: "consume", queue: "orders" } });
    expect(connected.error).toBe(false);
    expect(file()).toMatch(/from: worker\n\s+to: mq\n\s+config:\n\s+mode: consume\n\s+queue: orders/);
  });

  it("refuses what the designer refuses and leaves the file untouched", async () => {
    const before = file();
    const big = await call("configure", { block: "api", key: "replicas", value: 999 });
    expect(big.error).toBe(true);
    expect(big.text).toMatch(/replicas/);
    expect((await call("add_block", { type: "mainframe" })).text).toMatch(/No block type mainframe/);
    expect((await call("connect", { from: "api", to: "nope" })).text).toBe("No block named nope.");
    expect((await call("connect", { from: "db", to: "api" })).error).toBe(true);
    expect(file()).toBe(before);
  });

  it("finds connections by their ends, and asks for the queue when there are several", async () => {
    const ambiguous = await call("configure", { from: "api", to: "mq", key: "prefetch", value: 5 });
    expect(ambiguous.error).toBe(true);
    expect(ambiguous.text).toContain("orders, emails");
    expect((await call("configure", { from: "api", to: "mq", name: "emails", key: "delivery", value: "outbox" })).error).toBe(false);
    expect(file()).toMatch(/queue: emails\n\s+delivery: outbox/);
    expect((await call("disconnect", { from: "api", to: "mq", name: "orders" })).error).toBe(false);
    expect(file()).not.toContain("queue: orders");
    const system = (await call("get_system")).json;
    expect(system.connections.map((c: { from: string; to: string }) => `${c.from}>${c.to}`)).toEqual(["api>db", "api>mq"]);
  });

  it("describes block types with their limits, and says when nothing is running", async () => {
    const all = (await call("list_blocks")).json;
    expect(all.blocks.map((b: { type: string }) => b.type)).toEqual(expect.arrayContaining(["saga", "read-model", "nextjs"]));
    const api = all.blocks.find((b: { type: string }) => b.type === "fastapi-service");
    expect(api.config.replicas).toMatchObject({ default: 2, maximum: 20 });
    expect(all.connection_options.amqp.mode.enum).toEqual(["publish", "consume"]);
    const live = await call("get_live_metrics");
    expect(live.error).toBe(true);
    expect(live.text).toMatch(/not running under Covise/);
  });

  it("ignores an owner file whose process is not a live Covise owner (a pid reused after a reboot)", async () => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(root, ".covise"), { recursive: true });
    // pid 1 is always alive, and nothing listens on port 9 of 127.0.0.1.
    const stale = { pid: 1, by: "vscode", api: { port: 9, token: "x" }, receiver: { port: 9, token: "x" }, at: 0 };
    writeFileSync(join(root, ".covise", "live.json"), JSON.stringify(stale));
    const live = await call("get_live_metrics");
    expect(live.error).toBe(true);
    expect(live.text).toMatch(/not running under Covise/);
  });

  it("analyze_code maps the generated code back to the design, and reports drift after a disconnect", async () => {
    expect((await call("generate")).error).toBe(false);
    const fresh = await call("analyze_code");
    expect(fresh.error).toBe(false);
    expect(fresh.json.findings).toEqual([]);
    expect(fresh.json.services.api.publishes.sort()).toEqual(["publish_emails", "publish_orders"]);
    expect(fresh.json.services.api.routes).toContainEqual(expect.objectContaining({ method: "POST", path: "/items", function: "create_item" }));
    expect((await call("disconnect", { from: "api", to: "mq", name: "emails" })).error).toBe(false);
    const drift = await call("analyze_code", { facts: false });
    expect(drift.json.services).toBeUndefined();
    expect(drift.json.findings.map((f: { code: string; message: string }) => `${f.code}: ${f.message}`)).toEqual([
      "code-unknown-name: api uses publish_emails, which system.yaml no longer provides: the next generate removes it and this code breaks.",
    ]);
  }, 120_000);

  it("generate refuses a design with errors and writes code for one without", async () => {
    await call("add_block", { type: "saga" });
    const refused = await call("generate");
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("saga-needs-database");
    await call("remove_block", { id: "saga" });
    const done = await call("generate");
    expect(done.error).toBe(false);
    expect(done.json.created_once_now_yours).toContain("services/api/app/routes.py");
    expect(readFileSync(join(root, "docker-compose.yml"), "utf8")).toContain("api-migrate:");
  });
});

describe("bottleneck analysis", () => {
  const system = normalize(
    (parseSystem(`version: 1
name: s
nodes:
  gateway:
    type: nginx
  api:
    type: fastapi-service
  db:
    type: postgres
  llm:
    type: external-api
edges:
  - from: gateway
    to: api
  - from: api
    to: db
  - from: api
    to: llm
`) as unknown as { model: never }).model,
    registry,
  );
  const span = (id: string, parent: string | undefined, node: string, kind: TraceSpan["kind"], start: number, ms: number, hop?: [string, string]): TraceSpan => ({
    spanId: id,
    ...(parent ? { parentSpanId: parent } : {}),
    node,
    name: id,
    kind,
    start,
    durationMs: ms,
    error: false,
    ...(hop ? { hop: { from: hop[0], to: hop[1] } } : {}),
    attributes: {},
  });
  // gateway 400ms -> api 390ms -> db 10ms, llm 350ms
  const request = (n: number): [TraceSummary, TraceSpan[]] => {
    const t = n * 1000;
    const spans = [
      span(`g${n}`, undefined, "gateway", "server", t, 400),
      span(`a${n}`, `g${n}`, "api", "server", t + 5, 390, ["gateway", "api"]),
      span(`d${n}`, `a${n}`, "api", "client", t + 10, 10, ["api", "db"]),
      span(`l${n}`, `a${n}`, "api", "client", t + 25, 350, ["api", "llm"]),
    ];
    return [{ traceId: `t${n}`, name: "GET /", node: "gateway", start: t, durationMs: 400, spanCount: 4, errorCount: 0, nodes: ["gateway", "api"] }, spans];
  };
  const snapshot = (): LiveSnapshot => ({
    at: 0,
    windowSec: 60,
    live: true,
    sessionStart: 0,
    telemetry: "flowing",
    nodes: {},
    edges: {},
    undeclared: [],
    timeline: [],
  });

  it("ranks the connection the slowest requests wait on first, with numbers and trace ids", () => {
    const pairs = Array.from({ length: 30 }, (_, i) => request(i));
    const result = explainBottleneck(snapshot(), system, pairs.map((p) => p[0]), new Map(pairs.map(([s, spans]) => [s.traceId, spans])));
    expect(result.findings[0]).toMatchObject({ where: "api -> llm", kind: "latency" });
    expect(result.findings[0]!.evidence.share_of_time).toBe(0.88); // 350 of 400 ms
    expect(result.findings[0]!.trace_ids).toHaveLength(3);
    expect(result.verdict).toContain("waiting on llm");
  });

  it("says when there is too little traffic to tell", () => {
    const pairs = Array.from({ length: 3 }, (_, i) => request(i));
    const result = explainBottleneck(snapshot(), system, pairs.map((p) => p[0]), new Map(pairs.map(([s, spans]) => [s.traceId, spans])));
    expect(result.verdict).toMatch(/Not enough traffic/);
  });

  it("puts a failing connection ahead of the slowest hop", () => {
    const pairs = Array.from({ length: 30 }, (_, i) => request(i));
    const snap = snapshot();
    snap.edges.e1 = { count: 100, errors: 40, rate: 2, errorRate: 0.4, p50: 5, p95: 9, p99: 12 };
    const result = explainBottleneck(snap, system, pairs.map((p) => p[0]), new Map(pairs.map(([s, spans]) => [s.traceId, spans])));
    expect(result.findings.map((f) => `${f.kind}:${f.where}`).slice(0, 2)).toEqual(["errors:api -> db", "latency:api -> llm"]);
  });

  it("formats a trace with each span's own time", () => {
    const [summary, spans] = request(0);
    const t = formatTrace(summary.traceId, spans);
    expect(t.duration_ms).toBe(400);
    expect(t.spans.map((s) => [s.depth, s.self_ms])).toEqual([
      [0, 10],
      [1, 30],
      [2, 10],
      [2, 350],
    ]);
  });
});
