import { channelOf, channelWord, isMessagingEdge, viaOutbox, type Diagnostic, type NormalizedEdge, type NormalizedNode, type NormalizedSystem } from "./normalize.js";

type Rule = (system: NormalizedSystem) => Diagnostic[];

function numeric(node: NormalizedNode, key: string, fallback: number): number {
  const value = node.config[key];
  return typeof value === "number" ? value : fallback;
}

export function processCount(node: NormalizedNode): number {
  return numeric(node, "replicas", 1) * numeric(node, "processes", 1);
}

function channelKey(edge: NormalizedEdge): string | undefined {
  const channel = channelOf(edge);
  return channel === undefined ? undefined : `${edge.to}/${channel}`;
}

const messagingFlow: Rule = (system) => {
  const out: Diagnostic[] = [];
  const publishers = new Map<string, NormalizedEdge[]>();
  const consumers = new Map<string, NormalizedEdge[]>();
  for (const edge of system.edges) {
    const key = channelKey(edge);
    if (!key || !isMessagingEdge(edge)) continue;
    const bucket = edge.config.mode === "publish" ? publishers : consumers;
    bucket.set(key, [...(bucket.get(key) ?? []), edge]);
  }
  for (const [key, edges] of publishers) {
    if (consumers.has(key)) continue;
    for (const edge of edges) {
      if (!isMessagingEdge(edge)) continue;
      const kind = channelWord(edge.protocol);
      out.push({
        code: "no-consumer",
        severity: "warning",
        message: `${edge.from} publishes to ${kind} "${key.split("/")[1]}" on ${edge.to}, but nothing consumes it.`,
        target: { kind: "edge", index: edge.index },
        explain:
          edge.protocol === "amqp"
            ? "Messages pile up in the queue until the broker runs out of memory or disk. Add a worker that consumes this queue."
            : edge.protocol === "kafka"
              ? "Kafka keeps records until retention expires, so nothing breaks, but the events are unused. Add a consumer group."
              : "The stream keeps messages until its retention drops them, so they are stored and never read. Add a worker that consumes this subject.",
      });
    }
  }
  for (const [key, edges] of consumers) {
    if (publishers.has(key)) continue;
    for (const edge of edges) {
      out.push({
        code: "no-publisher",
        severity: "warning",
        message: `${edge.from} consumes "${key.split("/")[1]}" on ${edge.to}, but nothing publishes to it.`,
        target: { kind: "edge", index: edge.index },
      });
    }
  }
  return out;
};

const idleWorkers: Rule = (system) =>
  system.nodes
    .filter((n) => n.manifest.serves.length === 0 && !n.manifest.entrypoint)
    .filter((n) => !system.edges.some((e) => e.from === n.id && "mode" in e.config && e.config.mode === "consume"))
    .map((n) => ({
      code: "idle-worker",
      severity: "warning" as const,
      message: `${n.id} has no input. Connect it to a queue, topic or subject in consume mode.`,
      target: { kind: "node" as const, id: n.id },
      explain: "A worker exists to process messages. Without a consume connection it starts, waits forever, and costs money.",
    }));

const unreachableServices: Rule = (system) =>
  system.nodes
    .filter((n) => n.manifest.serves.includes("http") && n.manifest.category !== "external")
    .filter((n) => !system.edges.some((e) => e.to === n.id && e.protocol === "http"))
    .map((n) => ({
      code: "unreachable",
      severity: "info" as const,
      message: `Nothing calls ${n.id}. Route traffic to it from a gateway or another service.`,
      target: { kind: "node" as const, id: n.id },
    }));

const noEntrypoint: Rule = (system) => {
  if (system.nodes.length === 0) return [];
  if (system.nodes.some((n) => n.manifest.entrypoint)) return [];
  return [
    {
      code: "no-entrypoint",
      severity: "info",
      message: "No gateway: nothing in this system is reachable from outside Docker.",
      target: { kind: "system" },
      explain: "Add an Nginx gateway and route it to your services. Only the gateway publishes a port to your machine.",
    },
  ];
};

