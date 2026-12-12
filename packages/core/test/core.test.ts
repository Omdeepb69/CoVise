import { describe, expect, it } from "vitest";
import { registry } from "@covise/blocks";
import { applyOps, channelOf, lint, normalize, parseSystem, resolveConnection, suggestChannel, uniqueId, type SystemModel } from "../src/index.js";

const base = `# my architecture
version: 1
name: shop
nodes:
  api:
    type: fastapi-service # the main API
  db:
    type: postgres
edges:
  - from: api
    to: db
layout:
  api: { x: 0, y: 0 }
  db: { x: 300, y: 0 }
`;

function model(text: string): SystemModel {
  const parsed = parseSystem(text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.model;
}

describe("document ops", () => {
  it("preserves comments while editing", () => {
    const out = applyOps(base, [
      { op: "addNode", id: "cache", type: "redis", position: { x: 300, y: 150.6 } },
      { op: "addEdge", from: "api", to: "cache" },
      { op: "setNodeConfig", id: "api", key: "replicas", value: 3 },
    ]);
    expect(out).toContain("# my architecture");
    expect(out).toContain("# the main API");
    const m = model(out);
    expect(m.nodes.cache?.type).toBe("redis");
    expect(m.layout.cache).toEqual({ x: 300, y: 151 });
    expect(m.edges).toHaveLength(2);
    expect(m.nodes.api?.config?.replicas).toBe(3);
  });

  it("removing a node removes its edges and layout", () => {
    const m = model(applyOps(base, [{ op: "removeNode", id: "db" }]));
    expect(m.nodes.db).toBeUndefined();
    expect(m.edges).toHaveLength(0);
    expect(m.layout.db).toBeUndefined();
  });

  it("renames a node everywhere and keeps its position in the map", () => {
    const out = applyOps(base, [{ op: "renameNode", from: "db", to: "orders-db" }]);
    const m = model(out);
    expect(Object.keys(m.nodes)).toEqual(["api", "orders-db"]);
    expect(m.edges[0]).toMatchObject({ from: "api", to: "orders-db" });
    expect(m.layout["orders-db"]).toEqual({ x: 300, y: 0 });
  });

  it("rejects invalid and duplicate names", () => {
    expect(() => applyOps(base, [{ op: "addNode", id: "Bad Name", type: "redis", position: { x: 0, y: 0 } }])).toThrow();
    expect(() => applyOps(base, [{ op: "renameNode", from: "api", to: "db" }])).toThrow(/already exists/);
  });

  it("deleting the last config key removes the empty config map", () => {
    const withConfig = applyOps(base, [{ op: "setNodeConfig", id: "api", key: "replicas", value: 3 }]);
    const out = applyOps(withConfig, [{ op: "setNodeConfig", id: "api", key: "replicas", value: undefined }]);
    expect(out).not.toContain("config");
  });

  it("starts from an empty file", () => {
    const out = applyOps("", [{ op: "addNode", id: "api", type: "fastapi-service", position: { x: 1, y: 2 } }]);
    expect(model(out).nodes.api?.type).toBe("fastapi-service");
    expect(out).toMatch(/^version: 1/m);
  });

  it("uniqueId avoids collisions", () => {
    expect(uniqueId("api", ["api", "api-2"])).toBe("api-3");
    expect(uniqueId("db", [])).toBe("db");
  });
});

describe("parse", () => {
  it("reports YAML errors with a line", () => {
    const r = parseSystem("version: 1\nnodes:\n  api: [unclosed\n");
    expect(r.ok).toBe(false);
  });
  it("reports schema errors", () => {
    const r = parseSystem("version: 2\n");
    expect(r.ok).toBe(false);
  });
});

describe("normalize and lint", () => {
  it("infers protocols and applies config defaults", () => {
    const n = normalize(model(base), registry);
    expect(n.edges[0]).toMatchObject({ protocol: "sql", config: { poolSize: 5, migrations: true } });
    expect(n.nodes.find((x) => x.id === "api")?.config.replicas).toBe(2);
  });

  it("rejects connections that cannot exist", () => {
    const n = normalize(model(`${base.replace("edges:\n", "edges:\n  - from: db\n    to: api\n")}`), registry);
    expect(n.diagnostics.map((d) => d.code)).toContain("incompatible-edge");
  });

  it("warns about a queue nobody consumes and an idle worker", () => {
    const m = model(`version: 1
nodes:
  api: { type: fastapi-service }
  mq: { type: rabbitmq }
  worker: { type: worker }
edges:
  - { from: api, to: mq, config: { queue: emails } }
`);
    const codes = lint(normalize(m, registry)).map((d) => d.code);
    expect(codes).toContain("no-consumer");
    expect(codes).toContain("idle-worker");
    expect(codes).toContain("no-entrypoint");
  });

  it("computes the connection budget across replicas and processes", () => {
    const m = model(`version: 1
nodes:
  api: { type: fastapi-service, config: { replicas: 10, processes: 4 } }
  db: { type: postgres }
edges:
  - { from: api, to: db, config: { poolSize: 5 } }
`);
    const d = lint(normalize(m, registry)).find((x) => x.code === "connection-budget");
    expect(d?.severity).toBe("error");
    expect(d?.message).toContain("400 connections");
  });

  it("refuses PostgreSQL-only features and relays on MySQL", () => {
    const m = parseSystem(`version: 1
name: my
nodes:
  api: { type: fastapi-service, config: { idempotencyKeys: true } }
  db: { type: mysql }
  pooler: { type: pgbouncer }
  mq: { type: rabbitmq }
  worker: { type: worker }
edges:
  - { from: api, to: db }
  - { from: api, to: mq, config: { queue: tasks, delivery: outbox } }
  - { from: worker, to: mq, config: { mode: consume, queue: tasks } }
  - { from: pooler, to: db }
layout: {}
`);
    if (!m.ok) throw new Error(m.error);
    const found = lint(normalize(m.model, registry)).filter((d) => d.code === "needs-postgres");
    expect(found.map((d) => d.message)).toEqual([
      "api uses MySQL (db), but idempotency keys are stored with PostgreSQL features.",
      "api uses MySQL (db), but the outbox is kept with PostgreSQL features.",
      "pooler is a PgBouncer and cannot work with MySQL (db).",
    ]);
    expect(found.every((d) => d.severity === "error")).toBe(true);
  });

  it("checks read replicas: one primary, a writable database beside them, and replication not counted as clients", () => {
    const lintOf = (yaml: string) => {
      const m = parseSystem(yaml);
      if (!m.ok) throw new Error(m.error);
      return lint(normalize(m.model, registry));
    };
    const ok = lintOf(`version: 1
name: r
nodes:
  api: { type: fastapi-service }
  db: { type: postgres, config: { maxConnections: 30 } }
  replica: { type: postgres-replica }
edges:
  - { from: api, to: db }
  - { from: api, to: replica }
  - { from: replica, to: db }
layout: {}
`);
    expect(ok.filter((d) => d.code.startsWith("replica"))).toEqual([]);
    // api: 2 replicas × (5 + 5) = 20 to each, under 80% of 30. The replica's stream is not a client
    // connection (it would make 30 at db), and the replica runs with db's max_connections.
    expect(ok.some((d) => d.code === "connection-budget")).toBe(false);
    const bad = lintOf(`version: 1
name: r
nodes:
  api: { type: fastapi-service }
  replica: { type: postgres-replica }
edges:
  - { from: api, to: replica }
layout: {}
`);
    expect(bad.find((d) => d.code === "replica-without-primary")?.severity).toBe("error");
    expect(bad.find((d) => d.code === "replica-only")?.message).toBe("api reads from replica but has no connection to a writable database.");
  });

  it("routes WebSockets from the gateway, and warns about replicas without fan-out or without a route", () => {
    const yaml = (extra: string) => `version: 1
name: chat
nodes:
  gateway: { type: nginx }
  api: { type: fastapi-service }
  realtime: { type: websocket-service }
  cache: { type: redis }
edges:
  - { from: gateway, to: api }
${extra}
layout: {}
`;
    const lintOf = (text: string) => {
      const m = parseSystem(text);
      if (!m.ok) throw new Error(m.error);
      return lint(normalize(m.model, registry));
    };
    const parsed = parseSystem(yaml("  - { from: gateway, to: realtime }"));
    if (!parsed.ok) throw new Error(parsed.error);
    const system = normalize(parsed.model, registry);
    // The new connection type leaves gateway → service on HTTP.
    expect(system.edges.map((e) => `${e.from}->${e.to} ${e.protocol}`)).toEqual(["gateway->api http", "gateway->realtime ws"]);
    expect(lintOf(yaml("  - { from: gateway, to: realtime }")).filter((d) => d.code.startsWith("websocket")).map((d) => d.code)).toEqual(["websocket-no-fanout"]);
    expect(lintOf(yaml("  - { from: gateway, to: realtime }\n  - { from: realtime, to: cache }")).filter((d) => d.code.startsWith("websocket"))).toEqual([]);
    expect(lintOf(yaml("  - { from: realtime, to: cache }")).map((d) => d.code)).toContain("websocket-unreachable");
    expect(lintOf(yaml("  - { from: gateway, to: realtime, config: { path: / } }")).map((d) => d.code)).toContain("duplicate-route");
  });

  it("treats NATS like the other brokers: workers consume, services publish, a subject without a consumer is reported", () => {
    const worker = registry.get("worker")!;
    const api = registry.get("fastapi-service")!;
    const bus = registry.get("nats")!;
    expect(resolveConnection(worker, bus)).toEqual({ from: "source", protocol: "nats", mode: "consume" });
    expect(resolveConnection(api, bus)).toEqual({ from: "source", protocol: "nats", mode: "publish" });
    const parsed = parseSystem(`version: 1
name: jobs
nodes:
  api: { type: fastapi-service }
  bus: { type: nats }
edges:
  - { from: api, to: bus, config: { subject: orders.created } }
layout: {}
`);
    if (!parsed.ok) throw new Error(parsed.error);
    const system = normalize(parsed.model, registry);
    expect(channelOf(system.edges[0]!)).toBe("orders.created");
    expect(lint(system).find((d) => d.code === "no-consumer")?.message).toBe('api publishes to subject "orders.created" on bus, but nothing consumes it.');
    expect(suggestChannel(system, "bus", "nats", "consume")).toBe("orders.created");
  });

  it("checks authentication settings: a JWKS URL for an identity provider, and sagas calling protected services", () => {
    const lintOf = (nodes: string, edges = "") => {
      const m = parseSystem(`version: 1
name: auth
nodes:
  gateway: { type: nginx }
  db: { type: postgres }
${nodes}
edges:
  - { from: gateway, to: api }
${edges}
layout: {}
`);
      if (!m.ok) throw new Error(m.error);
      return lint(normalize(m.model, registry)).filter((d) => d.code.startsWith("auth-"));
    };
    expect(lintOf("  api: { type: fastapi-service, config: { auth: jwt-jwks } }").map((d) => `${d.severity} ${d.code}`)).toEqual(["error auth-jwks-url"]);
    expect(lintOf("  api: { type: fastapi-service, config: { auth: jwt-jwks, jwksUrl: 'https://id.example.com/certs' } }")).toEqual([]);
    expect(lintOf("  api: { type: fastapi-service, config: { auth: jwt-secret } }")).toEqual([]);
    const saga = "  checkout: { type: saga }\n  api: { type: fastapi-service, config: { auth: jwt-secret } }";
    const sagaEdges = "  - { from: checkout, to: db }\n  - { from: checkout, to: api }";
    expect(lintOf(saga, sagaEdges).map((d) => `${d.severity} ${d.code}`)).toEqual(["warning auth-saga-participant"]);
    expect(lintOf(saga.replace("auth: jwt-secret", "auth: none"), sagaEdges)).toEqual([]);
  });

  it("counts PgBouncer's pool, not its clients, against the database, and reports a pooler without a database", () => {
    const yaml = (extra: string) => `version: 1
name: pooled
nodes:
  api: { type: fastapi-service, config: { replicas: 20, processes: 4 } }
  db: { type: pgbouncer, config: { poolSize: 30 } }
  pg: { type: postgres, config: { maxConnections: 100 } }
edges:
  - { from: api, to: db, config: { poolSize: 10 } }
${extra}layout: {}
`;
    const m = parseSystem(yaml("  - { from: db, to: pg }\n"));
    if (!m.ok) throw new Error(m.error);
    const found = lint(normalize(m.model, registry));
    // 20 × 4 × (10 + 10) = 1600 client connections: over PgBouncer's default 1000, but the database sees 30.
    expect(found.find((d) => d.code === "connection-budget" && d.target.kind === "node" && d.target.id === "db")?.message).toBe("db may need 1600 client connections but allows 1000.");
    expect(found.some((d) => d.code === "connection-budget" && d.target.kind === "node" && d.target.id === "pg")).toBe(false);
    const lonely = parseSystem(yaml(""));
    if (!lonely.ok) throw new Error(lonely.error);
    expect(lint(normalize(lonely.model, registry)).some((d) => d.code === "pooler-without-database" && d.severity === "error")).toBe(true);
  });

  it("detects synchronous call cycles", () => {
    const m = model(`version: 1
nodes:
  a: { type: fastapi-service }
  b: { type: fastapi-service }
edges:
  - { from: a, to: b }
  - { from: b, to: a }
`);
    expect(lint(normalize(m, registry)).some((d) => d.code === "sync-cycle")).toBe(true);
  });
});

describe("locate", () => {
  it("finds node keys and edge items", async () => {
    const { locate } = await import("../src/index.js");
    const node = locate(base, { kind: "node", id: "db" })!;
    expect(base.slice(node.start, node.end)).toBe("db");
    const edge = locate(base, { kind: "edge", index: 0 })!;
    expect(base.slice(edge.start, edge.end)).toContain("from: api");
  });
});

describe("resolveConnection", () => {
  it("maps drags to the right edge and mode", async () => {
    const { resolveConnection } = await import("../src/index.js");
    const get = (t: string) => registry.get(t)!;
    expect(resolveConnection(get("fastapi-service"), get("rabbitmq"))).toEqual({ from: "source", protocol: "amqp", mode: "publish" });
    expect(resolveConnection(get("worker"), get("kafka"))).toEqual({ from: "source", protocol: "kafka", mode: "consume" });
    expect(resolveConnection(get("rabbitmq"), get("worker"))).toEqual({ from: "target", protocol: "amqp", mode: "consume" });
    expect(resolveConnection(get("nginx"), get("fastapi-service"))).toEqual({ from: "source", protocol: "http" });
    expect(resolveConnection(get("postgres"), get("redis"))).toBeUndefined();
    expect(resolveConnection(get("fastapi-service"), get("external-api"))).toEqual({ from: "source", protocol: "http" });
    expect(resolveConnection(get("worker"), get("external-api"))).toEqual({ from: "source", protocol: "http" });
    // A public gateway forwarding to a third party would be an open proxy.
    expect(resolveConnection(get("nginx"), get("external-api"))).toBeUndefined();
  });

  it("reviews external APIs: placeholder URL in real mode, calls in the request path, no misleading advice", () => {
    const text = base
      .replace("nodes:\n", "nodes:\n  llm:\n    type: external-api\n    config:\n      mode: real\n")
      .replace("edges:\n", "edges:\n  - from: api\n    to: llm\n");
    const found = lint(normalize(model(text), registry)).filter((d) => d.target.kind !== "system" && ("id" in d.target ? d.target.id === "llm" : true));
    const codes = found.map((d) => d.code);
    expect(codes).toContain("external-placeholder-url");
    expect(codes).toContain("external-in-request-path");
    expect(codes).not.toContain("unreachable");
    expect(codes).not.toContain("single-replica");
  });

  it("requires a database for outbox delivery", () => {
    const outbox = (withDb: boolean) => {
      let text = base
        .replace("nodes:\n", "nodes:\n  mq:\n    type: rabbitmq\n")
        .replace("edges:\n", "edges:\n  - from: api\n    to: mq\n    config:\n      delivery: outbox\n");
      if (!withDb) text = text.replace("  - from: api\n    to: db\n", "");
      return lint(normalize(model(text), registry)).map((d) => d.code);
    };
    expect(outbox(false)).toContain("outbox-needs-database");
    expect(outbox(true)).not.toContain("outbox-needs-database");
  });

  it("checks read models: a database, a Kafka topic (not a queue), and events published through the outbox", () => {
    const codes = (nodes: string, edges: string) =>
      lint(normalize(model(base.replace("nodes:\n", `nodes:\n${nodes}`).replace("edges:\n", `edges:\n${edges}`)), registry)).map((d) => d.code);
    const rm = "  view:\n    type: read-model\n  log:\n    type: kafka\n  q:\n    type: rabbitmq\n";
    expect(codes(rm, "")).toEqual(expect.arrayContaining(["read-model-needs-database", "read-model-no-topic"]));
    const queue = codes(rm, "  - from: view\n    to: db\n  - from: view\n    to: q\n    config:\n      mode: consume\n      queue: jobs\n");
    expect(queue).toContain("incompatible-edge");
    const direct = codes(
      rm,
      "  - from: view\n    to: db\n  - from: view\n    to: log\n    config:\n      mode: consume\n      topic: t\n  - from: api\n    to: log\n    config:\n      topic: t\n",
    );
    expect(direct).toContain("read-model-dual-write");
    expect(direct).toContain("read-model-retention");
    expect(direct).not.toContain("read-model-no-topic");
    expect(direct).not.toContain("read-model-needs-database");
    const outbox = codes(
      rm,
      "  - from: view\n    to: db\n  - from: view\n    to: log\n    config:\n      mode: consume\n      topic: t\n  - from: api\n    to: log\n    config:\n      topic: t\n      delivery: outbox\n",
    );
    expect(outbox).not.toContain("read-model-dual-write");
  });

  it("checks sagas: a database to keep state, idempotent participants, and no false call cycle", () => {
    const codes = (nodes: string, edges: string) =>
      lint(normalize(model(base.replace("nodes:\n", `nodes:\n${nodes}`).replace("edges:\n", `edges:\n${edges}`)), registry)).map((d) => d.code);
    const saga = "  saga:\n    type: saga\n";
    expect(codes(saga, "")).toEqual(expect.arrayContaining(["saga-needs-database", "saga-no-participants"]));
    const wired = codes(saga, "  - from: saga\n    to: db\n  - from: saga\n    to: api\n  - from: api\n    to: saga\n");
    expect(wired).not.toContain("saga-needs-database");
    expect(wired).not.toContain("saga-no-participants");
    expect(wired).toContain("saga-participant-not-idempotent");
    // api starts the saga and the saga calls api: not a synchronous cycle, the saga runs in the background.
    expect(wired).not.toContain("sync-cycle");
    const keyed = lint(
      normalize(
        model(
          base
            .replace("    type: fastapi-service # the main API\n", "    type: fastapi-service # the main API\n    config:\n      idempotencyKeys: true\n")
            .replace("nodes:\n", `nodes:\n${saga}`)
            .replace("edges:\n", "edges:\n  - from: saga\n    to: db\n  - from: saga\n    to: api\n"),
        ),
        registry,
      ),
    ).map((d) => d.code);
    expect(keyed).not.toContain("saga-participant-not-idempotent");
  });

  it("checks how web apps are routed and what they call", () => {
    const codes = (extra: string) =>
      lint(
        normalize(
          model(
            base
              .replace("nodes:\n", "nodes:\n  gateway:\n    type: nginx\n  web:\n    type: nextjs\n  llm:\n    type: external-api\n")
              .replace("edges:\n", `edges:\n${extra}`),
          ),
          registry,
        ),
      ).map((d) => d.code);
    const ok = "  - from: gateway\n    to: web\n  - from: gateway\n    to: api\n    config:\n      path: /api\n      stripPrefix: true\n  - from: web\n    to: api\n";
    const clean = codes(ok);
    for (const code of ["web-strip-prefix", "web-route-mismatch", "web-calls-unsupported", "duplicate-route"]) expect(clean).not.toContain(code);
    expect(codes("  - from: gateway\n    to: web\n    config:\n      path: /app\n      stripPrefix: true\n")).toContain("web-strip-prefix");
    expect(codes("  - from: web\n    to: llm\n")).toContain("web-calls-unsupported");
    const clash = lint(normalize(model(base.replace("nodes:\n", "nodes:\n  gateway:\n    type: nginx\n  web:\n    type: nextjs\n").replace("edges:\n", "edges:\n  - from: gateway\n    to: web\n  - from: gateway\n    to: api\n")), registry));
    expect(clash.find((d) => d.code === "duplicate-route")?.explain).toContain("/api");
  });

  it("requires a database for idempotency keys", () => {
    const codes = (withDb: boolean) => {
      let text = base.replace("    type: fastapi-service # the main API\n", "    type: fastapi-service # the main API\n    config:\n      idempotencyKeys: true\n");
      if (!withDb) text = text.replace("edges:\n  - from: api\n    to: db\n", "edges: []\n");
      return lint(normalize(model(text), registry)).map((d) => d.code);
    };
    expect(codes(false)).toContain("idempotency-needs-database");
    expect(codes(true)).not.toContain("idempotency-needs-database");
  });

  it("suggests the queue that is waiting for a consumer", async () => {
    const { suggestChannel } = await import("../src/index.js");
    const m = model(`version: 1
nodes:
  api: { type: fastapi-service }
  mq: { type: rabbitmq }
edges:
  - { from: api, to: mq, config: { queue: emails } }
`);
    const n = normalize(m, registry);
    expect(suggestChannel(n, "mq", "amqp", "consume")).toBe("emails");
    expect(suggestChannel(n, "mq", "amqp", "publish")).toBe("tasks");
  });
});
