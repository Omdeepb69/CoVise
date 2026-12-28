import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalize, parseSystem, edgeKey } from "@covise/core";
import { registry } from "@covise/blocks";
import { bin, binValue, LiveStore, parseComposeLine, parseMetrics, parseTraces, percentile, BINS, type Span } from "../src/index.js";
import { parseDockerEvent, parsePsLine } from "../src/node/docker.js";

const fixtures = join(import.meta.dirname, "fixtures");
const json = (name: string) => JSON.parse(readFileSync(join(fixtures, name), "utf8")) as unknown;
const parsed = parseSystem(readFileSync(join(import.meta.dirname, "../../../e2e/fixtures/shop.yaml"), "utf8"));
if (!parsed.ok) throw new Error(parsed.error);
const system = normalize(parsed.model, registry);
const edgeIndex = (from: string, to: string) => system.edges.find((e) => e.from === from && e.to === to)!.index;

function shopStore() {
  const spans = parseTraces(json("shop-traces.json"));
  const last = Math.max(...spans.map((s) => s.end));
  const store = new LiveStore({ windowSec: 600, retentionSec: 900 }, last - 60_000);
  store.setSystem(system);
  store.running = true;
  return { store, spans, last };
}

describe("OTLP parsing", () => {
  it("reads spans from the collector's JSON, with ids, kinds and int attributes", () => {
    const spans = parseTraces(json("shop-traces.json"));
    expect(spans.length).toBeGreaterThan(40);
    const server = spans.find((s) => s.node === "api" && s.kind === "server")!;
    expect(server.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(server.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(typeof server.attributes["http.status_code"]).toBe("number");
    expect(server.end).toBeGreaterThan(server.start);
    expect(new Set(spans.map((s) => s.node))).toEqual(new Set(["gateway", "api", "worker"]));
  });

  it("reads gauges and sums tagged with the block they describe", () => {
    const mq = parseMetrics(json("shop-metrics-mq.json"));
    expect(mq.every((p) => p.node === "mq")).toBe(true);
    expect(mq.some((p) => p.name === "rabbitmq_detailed_queue_messages_ready" && p.attributes.queue === "tasks")).toBe(true);
    const kafka = parseMetrics(json("shop-metrics-events.json"));
    expect(kafka.some((p) => p.name === "kafka.consumer_group.lag_sum" && p.attributes.topic === "item-events")).toBe(true);
  });
});

describe("histogram", () => {
  it("keeps percentiles within one bin", () => {
    const hist = new Uint32Array(BINS);
    for (let i = 1; i <= 100; i++) hist[bin(i)]!++;
    const p50 = percentile(hist, 100, 0.5);
    expect(p50).toBeGreaterThan(50 / 1.25);
    expect(p50).toBeLessThan(50 * 1.25);
    expect(binValue(bin(0.01))).toBeLessThan(0.05);
  });
});

describe("live store", () => {
  it("maps every connection type in the shop system onto its diagram edge", () => {
    const { store, spans, last } = shopStore();
    store.ingestSpans(spans, last);
    store.tick(last + 6000);
    const snap = store.snapshot(last + 2000);
    const rate = (from: string, to: string) => snap.edges[edgeKey(edgeIndex(from, to))]!.count;
    expect(rate("gateway", "api")).toBeGreaterThan(10);
    expect(rate("api", "db")).toBeGreaterThan(0);
    expect(rate("api", "cache")).toBeGreaterThan(0);
    expect(rate("api", "mq")).toBe(1);
    expect(rate("worker", "mq")).toBe(1);
    expect(rate("api", "events")).toBe(1);
    expect(rate("worker", "events")).toBe(1);
    expect(rate("api", "files")).toBeGreaterThan(0);
    expect(snap.undeclared).toEqual([]);
    expect(snap.nodes.api!.inbound!.count).toBeGreaterThan(10);
    expect(snap.nodes.worker!.inbound!.count).toBe(2);
  });

  it("puts Elasticsearch, Cassandra and Qdrant calls on their connections, and reads their gauges", () => {
    const parsedStores = parseSystem(`version: 1
name: drawings
nodes:
  api: { type: fastapi-service }
  search: { type: elasticsearch }
  strokes: { type: cassandra }
  vectors: { type: qdrant, config: { memoryMb: 512 } }
edges:
  - { from: api, to: search }
  - { from: api, to: strokes }
  - { from: api, to: vectors }
layout: {}
`);
    if (!parsedStores.ok) throw new Error(parsedStores.error);
    const stores = normalize(parsedStores.model, registry);
    const now = 1_800_000_000_000;
    const ns = (ms: number) => String(BigInt(ms) * 1_000_000n);
    const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
    // Attributes as each library really sends them: the Elasticsearch client's own internal span,
    // the generated Cassandra wrapper's client span, and httpx's span for Qdrant, tagged by gen/telemetry.
    const spans = parseTraces({
      resourceSpans: [
        {
          resource: { attributes: [str("covise.node", "api")] },
          scopeSpans: [
            {
              spans: [
                { traceId: "1".padStart(32, "0"), spanId: "1".padStart(16, "0"), name: "search", kind: 1, startTimeUnixNano: ns(now - 900), endTimeUnixNano: ns(now - 880),
                  attributes: [str("db.system.name", "elasticsearch"), str("db.operation.name", "search"), str("server.address", "search"), str("http.request.method", "POST")] },
                { traceId: "2".padStart(32, "0"), spanId: "2".padStart(16, "0"), name: "SELECT", kind: 3, startTimeUnixNano: ns(now - 800), endTimeUnixNano: ns(now - 795),
                  attributes: [str("db.system.name", "cassandra"), str("db.namespace", "api"), str("covise.peer", "strokes")] },
                { traceId: "3".padStart(32, "0"), spanId: "3".padStart(16, "0"), name: "POST", kind: 3, startTimeUnixNano: ns(now - 700), endTimeUnixNano: ns(now - 690),
                  attributes: [str("http.method", "POST"), str("http.url", "http://vectors:6333/collections/api-drawings/points/query"), str("covise.peer", "vectors"), str("db.system.name", "qdrant")] },
              ],
            },
          ],
        },
      ],
    });
    expect(spans[0]!.kind).toBe("client");
    const store = new LiveStore({ windowSec: 600, retentionSec: 900 }, now - 60_000);
    store.setSystem(stores);
    store.running = true;
    store.ingestSpans(spans, now);
    const at = now - 400;
    store.ingestMetrics([
      { node: "search", name: "elasticsearch.cluster.health", attributes: { status: "green" }, value: 0, at },
      { node: "search", name: "elasticsearch.cluster.health", attributes: { status: "yellow" }, value: 1, at },
      { node: "search", name: "jvm.memory.heap.used", attributes: {}, value: 200 * 1024 * 1024, at },
      { node: "search", name: "jvm.memory.heap.max", attributes: {}, value: 512 * 1024 * 1024, at },
      { node: "vectors", name: "collection_points", attributes: { id: "api-drawings" }, value: 1200, at },
      { node: "vectors", name: "collection_points", attributes: { id: "api-other" }, value: 34, at },
      { node: "vectors", name: "memory_resident_bytes", attributes: {}, value: 100 * 1024 * 1024, at },
    ]);
    const snap = store.snapshot(now);
    const count = (to: string) => snap.edges[edgeKey(stores.edges.find((e) => e.to === to)!.index)]!.count;
    expect([count("search"), count("strokes"), count("vectors")]).toEqual([1, 1, 1]);
    expect(snap.undeclared).toEqual([]);
    expect(snap.nodes.search!.gauges).toEqual([
      expect.objectContaining({ label: "Cluster health", value: "yellow", level: "ok" }),
      expect.objectContaining({ label: "Heap", value: "200 / 512 MB", level: "ok" }),
    ]);
    expect(snap.nodes.vectors!.gauges).toEqual([
      expect.objectContaining({ label: "Points", value: "1,234", hint: "Vectors stored, in 2 collections." }),
      expect.objectContaining({ label: "Memory", value: "100 / 512 MB", level: "ok" }),
    ]);
  });

  it("puts WebSocket connects and messages on the gateway's ws connection, and sums open sockets across processes", () => {
    const chat = parseSystem(`version: 1
name: chat
nodes:
  gateway: { type: nginx }
  realtime: { type: websocket-service }
  cache: { type: redis }
edges:
  - { from: gateway, to: realtime }
  - { from: realtime, to: cache }
layout: {}
`);
    if (!chat.ok) throw new Error(chat.error);
    const ws = normalize(chat.model, registry);
    const now = 1_800_000_000_000;
    const store = new LiveStore({ windowSec: 600, retentionSec: 900 }, now - 60_000);
    store.setSystem(ws);
    store.running = true;
    const span = (i: number, name: string): Span => ({
      traceId: i.toString(16).padStart(32, "0"),
      spanId: i.toString(16).padStart(16, "0"),
      node: "realtime",
      name,
      kind: "server",
      start: now - 1000 + i,
      end: now - 999 + i,
      error: false,
      attributes: { "covise.caller": "gateway", "covise.route": "/ws/{room}" },
    });
    store.ingestSpans([span(1, "WS connect /ws/{room}"), span(2, "WS message /ws/{room}"), span(3, "WS message /ws/{room}")], now);
    const gauge = (instance: string, value: number) => ({ node: "realtime", name: "covise.websocket.connections", attributes: { instance }, value, at: now - 500 });
    store.ingestMetrics([gauge("a:1", 3), gauge("b:1", 2)]);
    const snap = store.snapshot(now);
    expect(snap.edges[edgeKey(ws.edges.find((e) => e.protocol === "ws")!.index)]!.count).toBe(3);
    expect(snap.undeclared).toEqual([]);
    expect(snap.nodes.realtime!.gauges!.find((g) => g.label === "Open sockets")).toMatchObject({ value: "5", hint: "WebSockets held right now, across 2 processes." });
  });

  it("shows a NATS backlog per subject and consuming block, from the server's metrics", () => {
    const jobs = parseSystem(`version: 1
name: jobs
nodes:
  api: { type: fastapi-service }
  bus: { type: nats }
  worker: { type: worker }
edges:
  - { from: api, to: bus, config: { subject: orders.created } }
  - { from: worker, to: bus, config: { mode: consume, subject: orders.created } }
layout: {}
`);
    if (!jobs.ok) throw new Error(jobs.error);
    const now = 1_800_000_000_000;
    const store = new LiveStore({ windowSec: 600, retentionSec: 900 }, now - 60_000);
    store.setSystem(normalize(jobs.model, registry));
    store.running = true;
    const point = (name: string, value: number, attributes: Record<string, string>) => ({ node: "bus", name, attributes, value, at: now - 500 });
    const consumer = { stream_name: "ORDERS_CREATED", consumer_name: "worker" };
    store.ingestMetrics([
      point("jetstream_consumer_num_pending", 20, consumer),
      point("jetstream_consumer_num_ack_pending", 3, consumer),
      point("jetstream_consumer_num_waiting", 0, consumer),
      point("jetstream_stream_total_messages", 23, { stream_name: "ORDERS_CREATED" }),
      point("jetstream_stream_total_messages", 1, { stream_name: "ORDERS_CREATED_DLQ" }),
    ]);
    expect(store.snapshot(now).nodes.bus!.queues).toEqual([{ name: "orders.created → worker", ready: 20, unacked: 3, consumers: 0, dead: 1 }]);
  });

  it("counts the gateway hop even when the parent span arrives after the child", () => {
    const { store, spans, last } = shopStore();
    const gateway = spans.filter((s) => s.node === "gateway");
    const rest = spans.filter((s) => s.node !== "gateway");
    store.ingestSpans(rest, last);
    store.ingestSpans(gateway, last);
    const snap = store.snapshot(last + 2000);
    expect(snap.edges[edgeKey(edgeIndex("gateway", "api"))]!.count).toBe(gateway.length);
  });

  it("keeps HTTP traffic per route of a Python service, by its route template, not per gateway path", () => {
    const { store, spans, last } = shopStore();
    store.ingestSpans(spans, last);
    const routes = store.snapshot(last + 2000).routes!;
    expect(Object.keys(routes)).toEqual(["api"]);
    expect(routes.api!["GET /items/{item_id}"]!.count).toBe(2);
    expect(routes.api!["POST /items"]!.count).toBe(1);
    // The older attribute name works too.
    const old: Span = { ...spans.find((s) => s.node === "api" && s.attributes["http.route"] === "POST /items".slice(5))!, spanId: "f".repeat(16) };
    old.attributes = { ...old.attributes, "http.method": "post" };
    delete old.attributes["http.request.method"];
    store.ingestSpans([old], last);
    expect(store.snapshot(last + 2000).routes!.api!["POST /items"]!.count).toBe(2);
  });

  it("does not count pooled-connection opens as SQL traffic", () => {
    const { store, spans, last } = shopStore();
    store.ingestSpans(spans, last);
    const sqlSpans = spans.filter((s) => s.node === "api" && s.attributes["db.system"] === "postgresql");
    const statements = sqlSpans.filter((s) => s.name !== "connect").length;
    expect(sqlSpans.length).toBeGreaterThan(statements);
    expect(store.snapshot(last + 2000).edges[edgeKey(edgeIndex("api", "db"))]!.count).toBe(statements);
  });

  it("keeps a trace across the queue and the topic", () => {
    const { store, spans, last } = shopStore();
    store.ingestSpans(spans, last);
    const traces = store.drainTraces();
    const full = traces.find((t) => t.nodes.includes("worker"))!;
    expect(new Set(full.nodes)).toEqual(new Set(["gateway", "api", "worker"]));
    expect(full.name).toBe("/");
    const detail = store.trace(full.traceId)!;
    expect(detail.filter((s) => s.kind === "consumer").map((s) => s.peer).sort()).toEqual(["events", "mq"]);
    const hops = detail.filter((s) => s.hop).map((s) => `${s.hop!.from}>${s.hop!.to}`);
    expect(hops).toEqual(expect.arrayContaining(["gateway>api", "api>mq", "mq>worker", "api>events", "events>worker"]));
    expect(detail.filter((s) => s.hop).every((s) => s.hop!.edge)).toBe(true);
    expect(store.drainTraces()).toEqual([]);
  });

  it("reports a call that is not on the diagram once, as an event", () => {
    const { store, spans, last } = shopStore();
    const rogue: Span = { ...spans.find((s) => s.node === "api" && s.kind === "client" && s.attributes["db.system"] === "redis")!, spanId: "aaaaaaaaaaaaaaaa" };
    store.ingestSpans([{ ...rogue, node: "worker" }, { ...rogue, spanId: "bbbbbbbbbbbbbbbb", node: "worker" }], last);
    const snap = store.snapshot(last + 2000);
    expect(snap.undeclared).toEqual([expect.objectContaining({ from: "worker", to: "cache", protocol: "redis" })]);
    expect(store.drainEvents().filter((e) => e.kind === "undeclared")).toHaveLength(1);
  });

  it("turns broker and database metrics into queue depth, lag and gauges", () => {
    const { store } = shopStore();
    for (const n of ["mq", "events", "db", "cache"]) store.ingestMetrics(parseMetrics(json(`shop-metrics-${n}.json`)));
    const at = Math.max(...["mq", "events", "db", "cache"].flatMap((n) => parseMetrics(json(`shop-metrics-${n}.json`)).map((p) => p.at))) + 1000;
    const snap = store.snapshot(at);
    expect(snap.nodes.mq!.queues).toEqual([expect.objectContaining({ name: "tasks", consumers: 1, dead: 0 })]);
    expect(snap.nodes.events!.lag).toEqual([expect.objectContaining({ group: "worker", topic: "item-events", lag: 0 })]);
    expect(snap.nodes.db!.gauges!.find((g) => g.label === "Connections")!.value).toMatch(/^\d+ \/ 100$/);
    expect(snap.nodes.cache!.gauges!.some((g) => g.label === "Memory")).toBe(true);
  });

  it("derives block health from containers and reports deaths and restarts", () => {
    const { store } = shopStore();
    const rows = readFileSync(join(fixtures, "shop-compose-ps.jsonl"), "utf8").split("\n").map(parsePsLine).filter((r) => !!r);
    expect(rows.find((r) => r.service === "api-migrate")!.role).toBe("migrate");
    expect(rows.find((r) => r.service === "otel-collector")!.node).toBeUndefined();
    store.ingestContainers(rows, 1000);
    expect(store.snapshot(2000).nodes.api!.health).toBe("up");
    expect(store.snapshot(2000).nodes.api!.replicas).toEqual({ running: 2, healthy: 2, desired: 2 });

    const worker = rows.find((r) => r.service === "worker")!;
    store.ingestDockerEvent({ action: "die", name: worker.name, service: "worker", node: "worker", exitCode: 1, at: 3000 });
    store.ingestContainers(rows.map((r) => (r === worker ? { ...r, state: "exited", health: "", exitCode: 1 } : r)), 3000);
    store.ingestDockerEvent({ action: "start", name: worker.name, service: "worker", node: "worker", at: 5000 });
    store.ingestContainers(rows, 5000);
    expect(store.snapshot(4000, false).nodes.worker!.health).toBe("down");
    const now = store.snapshot(6000);
    expect(now.nodes.worker!.health).toBe("up");
    expect(now.nodes.worker!.restarts).toBe(1);
    expect(store.drainEvents().map((e) => e.kind)).toEqual(["down", "restart"]);
  });

  it("shows zero traffic once the window has passed, and keeps it for rewind", () => {
    const { store, spans, last } = shopStore();
    const small = new LiveStore({ windowSec: 10 }, last - 60_000);
    small.setSystem(system);
    small.ingestSpans(spans, last);
    const gatewayEdge = edgeKey(edgeIndex("gateway", "api"));
    expect(small.snapshot(last + 2000).edges[gatewayEdge]!.count).toBeGreaterThan(0);
    expect(small.snapshot(last + 30_000).edges[gatewayEdge]!.count).toBe(0);
    expect(small.timeline(last + 30_000).some((p) => p.rate > 0)).toBe(true);
    void store;
  });

  it("shows a query through PgBouncer on the pooler's connection to the database too", () => {
    const p = parseSystem(`version: 1
name: pooled
nodes:
  api: { type: fastapi-service }
  db: { type: pgbouncer }
  pg: { type: postgres }
edges:
  - { from: api, to: db }
  - { from: db, to: pg }
layout: {}
`);
    if (!p.ok) throw new Error(p.error);
    const pooled = normalize(p.model, registry);
    const store = new LiveStore({ windowSec: 60 }, 0);
    store.setSystem(pooled);
    store.running = true;
    const query = (i: number): Span => ({
      traceId: `q${i}`.padEnd(32, "0"),
      spanId: `p${i}`.padEnd(16, "0"),
      node: "api",
      name: "SELECT app",
      kind: "client",
      start: 1000 + i,
      end: 1004 + i,
      error: false,
      attributes: { "db.system": "postgresql", "server.address": "db" },
    });
    store.ingestSpans(Array.from({ length: 12 }, (_, i) => query(i)), 2000);
    const snap = store.snapshot(2000);
    const at = (from: string, to: string) => snap.edges[edgeKey(pooled.edges.find((e) => e.from === from && e.to === to)!.index)]?.count;
    expect(at("api", "db")).toBe(12);
    expect(at("db", "pg")).toBe(12);
    expect(snap.undeclared).toEqual([]);
  });

  it("judges a real third-party API by its calls: summed traffic, health from the failure rate", () => {
    const store = new LiveStore({ windowSec: 60 }, 0);
    store.setSystem(system);
    store.running = true;
    const call = (i: number, error: boolean): Span => ({
      traceId: `t${i}`.padEnd(32, "0"),
      spanId: `s${i}`.padEnd(16, "0"),
      node: "api",
      name: "GET",
      kind: "client",
      start: 1000 + i,
      end: 1050 + i,
      error,
      attributes: { "http.request.method": "GET", "server.address": "llm", "covise.peer": "partner" },
    });
    store.ingestSpans(Array.from({ length: 20 }, (_, i) => call(i, false)), 2000);
    let snap = store.snapshot(2000);
    expect(snap.edges[edgeKey(edgeIndex("api", "partner"))]?.count).toBe(20);
    expect(snap.edges[edgeKey(edgeIndex("api", "llm"))]?.count ?? 0).toBe(0);
    expect(snap.nodes.partner?.inbound?.count).toBe(20);
    expect(snap.nodes.partner?.health).toBe("up");
    expect(snap.nodes.partner?.replicas.desired).toBe(0);

    store.ingestSpans(Array.from({ length: 4 }, (_, i) => call(100 + i, true)), 2100);
    snap = store.snapshot(2100);
    expect(snap.nodes.partner?.health).toBe("degraded");
  });

  it("counts calls refused by an open circuit as errors, but not in latency or the target's health", () => {
    const store = new LiveStore({ windowSec: 60 }, 0);
    store.setSystem(system);
    store.running = true;
    const call = (i: number, rejected: boolean): Span => ({
      traceId: `c${i}`.padEnd(32, "0"),
      spanId: `r${i}`.padEnd(16, "0"),
      node: "api",
      name: "GET",
      kind: "client",
      start: 1000 + i,
      end: rejected ? 1000 + i : 1400 + i,
      error: rejected,
      attributes: { "http.request.method": "GET", "covise.peer": "partner", ...(rejected ? { "error.type": "circuit_open" } : {}) },
    });
    store.ingestSpans([...Array.from({ length: 10 }, (_, i) => call(i, false)), ...Array.from({ length: 30 }, (_, i) => call(50 + i, true))], 2000);
    const snap = store.snapshot(2000);
    const edge = snap.edges[edgeKey(edgeIndex("api", "partner"))]!;
    expect(edge.count).toBe(40);
    expect(edge.errors).toBe(30);
    expect(edge.rejected).toBe(30);
    expect(edge.p50).toBeGreaterThanOrEqual(300); // the 400 ms real calls, not the 0 ms refusals
    expect(snap.nodes.partner?.health).toBe("up"); // every call that reached it succeeded
    expect(snap.nodes.partner?.inbound?.count).toBe(10); // only the calls that reached it
    expect(snap.nodes.partner?.inbound?.errors).toBe(0);
  });

  it("raises an error-spike event when a block starts failing", () => {
    const { spans, last } = shopStore();
    const store = new LiveStore({ windowSec: 10 }, last - 1000);
    store.setSystem(system);
    const server = spans.find((s) => s.node === "api" && s.kind === "server")!;
    const failing = Array.from({ length: 5 }, (_, i) => ({ ...server, spanId: `f${i}`.padEnd(16, "0"), parentSpanId: undefined, error: true, end: last, start: last - 5 }));
    store.ingestSpans(failing, last);
    store.tick(last + 1500);
    store.tick(last + 2500);
    const spikes = store.drainEvents().filter((e) => e.kind === "error-spike");
    expect(spikes).toHaveLength(1);
    expect(spikes[0]!.message).toContain("100%");
  });
});

describe("docker output", () => {
  it("parses compose log lines: structlog JSON, nginx JSON and plain text", () => {
    const lines = readFileSync(join(fixtures, "shop-compose-logs.txt"), "utf8").split("\n").filter(Boolean);
    const parsedLines = lines.map(parseComposeLine);
    expect(parsedLines.every(Boolean)).toBe(true);
    const api = parsedLines.find((p) => p!.service === "api")!;
    expect(api.entry.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(api.entry.message).toBe("request");
    const gateway = parsedLines.find((p) => p!.service === "gateway")!;
    expect(gateway.entry.message).toMatch(/^GET \/ 200$/);
    const mq = parsedLines.filter((p) => p!.service === "mq").map((p) => p!.entry);
    expect(mq.find((e) => e.message.includes("unexpectedly closed"))!.level).toBe("warning");
    expect(mq.find((e) => e.message.includes("accepting AMQP"))!.level).toBe("info");
    expect(mq.every((e) => !e.message.includes("\u001b"))).toBe(true);
  });

  it("parses docker events", () => {
    const e = parseDockerEvent(
      JSON.stringify({ Action: "die", Actor: { Attributes: { name: "x-worker-1", "com.docker.compose.service": "worker", "dev.covise.node": "worker", exitCode: "137" } }, timeNano: 1796748886779973003 }),
    )!;
    expect(e).toMatchObject({ action: "die", node: "worker", exitCode: 137 });
    expect(e.at).toBe(1796748886779);
  });
});