const duplicateRoutes: Rule = (system) => {
  const out: Diagnostic[] = [];
  const seen = new Map<string, NormalizedEdge>();
  for (const edge of system.edges) {
    if (edge.protocol !== "http" && edge.protocol !== "ws") continue;
    const from = system.nodes.find((n) => n.id === edge.from);
    if (!from?.manifest.entrypoint) continue;
    const key = `${edge.from} ${edge.config.path}`;
    const prior = seen.get(key);
    if (prior) {
      out.push({
        code: "duplicate-route",
        severity: "error",
        message: `${edge.from} routes "${edge.config.path}" to both ${prior.to} and ${edge.to}.`,
        target: { kind: "edge", index: edge.index },
        explain: [prior.to, edge.to].some((id) => system.nodes.find((n) => n.id === id)?.manifest.category === "frontend")
          ? "Keep the web app at / and give the API its own prefix: select the gateway's connection to the API, set Route prefix to /api and turn on Strip prefix."
          : "Give each connection its own route prefix.",
      });
    } else seen.set(key, edge);
  }
  return out;
};

const connectionBudget: Rule = (system) => {
  const out: Diagnostic[] = [];
  for (const db of system.nodes.filter((n) => n.manifest.serves.includes("sql"))) {
    // A pooler is limited by the client connections it accepts; a database by max_connections.
    const pooler = db.type === "pgbouncer";
    // A replica runs with its primary's max_connections (a hot standby needs at least as many).
    const primaryOf = db.type === "postgres-replica" ? system.edges.find((e) => e.from === db.id && e.protocol === "sql") : undefined;
    const limits = primaryOf ? (system.nodes.find((n) => n.id === primaryOf.to) ?? db) : db;
    const max = pooler ? numeric(db, "maxClientConnections", 1000) : numeric(limits, "maxConnections", 100);
    const parts: string[] = [];
    let total = 0;
    for (const edge of system.edges) {
      if (edge.to !== db.id || edge.protocol !== "sql") continue;
      const client = system.nodes.find((n) => n.id === edge.from);
      if (!client) continue;
      // Replication uses a WAL sender, not one of the client connections.
      if (client.type === "postgres-replica") continue;
      if (client.type === "pgbouncer") {
        // PgBouncer opens only its own pool to the database, however many clients it has.
        const pooled = numeric(client, "poolSize", 20);
        total += pooled;
        parts.push(`${client.id}: ${pooled} pooled connections, shared by its clients`);
        continue;
      }
      const processes = processCount(client);
      const pool = edge.config.poolSize;
      const overflow = pool;
      total += (pool + overflow) * processes;
      parts.push(`${client.id}: (${pool} pool + ${overflow} overflow) × ${processes} process${processes === 1 ? "" : "es"}`);
    }
    if (total > max * 0.8) {
      out.push({
        code: "connection-budget",
        severity: total > max ? "error" : "warning",
        message: `${db.id} may need ${total} ${pooler ? "client " : ""}connections but allows ${max}.`,
        target: { kind: "node", id: db.id },
        explain: pooler
          ? `${parts.join("; ")}. Raise its max client connections: client connections to PgBouncer are cheap.`
          : `${parts.join("; ")}. Each process keeps its own pool, so scaling replicas multiplies connections. Lower pool sizes, raise max_connections, or put PgBouncer in front.`,
      });
    }
  }
  return out;
};

/** The blocks that use a database, through any PgBouncer in front of it or replica of it. */
function sqlClients(system: NormalizedSystem, id: string, seen = new Set<string>()): string[] {
  if (seen.has(id)) return [];
  seen.add(id);
  return system.edges
    .filter((e) => e.to === id && e.protocol === "sql")
    .flatMap((e) => {
      const type = system.nodes.find((n) => n.id === e.from)?.type;
      return type === "pgbouncer" || type === "postgres-replica" ? sqlClients(system, e.from, seen) : [e.from];
    });
}

