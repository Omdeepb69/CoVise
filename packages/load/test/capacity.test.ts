import { describe, expect, it } from "vitest";
import { EMPTY_STATS, edgeKey, normalize, parseSystem, type LiveSnapshot, type LiveStats, type NormalizedSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { agrees, estimateCapacity, formatEstimate, type Scenario } from "../src/index.js";

const model = (yaml: string): NormalizedSystem => {
  const p = parseSystem(yaml);
  if (!p.ok) throw new Error(p.error);
  return normalize(p.model, registry);
};
const stats = (p50: number, count = 50): LiveStats => ({ ...EMPTY_STATS, count, p50, p95: p50 * 1.2, p99: p50 * 1.5, rate: 5 });
const snap = (system: NormalizedSystem, routes: LiveSnapshot["routes"], edges: Record<string, number> = {}, inbound: Record<string, number> = {}): LiveSnapshot => ({
  at: Date.now(),
  windowSec: 30,
  live: true,
  sessionStart: 0,
  telemetry: "flowing",
  nodes: Object.fromEntries(system.nodes.map((n) => [n.id, { health: "up", replicas: { running: 1, healthy: 1, desired: 1 }, restarts: 0, ...(inbound[n.id] ? { inbound: stats(inbound[n.id]!) } : {}) }])) as LiveSnapshot["nodes"],
  edges: Object.fromEntries(system.edges.map((e) => [edgeKey(e.index), edges[`${e.from}>${e.to}`] ? stats(edges[`${e.from}>${e.to}`]!) : { ...EMPTY_STATS }])),
  routes,
  undeclared: [],
  timeline: [],
});

// The e2e:load stack: one process, a 100 ms query, pool 1 (+ overflow 1). Measured: 19 req/s.
const known = model(`version: 1
name: known
nodes:
  api: { type: fastapi-service, config: { replicas: 1, processes: 1 } }
  db: { type: postgres }
edges:
  - { from: api, to: db, config: { poolSize: 1 } }
layout: {}
`);
const slow: Scenario = {
  target: "api",
  baseUrl: "http://api:8000",
  source: "load.yaml",
  skipped: [],
  requests: [{ name: "GET /slow", method: "GET", path: "/slow", weight: 1, served: { service: "api", route: "GET /slow", reaches: ["db"] } }],
};

describe("capacity estimate", () => {
  it("predicts the known stack's limit from its pool and the measured route time, and agrees with the measurement", () => {
    const e = estimateCapacity(known, slow, snap(known, { api: { "GET /slow": stats(104) } }, { "api>db": 101 }));
    expect(e.binding?.kind).toBe("pool");
    expect(e.binding?.connection).toBe("api → db");
    expect(e.capacity).toBe(19);
    expect(e.binding?.formula).toBe("2 connections (1 × 1 × pool 1 + overflow 1) ÷ 104 ms each request holds one, for 100% of requests");
    expect(e.binding?.inputs.find((i) => i.name === "GET /slow p50")).toMatchObject({ value: 104, source: "measured" });
    // CPU is not the limit: the process mostly waits on the database.
    const cpu = e.limits.find((l) => l.kind === "cpu")!;
    expect(cpu.capacity).toBeCloseTo(1 / 0.003, 0);
    expect(agrees(e.capacity!, 19)).toBe(true);
    expect(agrees(e.capacity!, 40)).toBe(false);
  });

  it("names a gateway's per-client rate limit when it binds, and shares load by the mix", () => {
    const sys = model(`version: 1
name: gw
nodes:
  gateway: { type: nginx }
  api: { type: fastapi-service, config: { replicas: 2, processes: 2 } }
  db: { type: postgres }
  cache: { type: redis }
edges:
  - { from: gateway, to: api, config: { path: /api, stripPrefix: true } }
  - { from: api, to: db, config: { poolSize: 5 } }
  - { from: api, to: cache }
layout: {}
`);
    const sc: Scenario = {
      target: "gateway",
      baseUrl: "http://gateway:80",
      source: "load.yaml",
      skipped: [],
      requests: [
        { name: "GET /api/items", method: "GET", path: "/api/items", weight: 3, served: { service: "api", route: "GET /items", reaches: ["db"] } },
        { name: "GET /api/", method: "GET", path: "/api/", weight: 1, served: { service: "api", route: "GET /", reaches: [] } },
      ],
    };
    const e = estimateCapacity(sys, sc, snap(sys, { api: { "GET /items": stats(8), "GET /": stats(2) } }, { "api>db": 4 }), 150);
    expect(e.binding?.kind).toBe("rate-limit");
    expect(e.capacity).toBe(100);
    // 40 connections ÷ (0.75 × 8 ms) = 6667 req/s at the entry.
    expect(Math.round(e.limits.find((l) => l.kind === "pool")!.capacity)).toBe(6667);
    expect(e.expected?.load[0]).toMatchObject({ utilization: 1.5 });
    expect(e.notModelled.join("\n")).toMatch(/cache \(Redis/);
    expect(formatEstimate(e)).toMatch(/gateway\s+rate limit\s+150% of 100 req\/s\s+OVER: requests queue up and fail/);
  });

  it("binds on a queue that drains slower than it fills: a growing backlog fails a benchmark", () => {
    const sys = model(`version: 1
name: q
nodes:
  api: { type: fastapi-service }
  db: { type: postgres }
  mq: { type: rabbitmq }
  worker: { type: worker }
edges:
  - { from: api, to: db }
  - { from: api, to: mq, config: { queue: tasks } }
  - { from: worker, to: mq, config: { mode: consume, queue: tasks, prefetch: 2 } }
layout: {}
`);
    const sc: Scenario = { ...slow, requests: [{ name: "POST /items", method: "POST", path: "/items", weight: 1, served: { service: "api", route: "POST /items", reaches: ["db", "mq"] } }] };
    const e = estimateCapacity(sys, sc, snap(sys, { api: { "POST /items": stats(5) } }, { "api>db": 3, "api>mq": 1 }, { worker: 200 }), 50);
    const drain = e.limits.find((l) => l.kind === "drain")!;
    // 1 replica × prefetch 2 ÷ 0.2 s = 10 messages per second.
    expect(drain).toMatchObject({ async: true, block: "worker", capacity: 10 });
    expect(e.binding).toBe(drain);
    expect(e.capacity).toBe(10);
    expect(formatEstimate(e)).toMatch(/queue drain\s+500% of 10 req\/s\s+OVER: the queue grows without end/);
    // Without a CPU sample, the worker's CPU is named as a gap.
    expect(e.notModelled.join("\n")).toMatch(/worker's CPU \(one Python process/);
  });

  it("predicts the shortlinks tutorial's measured limit from container CPU (round 2: 190 req/s, the clicks backlog grew at 210)", () => {
    const sys = model(`version: 1
name: shortlinks
nodes:
  gateway: { type: nginx, config: { hostPort: 8080, rateLimitRps: 2000, rateLimitBurst: 2000 } }
  api: { type: fastapi-service, config: { replicas: 2 } }
  db: { type: postgres }
  cache: { type: redis }
  mq: { type: rabbitmq }
  worker: { type: worker }
edges:
  - { from: gateway, to: api }
  - { from: api, to: db }
  - { from: api, to: cache }
  - { from: api, to: mq, config: { queue: clicks } }
  - { from: worker, to: mq, config: { mode: consume, queue: clicks } }
  - { from: worker, to: db }
layout: {}
`);
    const sc: Scenario = {
      target: "gateway",
      baseUrl: "http://gateway:80",
      source: "load.yaml",
      skipped: [],
      requests: [
        { name: "GET /c", method: "GET", path: "/c", weight: 8, served: { service: "api", route: "GET /{code}", reaches: ["cache", "db", "mq"] } },
        { name: "GET /links/c", method: "GET", path: "/links/c", weight: 1, served: { service: "api", route: "GET /links/{code}", reaches: ["db"] } },
        { name: "POST /links", method: "POST", path: "/links", weight: 1, served: { service: "api", route: "POST /links", reaches: ["db"] } },
      ],
    };
    // Route times at low load, as the live view measured them.
    const live = snap(sys, { api: { "GET /{code}": stats(4), "GET /links/{code}": stats(3), "POST /links": stats(5) } }, { "api>db": 1, "api>cache": 0.5, "api>mq": 0.5 }, { worker: 9 });
    // docker stats at 210 req/s.
    const busy = { api: { cpu: 150, containers: 2 }, worker: { cpu: 92, containers: 1 }, db: { cpu: 53, containers: 1 }, mq: { cpu: 15, containers: 1 }, gateway: { cpu: 10, containers: 1 }, "load generator": { cpu: 14, containers: 1 } };
    const before = estimateCapacity(sys, sc, live);
    const after = estimateCapacity(sys, sc, live, undefined, { rate: 210, busy, hostCores: 8 });
    // Spans alone: api's own time, far too optimistic.
    expect(before.capacity).toBeGreaterThan(500);
    expect(agrees(before.capacity!, 190)).toBe(false);
    // Container CPU: the single worker process binds. 92% ÷ 168 messages/s = 5.5 ms each; 1 core = 183/s; ÷ 0.8 = 228 req/s.
    expect(after.binding).toMatchObject({ kind: "cpu", block: "worker", async: true });
    expect(after.capacity).toBe(228);
    expect(agrees(after.capacity!, 190)).toBe(true);
    // api: 2 cores ÷ (150% ÷ 210 req/s = 7.1 ms) = 280 req/s.
    expect(Math.round(after.limits.find((l) => l.kind === "cpu" && l.block === "api")!.capacity)).toBe(280);
    expect(after.limits.find((l) => l.block === "this machine")).toBeDefined();
    expect(formatEstimate(after)).toMatch(/limited by worker's CPU: past it the backlog of api → mq → worker grows/);
  });

  it("lists a call to another service of ours as not modelled, rather than leaving it out", () => {
    const sys = model(`version: 1
name: hop
nodes:
  api: { type: fastapi-service }
  pricing: { type: fastapi-service }
edges:
  - { from: api, to: pricing }
layout: {}
`);
    const sc: Scenario = { ...slow, requests: [{ name: "GET /quote", method: "GET", path: "/quote", weight: 1, served: { service: "api", route: "GET /quote", reaches: ["pricing"] } }] };
    const e = estimateCapacity(sys, sc, snap(sys, { api: { "GET /quote": stats(30) } }, { "api>pricing": 25 }));
    expect(e.notModelled.some((n) => n.startsWith("pricing's own limits, behind api → pricing"))).toBe(true);
  });

  it("says what it could not measure instead of guessing", () => {
    const e = estimateCapacity(known, slow, snap(known, {}));
    expect(e.capacity).toBeUndefined();
    expect(e.notModelled).toContain("GET /slow: no measured time for api's GET /slow yet (send some traffic first)");
    expect(formatEstimate(e)).toMatch(/Could not predict/);
  });
});
