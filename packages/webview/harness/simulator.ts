import { normalize, parseSystem, type HostMessage, type NormalizedSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { LiveStore } from "@covise/live/src/store";
import type { MetricPoint, Span } from "@covise/live/src/otlp";

/**
 * A stand-in for a running system in the browser harness. It produces spans,
 * metrics, container states and logs shaped exactly like the real collector's
 * and feeds them through the real LiveStore, so the UI sees real aggregation.
 */
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n / 2)), (b) => b.toString(16).padStart(2, "0")).join("");

interface Ctx {
  traceId: string;
  t: number;
  spans: Span[];
}

function span(ctx: Ctx, node: string, kind: Span["kind"], name: string, ms: number, attributes: Span["attributes"], parent?: Span, error = false): Span {
  const s: Span = {
    traceId: ctx.traceId,
    spanId: hex(16),
    parentSpanId: parent?.spanId,
    node,
    name,
    kind,
    start: ctx.t,
    end: ctx.t + ms,
    error,
    statusMessage: error ? "TimeoutError" : undefined,
    attributes,
  };
  ctx.spans.push(s);
  return s;
}

export class Simulator {
  private store = new LiveStore();
  private system: NormalizedSystem;
  private timers: number[] = [];
  private started = 0;
  private viewAt: number | null = null;
  private workerDown = false;
  private backlog = 0;
  private hits = 0;
  private misses = 0;
  private lagCount = 0;

  constructor(
    text: string,
    private readonly send: (m: HostMessage) => void,
  ) {
    const parsed = parseSystem(text);
    this.system = parsed.ok ? normalize(parsed.model, registry) : normalize({ version: 1, name: "x", nodes: {}, edges: [], layout: {} }, registry);
  }

  setText(text: string) {
    const parsed = parseSystem(text);
    if (parsed.ok) {
      this.system = normalize(parsed.model, registry);
      this.store.setSystem(this.system);
    }
  }

  start(history = 0) {
    this.stop();
    this.store = new LiveStore();
    this.store.setSystem(this.system);
    this.store.running = true;
    this.started = Date.now() - history * 1000;
    this.store.reset(this.started);
    // Two faults injected on purpose (chaos testing), to show their badges.
    const now = Date.now();
    this.store.setFaults(
      [
        ...(this.has("cache") ? [{ id: "f-cache", kind: "pause" as const, node: "cache", summary: "cache: paused (takes connections, answers nothing)", startedAt: now, expiresAt: now + 3_600_000 }] : []),
        ...(this.has("api") && this.has("db") ? [{ id: "f-db", kind: "latency" as const, from: "api", to: "db", summary: "api → db: +200 ms latency", startedAt: now, expiresAt: now + 3_600_000 }] : []),
      ],
      now,
    );
    for (let s = history; s > 0; s--) this.second(Date.now() - s * 1000);
    this.containers(Date.now());
    this.timers.push(window.setInterval(() => this.second(Date.now()), 1000));
    this.timers.push(window.setInterval(() => this.publish(), 1000));
    this.publish();
  }

  stop() {
    for (const t of this.timers) window.clearInterval(t);
    this.timers = [];
    if (this.store.running) {
      this.store.running = false;
      this.publish();
    }
  }

  trace(traceId: string) {
    this.send({ type: "trace", traceId, spans: this.store.trace(traceId) ?? null });
  }

  setViewAt(at: number | null) {
    this.viewAt = at;
    this.publish();
  }

  private has(id: string) {
    return this.system.nodes.some((n) => n.id === id);
  }

  private containers(now: number) {
    const rows = this.system.nodes.flatMap((n) =>
      Array.from({ length: Number(n.config.replicas ?? 1) }, (_, i) => ({
        service: n.id,
        name: `shop-${n.id}-${i + 1}`,
        node: n.id,
        state: n.id === "worker" && this.workerDown ? "exited" : "running",
        health: n.id === "worker" && this.workerDown ? "" : "healthy",
        exitCode: 0,
      })),
    );
    this.store.ingestContainers(rows, now);
  }