const sharedDatabase: Rule = (system) => {
  const out: Diagnostic[] = [];
  // Judged at the database: a pooler in front of it is not a separate database.
  for (const db of system.nodes.filter((n) => n.type === "postgres")) {
    const clients = [...new Set(sqlClients(system, db.id))];
    if (clients.length > 1) {
      out.push({
        code: "shared-database",
        severity: "info",
        message: `${clients.join(", ")} share the database ${db.id}.`,
        target: { kind: "node", id: db.id },
        explain:
          "Sharing a database is simple and transactional, but it couples the services: a schema change in one can break the other, and they cannot scale or deploy independently. Fine inside one team; split it when ownership splits.",
      });
    }
  }
  return out;
};

const syncChains: Rule = (system) => {
  // A saga's calls happen in the background, after the request that started it has been answered.
  const sagas = new Set(system.nodes.filter((n) => n.type === "saga").map((n) => n.id));
  const http = system.edges.filter((e) => e.protocol === "http" && !sagas.has(e.from));
  const next = new Map<string, string[]>();
  for (const e of http) next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
  const out: Diagnostic[] = [];
  const reported = new Set<string>();

  const walk = (id: string, path: string[]): void => {
    for (const to of next.get(id) ?? []) {
      if (path.includes(to)) {
        const cycle = [...path.slice(path.indexOf(to)), to].join(" → ");
        if (!reported.has(cycle)) {
          reported.add(cycle);
          out.push({
            code: "sync-cycle",
            severity: "warning",
            message: `Synchronous call cycle: ${cycle}.`,
            target: { kind: "node", id: to },
            explain: "Under load each hop waits on the next. A cycle can exhaust every worker in the loop and deadlock, and retries amplify it.",
          });
        }
        continue;
      }
      const chain = [...path, to];
      if (chain.length > 4) {
        const text = chain.join(" → ");
        if (!reported.has(text)) {
          reported.add(text);
          out.push({
            code: "deep-sync-chain",
            severity: "warning",
            message: `${chain.length - 1} synchronous hops: ${text}.`,
            target: { kind: "node", id: to },
            explain: "Latencies add up and availability multiplies down (0.999^n). Move work that does not need an immediate answer onto a queue.",
          });
        }
      }
      walk(to, chain);
    }
  };
  for (const id of next.keys()) walk(id, [id]);
  return out;
};

const singleInstance: Rule = (system) =>
  system.nodes
    .filter((n) => n.manifest.serves.includes("http") && !n.manifest.entrypoint && n.manifest.category !== "external" && numeric(n, "replicas", 1) === 1)
    .filter((n) => system.edges.some((e) => e.to === n.id && e.protocol === "http"))
    .map((n) => ({
      code: "single-replica",
      severity: "info" as const,
      message: `${n.id} runs one replica: a crash or deploy takes it offline.`,
      target: { kind: "node" as const, id: n.id },
      explain: "Run at least two replicas behind the gateway so one can restart while the other serves traffic.",
    }));

const externalApis: Rule = (system) => {
  const out: Diagnostic[] = [];
  for (const node of system.nodes) {
    if (node.manifest.category !== "external") continue;
    const callers = system.edges.filter((e) => e.to === node.id);
    if (!callers.length) {
      out.push({
        code: "external-unused",
        severity: "info",
        message: `Nothing calls ${node.id}.`,
        target: { kind: "node", id: node.id },
        explain: "Connect the service or worker that calls this API, so Covise can generate its client.",
      });
    }
    if (node.config.mode === "real" && /\bexample\.com\b/.test(String(node.config.baseUrl))) {
      out.push({
        code: "external-placeholder-url",
        severity: "error",
        message: `${node.id} is in real mode but still points at the placeholder ${String(node.config.baseUrl)}.`,
        target: { kind: "node", id: node.id },
        explain: "Set the provider's base URL, for example https://api.openai.com/v1, or switch back to mock mode.",
      });
    }
    for (const edge of callers) {
      const caller = system.nodes.find((n) => n.id === edge.from);
      if (caller?.type !== "fastapi-service") continue;
      out.push({
        code: "external-in-request-path",
        severity: "info",
        message: `Requests to ${caller.id} that call ${node.id} wait for it: its latency and outages become yours.`,
        target: { kind: "edge", index: edge.index },
        explain: `Keep the timeout short (${edge.protocol === "http" ? edge.config.timeoutMs : 0} ms now), ${
          edge.protocol === "http" && edge.config.circuitBreaker ? "" : "turn on the circuit breaker so an outage fails fast instead of making every request wait, "
        }cache answers you can reuse, and if the user does not need the result right away, publish a job and let a worker call ${node.id}.`,
      });
    }
  }
  return out;
};

const isReplica = (system: NormalizedSystem, id: string) => system.nodes.find((n) => n.id === id)?.type === "postgres-replica";

const hasMigratedDatabase = (system: NormalizedSystem, nodeId: string) =>
  system.edges.some((s) => s.from === nodeId && s.protocol === "sql" && s.config.migrations && !isReplica(system, s.to));

const idempotencyNeedsDatabase: Rule = (system) =>
  system.nodes
    .filter((n) => n.config.idempotencyKeys === true && !hasMigratedDatabase(system, n.id))
    .map((n) => ({
      code: "idempotency-needs-database",
      severity: "error" as const,
      message: `${n.id} has idempotency keys on but no database connection with migrations to keep them in.`,
      target: { kind: "node" as const, id: n.id },
      explain: "Keys are written in the same transaction as the route's own data, so a key exists exactly when its work was committed. Connect a database, or turn idempotency keys off.",
    }));

const outboxNeedsDatabase: Rule = (system) =>
  system.edges
    .filter(viaOutbox)
    .filter((e) => !hasMigratedDatabase(system, e.from))
    .map((e) => ({
      code: "outbox-needs-database",
      severity: "error" as const,
      message: `${e.from} uses outbox delivery but has no database connection with migrations to keep the outbox in.`,
      target: { kind: "edge" as const, index: e.index },
      explain: "The outbox is a table in the publisher's own database, written in the same transaction as its data. Connect a database to it, or use direct delivery.",
    }));

const authMode = (n: NormalizedNode | undefined) => String(n?.config.auth ?? "none");

const authRules: Rule = (system) => {
  const out: Diagnostic[] = [];
  for (const n of system.nodes.filter((x) => authMode(x) === "jwt-jwks" && !String(x.config.jwksUrl ?? ""))) {
    out.push({
      code: "auth-jwks-url",
      severity: "error",
      message: `${n.id} checks tokens from an identity provider but has no JWKS URL to get its keys from.`,
      target: { kind: "node", id: n.id },
      explain: "The provider publishes its public keys at a JWKS URL (Keycloak: <realm>/protocol/openid-connect/certs). Set it under Security, or use jwt-secret to issue tokens yourself.",
    });
  }
  // Saga steps and compensations run in the background, long after any user's request: no token to send.
  for (const e of system.edges.filter((x) => x.protocol === "http")) {
    const from = system.nodes.find((n) => n.id === e.from);
    const to = system.nodes.find((n) => n.id === e.to);
    if (from?.type !== "saga" || authMode(to) === "none") continue;
    out.push({
      code: "auth-saga-participant",
      severity: "warning",
      message: `${e.to} requires a login, but ${e.from}'s steps run without a user's token, so they will get 401.`,
      target: { kind: "edge", index: e.index },
      explain: `Give the routes ${e.from} calls no CurrentUser parameter and keep them unreachable from the gateway, or have the saga send a token of its own. A saga acts for the system, not for one user.`,
    });
  }
  return out;
};