  private second(now: number) {
    const elapsed = (now - this.started) / 1000;
    const rate = Math.max(1, Math.round(9 + 6 * Math.sin(elapsed / 9)));
    const spans: Span[] = [];
    for (let i = 0; i < rate; i++) {
      const t = now - 1000 + Math.random() * 950;
      const pick = Math.random();
      if (pick < 0.45) spans.push(...this.home(t));
      else if (pick < 0.75) spans.push(...this.read(t));
      else if (pick < 0.92) spans.push(...this.create(t, elapsed));
      else if (this.has("files")) spans.push(...this.upload(t));
      else spans.push(...this.read(t));
    }
    this.store.ingestSpans(spans, now);

    // A worker crash a little after start, and its restart, to show events.
    if (this.has("worker") && Math.floor(elapsed) === 40) {
      this.workerDown = true;
      this.store.ingestDockerEvent({ action: "die", name: "shop-worker-1", service: "worker", node: "worker", exitCode: 1, at: now });
    }
    if (this.has("worker") && Math.floor(elapsed) === 46) {
      this.workerDown = false;
      this.store.ingestDockerEvent({ action: "start", name: "shop-worker-1", service: "worker", node: "worker", at: now });
    }
    this.containers(now);
    this.metrics(now, rate);
  }

  private metrics(now: number, rate: number) {
    const points: MetricPoint[] = [];
    const add = (node: string, name: string, value: number, attributes: Record<string, string> = {}) => points.push({ node, name, value, attributes, at: now });
    this.backlog = this.workerDown ? this.backlog + Math.round(rate * 0.2) : Math.max(0, this.backlog - 6);
    if (this.has("mq")) {
      add("mq", "rabbitmq_detailed_queue_messages_ready", this.backlog, { queue: this.queue });
      add("mq", "rabbitmq_detailed_queue_messages_unacked", this.workerDown ? 0 : Math.round(Math.random() * 3), { queue: this.queue });
      add("mq", "rabbitmq_detailed_queue_consumers", this.workerDown ? 0 : 1, { queue: this.queue });
      add("mq", "rabbitmq_detailed_queue_messages_ready", 0, { queue: `${this.queue}.dlq` });
    }
    if (this.has("events")) {
      this.lagCount = this.workerDown ? this.lagCount + Math.round(rate * 0.15) : Math.max(0, this.lagCount - 5);
      add("events", "kafka.consumer_group.lag_sum", this.lagCount, { group: "worker", topic: "item-events" });
    }
    if (this.has("db")) {
      add("db", "postgresql.backends", 14 + Math.round(Math.random() * 3));
      add("db", "postgresql.connection.max", 100);
    }
    if (this.has("cache")) {
      add("cache", "redis.memory.used", 9.4 * 1024 * 1024 + Math.random() * 200_000);
      add("cache", "redis.keyspace.hits", this.hits);
      add("cache", "redis.keyspace.misses", this.misses);
      add("cache", "redis.db.keys", 220 + Math.round(Math.random() * 10), { db: "0" });
    }
    this.store.ingestMetrics(points, now);
  }

  /** The queue api publishes to on the design ("tasks" when it names none). */
  private get queue(): string {
    const e = this.system.edges.find((x) => x.from === "api" && x.to === "mq");
    const q = (e?.config as { queue?: unknown } | undefined)?.queue;
    return typeof q === "string" && q ? q : "tasks";
  }

  private entry(ctx: Ctx, name: string, route: string, ms: number, status = 200) {
    const gw = this.has("gateway")
      ? span(ctx, "gateway", "server", name, ms + 0.8, { "http.method": name.split(" ")[0]!, "http.route": route, "http.status_code": status })
      : undefined;
    ctx.t += 0.3;
    const api = span(ctx, "api", "server", name, ms, { "http.method": name.split(" ")[0]!, "http.route": route, "http.status_code": status }, gw, status >= 500);
    ctx.t += 0.2;
    return api;
  }

  private log(ctx: Ctx, node: string, level: "info" | "warning" | "error", message: string, fields?: Record<string, unknown>) {
    this.store.ingestLog({ at: ctx.t, node, instance: `${node}-1`, level, message, traceId: ctx.traceId, fields });
  }

  private home(t: number): Span[] {
    const ctx: Ctx = { traceId: hex(32), t, spans: [] };
    this.entry(ctx, "GET /", "/", 0.6 + Math.random() * 0.8);
    this.log(ctx, "api", "info", "request", { method: "GET", path: "/", status: 200 });
    return ctx.spans;
  }