const webApps: Rule = (system) => {
  const out: Diagnostic[] = [];
  for (const web of system.nodes.filter((n) => n.manifest.category === "frontend")) {
    const routes = system.edges.filter(
      (e) => e.to === web.id && e.protocol === "http" && system.nodes.find((n) => n.id === e.from)?.manifest.entrypoint,
    );
    for (const edge of routes) {
      if (edge.protocol !== "http" || !edge.config.stripPrefix || edge.config.path === "/") continue;
      out.push({
        code: "web-strip-prefix",
        severity: "error",
        message: `${edge.from} strips "${edge.config.path}" before forwarding to ${web.id}, but the web app serves its pages under that prefix.`,
        target: { kind: "edge", index: edge.index },
        explain: `Covise sets the app's base path to the route prefix, so its links and assets start with ${edge.config.path}. Turn Strip prefix off for this connection.`,
      });
    }
    const paths = [...new Set(routes.map((e) => (e.protocol === "http" ? e.config.path : "/")))];
    if (paths.length > 1) {
      out.push({
        code: "web-route-mismatch",
        severity: "error",
        message: `${web.id} is routed at ${paths.map((p) => `"${p}"`).join(" and ")}, but a web app has one base path.`,
        target: { kind: "node", id: web.id },
        explain: "Use the same route prefix on every gateway connection to this web app.",
      });
    }
    for (const edge of system.edges.filter((e) => e.from === web.id)) {
      const target = system.nodes.find((n) => n.id === edge.to);
      if (!target || target.manifest.category === "compute") continue;
      out.push({
        code: "web-calls-unsupported",
        severity: "error",
        message: `${web.id} calls ${target.id} directly. A web app can call your own services only.`,
        target: { kind: "edge", index: edge.index },
        explain:
          target.manifest.category === "external"
            ? `Call ${target.id} from a service and have the web app call that service. The service keeps the API key, timeout and circuit breaker in one place.`
            : "Connect the web app to the service that owns the data instead.",
      });
    }
  }
  return out;
};

const sagaRules: Rule = (system) => {
  const out: Diagnostic[] = [];
  for (const saga of system.nodes.filter((n) => n.type === "saga")) {
    if (!hasMigratedDatabase(system, saga.id)) {
      out.push({
        code: "saga-needs-database",
        severity: "error",
        message: `${saga.id} has no database connection with migrations to keep saga state in.`,
        target: { kind: "node", id: saga.id },
        explain: "The orchestrator writes each saga's progress to its own tables, so a crash resumes instead of losing the saga. Connect a database.",
      });
    }
    const calls = system.edges.filter((e) => e.from === saga.id && e.protocol === "http");
    if (!calls.length) {
      out.push({
        code: "saga-no-participants",
        severity: "warning",
        message: `${saga.id} coordinates nothing yet. Connect it to the services its steps call.`,
        target: { kind: "node", id: saga.id },
      });
    }
    for (const edge of calls) {
      const target = system.nodes.find((n) => n.id === edge.to);
      if (target?.type !== "fastapi-service" || target.config.idempotencyKeys === true) continue;
      out.push({
        code: "saga-participant-not-idempotent",
        severity: "warning",
        message: `${target.id} ignores idempotency keys, so a step ${saga.id} retries there may run twice.`,
        target: { kind: "edge", index: edge.index },
        explain: `After a timeout or a crash the saga runs the step again with the same Idempotency-Key. Turn on Idempotency keys on ${target.id} so the retry replays the first answer instead of doing the work again.`,
      });
    }
  }
  return out;
};

const readModelRules: Rule = (system) => {
  const out: Diagnostic[] = [];
  for (const model of system.nodes.filter((n) => n.type === "read-model")) {
    if (!hasMigratedDatabase(system, model.id)) {
      out.push({
        code: "read-model-needs-database",
        severity: "error",
        message: `${model.id} has no database connection with migrations to keep its tables in.`,
        target: { kind: "node", id: model.id },
        explain: "A read model writes the tables it serves, and the offset of every event it applied in the same transaction. Connect a database.",
      });
    }
    // Only Kafka: the manifest refuses queues, which forget acknowledged messages and cannot be replayed.
    const topics = system.edges.filter((e) => e.from === model.id && e.protocol === "kafka" && e.config.mode === "consume");
    if (!topics.length) {
      out.push({
        code: "read-model-no-topic",
        severity: "warning",
        message: `${model.id} reads no events yet. Connect it to a Kafka topic (mode: consume).`,
        target: { kind: "node", id: model.id },
      });
    }
    for (const edge of topics) {
      if (edge.protocol !== "kafka") continue;
      const topic = edge.config.topic;
      const direct = system.edges.filter(
        (e) => e.protocol === "kafka" && e.to === edge.to && e.config.mode === "publish" && e.config.topic === topic && e.config.delivery !== "outbox",
      );
      for (const pub of direct) {
        out.push({
          code: "read-model-dual-write",
          severity: "warning",
          message: `${pub.from} publishes ${topic} directly: an event lost after its commit leaves ${model.id} wrong for good.`,
          target: { kind: "edge", index: pub.index },
          explain: `With direct delivery the row is committed, then the event is sent; a crash in between loses the event, and no rebuild can recover it. Set the connection's delivery to outbox.`,
        });
      }
      const broker = system.nodes.find((n) => n.id === edge.to);
      const hours = Number(broker?.config.retentionHours ?? 168);
      out.push({
        code: "read-model-retention",
        severity: "info",
        message: `${model.id} can be rebuilt from the last ${hours} hours of ${topic} only (the retention of ${edge.to}).`,
        target: { kind: "edge", index: edge.index },
        explain: "Older events are deleted from the topic, so a rebuild cannot see them. Raise the retention on the Kafka block if the read model needs the whole history.",
      });
    }
  }
  return out;
};

const poolers: Rule = (system) => {
  const out: Diagnostic[] = [];
  for (const p of system.nodes.filter((n) => n.type === "pgbouncer")) {
    const behind = system.edges.filter((e) => e.from === p.id && e.protocol === "sql");
    const db = behind[0] ? system.nodes.find((n) => n.id === behind[0]!.to) : undefined;
    if (!behind.length) {
      out.push({
        code: "pooler-without-database",
        severity: "error",
        message: `${p.id} has no database behind it.`,
        target: { kind: "node", id: p.id },
        explain: "PgBouncer only passes connections on. Connect it to the PostgreSQL block it pools for.",
      });
    } else if (behind.length > 1) {
      out.push({
        code: "pooler-several-databases",
        severity: "error",
        message: `${p.id} is connected to ${behind.length} databases; it pools for one.`,
        target: { kind: "node", id: p.id },
        explain: "Clients reach the database through the pooler by its name. Use one PgBouncer per database.",
      });
    }
    if (!system.edges.some((e) => e.to === p.id && e.protocol === "sql")) {
      out.push({
        code: "pooler-unused",
        severity: "warning",
        message: `Nothing connects to the database through ${p.id}.`,
        target: { kind: "node", id: p.id },
        explain: `Connect the services to ${p.id} instead of ${db?.id ?? "the database"}: they then share its ${numeric(p, "poolSize", 20)} database connections.`,
      });
    }
  }
  return out;
};

const replicas: Rule = (system) => {
  const out: Diagnostic[] = [];
  for (const r of system.nodes.filter((n) => n.type === "postgres-replica")) {
    const sources = system.edges.filter((e) => e.from === r.id && e.protocol === "sql");
    const primary = sources[0] ? system.nodes.find((n) => n.id === sources[0]!.to) : undefined;
    if (sources.length !== 1 || primary?.type !== "postgres") {
      out.push({
        code: "replica-without-primary",
        severity: "error",
        message: sources.length > 1 ? `${r.id} copies ${sources.length} databases; a replica copies one.` : `${r.id} has no PostgreSQL primary to copy.`,
        target: { kind: "node", id: r.id },
        explain: "Connect the replica to the PostgreSQL block it copies (replica → primary). It streams every change from there.",
      });
    }
    for (const e of system.edges.filter((x) => x.to === r.id && x.protocol === "sql")) {
      const client = system.nodes.find((n) => n.id === e.from);
      if (client?.type === "pgbouncer") continue;
      if (!system.edges.some((x) => x.from === e.from && x.protocol === "sql" && !isReplica(system, x.to))) {
        out.push({
          code: "replica-only",
          severity: "warning",
          message: `${e.from} reads from ${r.id} but has no connection to a writable database.`,
          target: { kind: "edge", index: e.index },
          explain: `A replica is read-only: writes and migrations fail there. Connect ${e.from} to ${primary?.id ?? "the primary"} too, for writes and for reads that must see them.`,
        });
      }
    }
    if (!system.edges.some((e) => e.to === r.id && e.protocol === "sql")) {
      out.push({
        code: "replica-unused",
        severity: "warning",
        message: `Nothing reads from ${r.id}.`,
        target: { kind: "node", id: r.id },
        explain: `Connect the services that should read from it. In their code, use its session for reads that may be a moment stale; keep reads that must see a write just made on ${primary?.id ?? "the primary"}.`,
      });
    }
  }
  return out;
};