  private read(t: number): Span[] {
    const ctx: Ctx = { traceId: hex(32), t, spans: [] };
    const slow = Math.random() < 0.04;
    const total = slow ? 140 + Math.random() * 120 : 3 + Math.random() * 4;
    const api = this.entry(ctx, "GET /items/{item_id}", "/items/{item_id}", total);
    const hit = Math.random() < 0.82;
    if (this.has("cache")) {
      span(ctx, "api", "client", "GET", 0.4, { "db.system": "redis", "net.peer.name": "cache" }, api);
      if (hit) this.hits++;
      else this.misses++;
    }
    if (!hit && this.has("db")) {
      ctx.t += 0.6;
      span(ctx, "api", "client", "SELECT", slow ? total - 4 : 2.2, { "db.system": "postgresql", "net.peer.name": "db", "db.statement": "SELECT api.items.id, api.items.name FROM api.items WHERE api.items.id = $1::INTEGER" }, api);
      ctx.t += slow ? total - 4 : 2.2;
      span(ctx, "api", "client", "SET", 0.35, { "db.system": "redis", "net.peer.name": "cache" }, api);
    }
    this.log(ctx, "api", slow ? "warning" : "info", "request", { method: "GET", path: "/items/7", status: 200, cache: hit ? "HIT" : "MISS" });
    return ctx.spans;
  }

  private create(t: number, elapsed: number): Span[] {
    const ctx: Ctx = { traceId: hex(32), t, spans: [] };
    const api = this.entry(ctx, "POST /items", "/items", 9 + Math.random() * 6, 201);
    if (this.has("db")) {
      span(ctx, "api", "client", "INSERT", 3.1, { "db.system": "postgresql", "net.peer.name": "db", "db.statement": "INSERT INTO api.items (name) VALUES ($1::VARCHAR)" }, api);
      ctx.t += 3.2;
    }
    const failing = elapsed > 70 && elapsed < 85;
    if (this.has("mq")) {
      const pub = span(ctx, "api", "producer", `${this.queue} publish`, 1.4, { "messaging.system": "rabbitmq", "messaging.destination.name": this.queue, "covise.peer": "mq" }, api);
      if (!this.workerDown) {
        const c: Ctx = { ...ctx, t: ctx.t + 12 + Math.random() * 20 };
        const consumer = span(c, "worker", "consumer", `${this.queue} process`, failing ? 30 : 4 + Math.random() * 3, { "messaging.system": "rabbitmq", "messaging.destination.name": this.queue, "covise.peer": "mq", "covise.outcome": failing ? "retry" : "ok" }, pub, failing);
        if (failing) this.log(c, "worker", "error", "handler failed, retrying", { queue: this.queue, exception: `Traceback (most recent call last):\n  File "/srv/app/handlers.py", line 21, in handle_${this.queue}\n    await notify(payload)\nTimeoutError: email provider did not answer in 5s` });
        else this.log(c, "worker", "info", "message handled", { queue: this.queue, duration_ms: 4.2 });
        void consumer;
      }
    }
    if (this.has("events")) {
      ctx.t += 1.5;
      const send = span(ctx, "api", "producer", "item-events publish", 2.1, { "messaging.system": "kafka", "messaging.destination.name": "item-events", "covise.peer": "events" }, api);
      if (!this.workerDown) {
        const c: Ctx = { ...ctx, t: ctx.t + 25 + Math.random() * 30 };
        span(c, "worker", "consumer", "item-events process", 2 + Math.random() * 2, { "messaging.system": "kafka", "messaging.destination.name": "item-events", "covise.peer": "events", "covise.outcome": "ok" }, send);
      }
    }
    this.log(ctx, "api", "info", "request", { method: "POST", path: "/items", status: 201 });
    return ctx.spans;
  }

  private upload(t: number): Span[] {
    const ctx: Ctx = { traceId: hex(32), t, spans: [] };
    const api = this.entry(ctx, "PUT /files/{key}", "/files/{key}", 18 + Math.random() * 10, 201);
    if (this.has("files")) span(ctx, "api", "client", "S3.PutObject", 14, { "rpc.service": "S3", "rpc.method": "PutObject", "covise.peer": "files", "aws.s3.bucket": "uploads" }, api);
    return ctx.spans;
  }

  private publish() {
    this.store.tick();
    const snapshot = this.viewAt === null ? this.store.snapshot() : this.store.snapshot(this.viewAt, false);
    this.send({ type: "live", snapshot });
    const traces = this.store.drainTraces();
    const logs = this.store.drainLogs();
    const events = this.store.drainEvents();
    if (traces.length || logs.length || events.length) this.send({ type: "liveFeed", traces, logs, events });
  }
}