/** Covise features whose generated code relies on PostgreSQL (JSONB, ON CONFLICT, SKIP LOCKED). */
const websockets: Rule = (system) => {
  const out: Diagnostic[] = [];
  for (const node of system.nodes.filter((n) => n.type === "websocket-service")) {
    if (!system.edges.some((e) => e.to === node.id && e.protocol === "ws")) {
      out.push({
        code: "websocket-unreachable",
        severity: "warning",
        message: `Nothing routes WebSockets to ${node.id}.`,
        target: { kind: "node", id: node.id },
        explain: `Connect the gateway to ${node.id}: the connection's route prefix (/ws by default) is where clients open their sockets.`,
      });
    }
    const replicas = numeric(node, "replicas", 1);
    if (replicas > 1 && !system.edges.some((e) => e.from === node.id && e.protocol === "redis")) {
      out.push({
        code: "websocket-no-fanout",
        severity: "warning",
        message: `${node.id} has ${replicas} replicas and no Redis: a message sent on one replica never reaches the sockets on the others.`,
        target: { kind: "node", id: node.id },
        explain: `Each socket is held by one replica. Connect ${node.id} to Redis, and hub.publish relays every message through pub/sub to all of them.`,
      });
    }
  }
  return out;
};

const postgresOnly: Rule = (system) => {
  const out: Diagnostic[] = [];
  for (const node of system.nodes) {
    const db = system.edges
      .filter((e) => e.from === node.id && e.protocol === "sql" && e.config.migrations)
      .map((e) => system.nodes.find((n) => n.id === e.to))
      .find((n) => n?.type === "mysql");
    if (!db) continue;
    const features = [
      node.type === "saga" && "a saga orchestrator keeps its state",
      node.type === "read-model" && "a read model keeps its offsets",
      node.config.idempotencyKeys === true && "idempotency keys are stored",
      system.edges.some((e) => e.from === node.id && viaOutbox(e)) && "the outbox is kept",
    ].filter((f): f is string => typeof f === "string");
    for (const feature of features) {
      out.push({
        code: "needs-postgres",
        severity: "error",
        message: `${node.id} uses MySQL (${db.id}), but ${feature} with PostgreSQL features.`,
        target: { kind: "node", id: node.id },
        explain: "Covise generates this with JSONB, INSERT ... ON CONFLICT and FOR UPDATE SKIP LOCKED, which MySQL does not have. Connect it to a PostgreSQL block, or turn the feature off.",
      });
    }
  }
  for (const relay of system.nodes.filter((n) => n.type === "pgbouncer" || n.type === "postgres-replica")) {
    for (const e of system.edges.filter((x) => x.from === relay.id && x.protocol === "sql")) {
      if (system.nodes.find((n) => n.id === e.to)?.type !== "mysql") continue;
      out.push({
        code: "needs-postgres",
        severity: "error",
        message: `${relay.id} is a ${relay.manifest.label} and cannot work with MySQL (${e.to}).`,
        target: { kind: "edge", index: e.index },
        explain: "PgBouncer and PostgreSQL replicas speak the PostgreSQL protocol. MySQL has its own replicas and poolers (ProxySQL).",
      });
    }
  }
  return out;
};

export const RULES: Rule[] = [
  websockets,
  postgresOnly,
  poolers,
  replicas,
  readModelRules,
  sagaRules,
  webApps,
  outboxNeedsDatabase,
  idempotencyNeedsDatabase,
  authRules,
  externalApis,
  messagingFlow,
  idleWorkers,
  unreachableServices,
  noEntrypoint,
  duplicateRoutes,
  connectionBudget,
  sharedDatabase,
  syncChains,
  singleInstance,
];

export function lint(system: NormalizedSystem): Diagnostic[] {
  return [...system.diagnostics, ...RULES.flatMap((rule) => rule(system))];
}
