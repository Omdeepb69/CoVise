import {
  isMessaging,
  EMPTY_STATS,
  edgeKey,
  type FaultLive,
  type Gauge,
  type LagGauge,
  type LiveEvent,
  type LiveEventKind,
  type LiveSnapshot,
  type LiveStats,
  type LogEntry,
  type NodeHealth,
  type NodeLive,
  type NormalizedSystem,
  type QueueGauge,
  type TimelinePoint,
  type TraceSpan,
  type TraceSummary,
  type UndeclaredLive,
} from "@covise/core";
import { BINS, bin, percentile } from "./histogram.js";
import { flowKey, isHousekeeping, matchEdge, outboundFlow, peerOf, protocolOfAttributes, type Flow } from "./mapping.js";
import type { MetricPoint, Span } from "./otlp.js";

export interface StoreOptions {
  /** Seconds of history kept for rewind. */
  retentionSec?: number;
  /** Seconds averaged for rates and percentiles. */
  windowSec?: number;
  maxTraces?: number;
  maxSpansPerTrace?: number;
  maxLogs?: number;
  /** How long a server span waits for its parent before counting as an entry request. */
  parentWaitMs?: number;
}

interface Acc {
  count: number;
  errors: number;
  /** Refused by an open circuit breaker: in count and errors, not in hist. */
  rejected: number;
  hist: Uint32Array;
}

interface SpanRef {
  node: string;
  kind: Span["kind"];
  peer?: string;
}

interface TraceRecord {
  spans: TraceSpan[];
  dirty: boolean;
}

export interface ContainerRow {
  service: string;
  name: string;
  node?: string;
  role?: string;
  state: string;
  health: string;
  exitCode: number;
}

export interface DockerEvent {
  action: string;
  name: string;
  service: string;
  node?: string;
  role?: string;
  exitCode?: number;
  at: number;
}

interface HealthPoint {
  at: number;
  nodes: Record<string, { health: NodeHealth; running: number; healthy: number }>;
}

const nodeKey = (node: string) => `n:${node}`;
const ROUTED = new Set(["fastapi-service", "websocket-service", "saga", "read-model"]);
/** Per HTTP route: r:<node>\u0000<METHOD /route/{param}>. */
const routeKey = (node: string, route: string) => `r:${node}\u0000${route}`;
/** Requests a node turned away for want of a login or a role: 401 and 403. */
const deniedKey = (node: string) => `d:${node}`;
const KEPT_METRICS = new Set([
  "rabbitmq_detailed_queue_messages_ready",
  "rabbitmq_detailed_queue_messages_unacked",
  "rabbitmq_detailed_queue_consumers",
  "kafka.consumer_group.lag_sum",
  "kafka.partition.current_offset",
  "kafka.partition.oldest_offset",
  "postgresql.backends",
  "postgresql.connection.max",
  "postgresql.wal.lag",
  "covise.websocket.connections",
  "jetstream_consumer_num_pending",
  "jetstream_consumer_num_ack_pending",
  "jetstream_consumer_num_waiting",
  "jetstream_stream_total_messages",
  "mysql.threads",
  "mysql.buffer_pool.operations",
  "mongodb.connection.count",
  "mongodb.cache.operations",
  "elasticsearch.cluster.health",
  "jvm.memory.heap.used",
  "jvm.memory.heap.max",
  "collection_points",
  "memory_resident_bytes",
  "postgresql.replication.data_delay",
  "redis.memory.used",
  "redis.clients.connected",
  "redis.keyspace.hits",
  "redis.keyspace.misses",
  "redis.keys.evicted",
  "redis.db.keys",
]);

function emptyAcc(): Acc {
  return { count: 0, errors: 0, rejected: 0, hist: new Uint32Array(BINS) };
}

function merge(into: Acc, from: Acc): void {
  into.count += from.count;
  into.errors += from.errors;
  into.rejected += from.rejected;
  for (let i = 0; i < BINS; i++) into.hist[i]! += from.hist[i]!;
}

function stats(acc: Acc, windowSec: number): LiveStats {
  if (acc.count === 0) return { ...EMPTY_STATS };
  const timed = acc.count - acc.rejected;
  return {
    count: acc.count,
    errors: acc.errors,
    rate: acc.count / windowSec,
    errorRate: acc.errors / acc.count,
    p50: timed ? percentile(acc.hist, timed, 0.5) : 0,
    p95: timed ? percentile(acc.hist, timed, 0.95) : 0,
    p99: timed ? percentile(acc.hist, timed, 0.99) : 0,
    ...(acc.rejected ? { rejected: acc.rejected } : {}),
  };
}

function toTraceSpan(s: Span): TraceSpan {
  return {
    spanId: s.spanId,
    parentSpanId: s.parentSpanId,
    node: s.node,
    name: s.name,
    kind: s.kind,
    start: s.start,
    durationMs: Math.max(0, s.end - s.start),
    error: s.error,
    statusMessage: s.statusMessage,
    peer: peerOf(s),
    attributes: s.attributes,
    events: s.events,
  };
}

/**
 * Everything the live view knows about a running system, in memory.
 *
 * Traffic is counted in one-second buckets keyed by a stable description of
 * the flow (from, to, protocol, queue), not by edge index, so editing the
 * diagram while the system runs maps history onto the new edges correctly.
 */
export class LiveStore {
  readonly retentionSec: number;
  readonly windowSec: number;
  private readonly maxTraces: number;
  private readonly maxSpansPerTrace: number;
  private readonly maxLogs: number;
  private readonly parentWaitMs: number;

  private system?: NormalizedSystem;
  sessionStart: number;
  lastTelemetryAt?: number;
  running = false;

  private readonly buckets = new Map<number, Map<string, Acc>>();
  private readonly flows = new Map<string, Flow>();
  private readonly spanIndex = new Map<string, SpanRef>();
  private readonly pending = new Map<string, { span: Span; deadline: number }[]>();
  private readonly traces = new Map<string, TraceRecord>();
  private readonly series = new Map<string, Map<string, { name: string; attributes: Record<string, string>; points: { at: number; value: number }[] }>>();
  private readonly health: HealthPoint[] = [];
  private readonly lastContainerState = new Map<string, { state: string; health: string }>();
  private readonly died = new Set<string>();
  private faults: FaultLive[] = [];
  private readonly restarts: { node: string; at: number }[] = [];
  private readonly alerted = new Map<string, number>();
  private readonly undeclaredSeen = new Set<string>();

  private logs: LogEntry[] = [];
  private newLogs: LogEntry[] = [];
  private events: LiveEvent[] = [];
  private newEvents: LiveEvent[] = [];
  private nextLogId = 1;
  private nextEventId = 1;

  constructor(options: StoreOptions = {}, now = Date.now()) {
    this.retentionSec = options.retentionSec ?? 900;
    this.windowSec = options.windowSec ?? 10;
    this.maxTraces = options.maxTraces ?? 1000;
    this.maxSpansPerTrace = options.maxSpansPerTrace ?? 400;
    this.maxLogs = options.maxLogs ?? 5000;
    this.parentWaitMs = options.parentWaitMs ?? 5000;
    this.sessionStart = now;
  }

  setSystem(system: NormalizedSystem): void {
    this.system = system;
  }

  /** Start a fresh session: keeps nothing from the previous run. */
  reset(now = Date.now()): void {
    this.sessionStart = now;
    this.lastTelemetryAt = undefined;
    this.buckets.clear();
    this.flows.clear();
    this.spanIndex.clear();
    this.pending.clear();
    this.traces.clear();
    this.series.clear();
    this.health.length = 0;
    this.lastContainerState.clear();
    this.died.clear();
    this.restarts.length = 0;
    this.faults = [];
    this.alerted.clear();
    this.undeclaredSeen.clear();
    this.logs = [];
    this.newLogs = [];
    this.events = [];
    this.newEvents = [];
  }

  // ---------------------------------------------------------------- traffic

  private add(key: string, end: number, durationMs: number, error: boolean, rejected = false): void {
    const second = Math.floor(end / 1000);
    let bucket = this.buckets.get(second);
    if (!bucket) {
      bucket = new Map();
      this.buckets.set(second, bucket);
    }
    let acc = bucket.get(key);
    if (!acc) {
      acc = emptyAcc();
      bucket.set(key, acc);
    }
    acc.count++;
    if (error || rejected) acc.errors++;
    if (rejected) acc.rejected++;
    else acc.hist[bin(durationMs)]!++;
  }

  private addFlow(flow: Flow, span: Span): void {
    const key = flowKey(flow);
    if (!this.flows.has(key)) this.flows.set(key, flow);
    this.add(`f:${key}`, span.end, span.end - span.start, span.error, span.attributes["error.type"] === "circuit_open");
    if (this.system && !matchEdge(this.system, flow) && !this.undeclaredSeen.has(key)) {
      this.undeclaredSeen.add(key);
      const known = this.system.nodes.some((n) => n.id === flow.to);
      this.event(
        span.end,
        "undeclared",
        "warning",
        `${flow.from} talks to ${flow.to} over ${flow.protocol}${flow.channel ? ` (${flow.channel})` : ""}, but that connection is not on the diagram.${known ? " Draw it, or remove the call." : ""}`,
        flow.from,
        span.traceId,
      );
    }
  }

  ingestSpans(spans: Span[], now = Date.now()): void {
    if (spans.length) this.lastTelemetryAt = now;
    for (const span of spans) {
      this.remember(span);
      const ref: SpanRef = { node: span.node, kind: span.kind, peer: peerOf(span) };
      this.spanIndex.set(span.spanId, ref);

      if (span.kind === "server" || span.kind === "consumer") {
        this.add(nodeKey(span.node), span.end, span.end - span.start, span.error);
      }
      if (span.kind === "server") {
        const status = Number(span.attributes["http.response.status_code"] ?? span.attributes["http.status_code"] ?? 0);
        if (status === 401 || status === 403) this.add(deniedKey(span.node), span.end, span.end - span.start, false);
        const method = span.attributes["http.request.method"] ?? span.attributes["http.method"];
        const route = span.attributes["http.route"];
        // Only the Python services' routes are templates from their code; nginx reports "/".
        const python = this.system?.nodes.some((n) => n.id === span.node && ROUTED.has(n.type));
        if (python && method !== undefined && typeof route === "string" && route) {
          this.add(routeKey(span.node, `${String(method).toUpperCase()} ${route}`), span.end, span.end - span.start, span.error);
        }
      }
      if (span.kind === "server") {
        const caller = span.attributes["covise.caller"];
        if (!span.parentSpanId && typeof caller === "string" && caller) {
          // A WebSocket connect or message: the gateway does not trace sockets, and names itself in a header.
          this.addFlow({ from: caller, to: span.node, protocol: "ws" }, span);
        } else if (span.parentSpanId) {
          const parent = this.spanIndex.get(span.parentSpanId);
          if (parent) this.linkServer(span, parent);
          else {
            const list = this.pending.get(span.parentSpanId) ?? [];
            list.push({ span, deadline: now + this.parentWaitMs });
            this.pending.set(span.parentSpanId, list);
          }
        }
      } else if (!isHousekeeping(span)) {
        const flow = outboundFlow(span);
        if (flow) {
          this.addFlow(flow, span);
          // PgBouncer sends no telemetry: a query through it also crosses its connection to the database.
          const onward = this.throughPooler(flow);
          if (onward) this.addFlow(onward, span);
        }
      }

      const waiting = this.pending.get(span.spanId);
      if (waiting) {
        this.pending.delete(span.spanId);
        for (const w of waiting) this.linkServer(w.span, ref);
      }

      if (span.attributes["covise.outcome"] === "dead_letter") {
        const channel = String(span.attributes["messaging.destination.name"] ?? "");
        this.event(span.end, "dead-letter", "error", `${span.node} gave up on a message from ${channel || "a queue"} and dead-lettered it${span.statusMessage ? `: ${span.statusMessage}` : ""}.`, span.node, span.traceId);
      }
    }
  }

  /** The pooler → database hop a SQL query to a PgBouncer block also makes. */
  private throughPooler(flow: Flow): Flow | undefined {
    if (flow.protocol !== "sql" || this.system?.nodes.find((n) => n.id === flow.to)?.type !== "pgbouncer") return undefined;
    const next = this.system.edges.find((e) => e.from === flow.to && e.protocol === "sql");
    return next ? { from: flow.to, to: next.to, protocol: "sql" } : undefined;
  }

  /** A server span whose caller is known: count the HTTP hop unless the caller's client span already did. */
  private linkServer(span: Span, parent: SpanRef): void {
    if (parent.node === span.node) return;
    if (parent.kind === "client" && parent.peer === span.node) return;
    this.addFlow({ from: parent.node, to: span.node, protocol: "http" }, span);
  }

  private remember(span: Span): void {
    let record = this.traces.get(span.traceId);
    if (!record) {
      record = { spans: [], dirty: true };
      this.traces.set(span.traceId, record);
      if (this.traces.size > this.maxTraces) {
        const oldest = this.traces.keys().next().value;
        if (oldest !== undefined) this.dropTrace(oldest);
      }
    }
    if (record.spans.length < this.maxSpansPerTrace) record.spans.push(toTraceSpan(span));
    record.dirty = true;
  }

  private dropTrace(traceId: string): void {
    const record = this.traces.get(traceId);
    if (record) for (const s of record.spans) this.spanIndex.delete(s.spanId);
    this.traces.delete(traceId);
  }

  // ---------------------------------------------------------------- metrics

  ingestMetrics(points: MetricPoint[], now = Date.now()): void {
    if (points.length) this.lastTelemetryAt = now;
    for (const p of points) {
      if (!KEPT_METRICS.has(p.name)) continue;
      let byNode = this.series.get(p.node);
      if (!byNode) {
        byNode = new Map();
        this.series.set(p.node, byNode);
      }
      const key = `${p.name}|${Object.entries(p.attributes)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join(",")}`;
      let series = byNode.get(key);
      if (!series) {
        series = { name: p.name, attributes: p.attributes, points: [] };
        byNode.set(key, series);
      }
      const at = p.at || now;
      const last = series.points[series.points.length - 1];
      if (last && last.at >= at) last.value = p.value;
      else series.points.push({ at, value: p.value });
    }
  }

  /** Latest value of each matching series at time `at`. */
  private valuesAt(node: string, name: string, at: number): { attributes: Record<string, string>; value: number; points: { at: number; value: number }[] }[] {
    const out: { attributes: Record<string, string>; value: number; points: { at: number; value: number }[] }[] = [];
    for (const s of this.series.get(node)?.values() ?? []) {
      if (s.name !== name) continue;
      let value: number | undefined;
      for (let i = s.points.length - 1; i >= 0; i--) {
        const p = s.points[i]!;
        if (p.at <= at) {
          if (at - p.at < 30_000) value = p.value;
          break;
        }
      }
      if (value !== undefined) out.push({ attributes: s.attributes, value, points: s.points });
    }
    return out;
  }

  private sumAt(node: string, name: string, at: number): number | undefined {
    const values = this.valuesAt(node, name, at);
    return values.length ? values.reduce((a, v) => a + v.value, 0) : undefined;
  }

  /** Change of a cumulative counter over the last `seconds`. */
  private deltaAt(node: string, name: string, at: number, seconds: number, where?: Record<string, string>): number | undefined {
    let total: number | undefined;
    for (const s of this.valuesAt(node, name, at)) {
      if (where && Object.entries(where).some(([k, v]) => s.attributes[k] !== v)) continue;
      const since = at - seconds * 1000;
      let base: number | undefined;
      for (const p of s.points) {
        if (p.at > at) break;
        if (p.at <= since || base === undefined) base = p.value;
        if (p.at > since) break;
      }
      if (base === undefined) continue;
      total = (total ?? 0) + Math.max(0, s.value - base);
    }
    return total;
  }

  /** JetStream: one row per subject and durable consumer (the consuming block). */
  private subjectsAt(node: string, at: number): QueueGauge[] | undefined {
    const pending = this.valuesAt(node, "jetstream_consumer_num_pending", at);
    if (!pending.length) return undefined;
    const key = (a: Record<string, string>) => `${a.stream_name}\u0000${a.consumer_name}`;
    const by = (name: string) => new Map(this.valuesAt(node, name, at).map((v) => [key(v.attributes), v.value]));
    const inFlight = by("jetstream_consumer_num_ack_pending");
    const waiting = by("jetstream_consumer_num_waiting");
    const stored = new Map(this.valuesAt(node, "jetstream_stream_total_messages", at).map((v) => [v.attributes.stream_name, v.value]));
    // Stream names as the generated code makes them: orders.created is kept in ORDERS_CREATED.
    const subjects = new Map<string, string>();
    for (const e of this.system?.edges ?? []) {
      if (e.to === node && e.protocol === "nats") subjects.set(e.config.subject.replace(/[^A-Za-z0-9_-]/g, "_").toUpperCase(), e.config.subject);
    }
    return pending
      .filter((v) => !String(v.attributes.stream_name).endsWith("_DLQ"))
      .map((v) => {
        const stream = v.attributes.stream_name ?? "";
        return {
          name: `${subjects.get(stream) ?? stream} → ${v.attributes.consumer_name ?? ""}`,
          ready: v.value,
          unacked: inFlight.get(key(v.attributes)) ?? 0,
          consumers: waiting.get(key(v.attributes)) ?? 0,
          dead: stored.get(`${stream}_DLQ`) ?? 0,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private queuesAt(node: string, at: number): QueueGauge[] | undefined {
    if (this.system?.nodes.find((n) => n.id === node)?.type === "nats") return this.subjectsAt(node, at);
    const ready = this.valuesAt(node, "rabbitmq_detailed_queue_messages_ready", at);
    if (!ready.length) return undefined;
    const by = (name: string) => new Map(this.valuesAt(node, name, at).map((v) => [v.attributes.queue, v.value]));
    const unacked = by("rabbitmq_detailed_queue_messages_unacked");
    const consumers = by("rabbitmq_detailed_queue_consumers");
    const depth = new Map(ready.map((v) => [v.attributes.queue, v.value]));
    const out: QueueGauge[] = [];
    for (const [name, value] of depth) {
      if (!name || name.endsWith(".dlq")) continue;
      out.push({ name, ready: value, unacked: unacked.get(name) ?? 0, consumers: consumers.get(name) ?? 0, dead: depth.get(`${name}.dlq`) ?? 0 });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  private lagAt(node: string, at: number): LagGauge[] | undefined {
    const lag = this.valuesAt(node, "kafka.consumer_group.lag_sum", at);
    const current = this.valuesAt(node, "kafka.partition.current_offset", at);
    const oldest = this.valuesAt(node, "kafka.partition.oldest_offset", at);
    if (!lag.length && !current.length) return undefined;
    const deadIn = (topic: string) => {
      const sum = (list: typeof current) => list.filter((v) => v.attributes.topic === `${topic}.dlt`).reduce((a, v) => a + v.value, 0);
      return Math.max(0, sum(current) - sum(oldest));
    };
    return lag
      .filter((v) => !String(v.attributes.topic).endsWith(".dlt"))
      .map((v) => ({ group: v.attributes.group ?? "", topic: v.attributes.topic ?? "", lag: Math.max(0, v.value), dead: deadIn(v.attributes.topic ?? "") }))
      .sort((a, b) => a.topic.localeCompare(b.topic) || a.group.localeCompare(b.group));
  }

  private gaugesAt(node: string, at: number): Gauge[] | undefined {
    const n = this.system?.nodes.find((x) => x.id === node);
    const gauges: Gauge[] = [];
    if (n?.type === "postgres-replica") {
      // The primary reports how far each replica's replay is behind (pg_stat_replication).
      const source = this.system?.edges.find((e) => e.from === node && e.protocol === "sql");
      const lags = source ? this.valuesAt(source.to, "postgresql.wal.lag", at).filter((v) => (v.attributes.operation ?? "replay") === "replay") : [];
      // Bytes of write-ahead log not yet replayed: reported even when Postgres has no time lag to give
      // (replay_lag is empty once a replica has caught up and nothing is being written).
      const behind = source ? this.valuesAt(source.to, "postgresql.replication.data_delay", at) : [];
      const delay = Number(n.config.delaySeconds ?? 0);
      const hint = "How far behind the primary this replica's data is: a read here can miss writes made in that time.";
      if (lags.length) {
        const lag = Math.max(...lags.map((v) => v.value));
        gauges.push({
          label: "Replication lag",
          value: lag < 1 ? `${Math.round(lag * 1000)} ms` : `${lag.toFixed(1)} s`,
          level: lag > delay + 5 ? "error" : lag > delay + 1 ? "warn" : "ok",
          hint,
        });
      } else if (behind.length) {
        const bytes = Math.max(...behind.map((v) => v.value));
        gauges.push({
          label: "Replication lag",
          value: bytes === 0 ? "caught up" : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB behind` : `${(bytes / 1024 / 1024).toFixed(1)} MB behind`,
          level: bytes > 64 * 1024 * 1024 ? "error" : bytes > 8 * 1024 * 1024 ? "warn" : "ok",
          hint,
        });
      }
    }
    if (n?.type === "postgres" || n?.type === "postgres-replica") {
      const backends = this.sumAt(node, "postgresql.backends", at);
      const primary = n.type === "postgres-replica" ? this.system?.nodes.find((x) => x.id === this.system?.edges.find((e) => e.from === node && e.protocol === "sql")?.to) : n;
      const max = this.sumAt(node, "postgresql.connection.max", at) ?? Number(primary?.config.maxConnections ?? 100);
      if (backends !== undefined) {
        const used = backends / max;
        gauges.push({
          label: "Connections",
          value: `${backends} / ${max}`,
          level: used >= 0.95 ? "error" : used >= 0.8 ? "warn" : "ok",
          hint: "Open connections against max_connections. Every replica's pool counts.",
        });
      }
    }
    if (n?.type === "fastapi-service" && String(n.config.auth ?? "none") !== "none") {
      const denied = this.window(deniedKey(node), at).count;
      const served = this.window(nodeKey(node), at).count;
      const share = served ? denied / served : 0;
      gauges.push({
        label: "Refused (401/403)",
        value: denied ? `${(denied / this.windowSec).toFixed(denied / this.windowSec < 10 ? 1 : 0)}/s · ${Math.round(share * 100)}%` : "none",
        // Some refusals are normal (expired tokens). Many mean a broken login or a client without a token.
        level: denied >= 5 && share >= 0.5 ? "error" : denied >= 5 && share >= 0.1 ? "warn" : "ok",
        hint: "Requests turned away for a missing, expired or invalid token (401) or a missing role (403), over the last seconds.",
      });
    }
    if (n?.type === "websocket-service") {
      const open = this.sumAt(node, "covise.websocket.connections", at);
      if (open !== undefined) {
        const reporting = this.valuesAt(node, "covise.websocket.connections", at).length;
        gauges.push({
          label: "Open sockets",
          value: String(open),
          hint: `WebSockets held right now, across ${reporting} process${reporting === 1 ? "" : "es"}.`,
        });
      }
    }
    if (n?.type === "mysql") {
      const connected = this.valuesAt(node, "mysql.threads", at).find((v) => v.attributes.kind === "connected")?.value;
      const max = Number(n.config.maxConnections ?? 151);
      if (connected !== undefined) {
        const used = connected / max;
        gauges.push({
          label: "Connections",
          value: `${connected} / ${max}`,
          level: used >= 0.95 ? "error" : used >= 0.8 ? "warn" : "ok",
          hint: "Open connections against max_connections. Every replica's pool counts.",
        });
      }
      // InnoDB's buffer pool: logical reads, and those that had to go to disk.
      const requests = this.deltaAt(node, "mysql.buffer_pool.operations", at, 30, { operation: "read_requests" });
      const disk = this.deltaAt(node, "mysql.buffer_pool.operations", at, 30, { operation: "reads" });
      if (requests && disk !== undefined) {
        const ratio = Math.max(0, 1 - disk / requests);
        gauges.push({
          label: "Buffer pool hits",
          value: `${(ratio * 100).toFixed(1)}%`,
          level: ratio < 0.9 ? "warn" : "ok",
          hint: `Page reads served from memory in the last 30s (${disk} of ${requests} went to disk). Low means the working set does not fit the buffer pool.`,
        });
      }
    }
    if (n?.type === "mongodb") {
      // Reported once per database, with the same server-wide value.
      const current = this.valuesAt(node, "mongodb.connection.count", at).filter((v) => v.attributes.type === "current");
      if (current.length) {
        gauges.push({
          label: "Connections",
          value: String(Math.max(...current.map((v) => v.value))),
          hint: "Open client connections: every replica's pool, plus monitoring connections the driver keeps.",
        });
      }
      const hits = this.deltaAt(node, "mongodb.cache.operations", at, 30, { type: "hit" });
      const misses = this.deltaAt(node, "mongodb.cache.operations", at, 30, { type: "miss" });
      if (hits !== undefined && misses !== undefined && hits + misses > 0) {
        const ratio = hits / (hits + misses);
        gauges.push({
          label: "Cache hits",
          value: `${(ratio * 100).toFixed(1)}%`,
          level: ratio < 0.9 ? "warn" : "ok",
          hint: `WiredTiger cache reads served from memory in the last 30s (${misses} of ${hits + misses} read from disk).`,
        });
      }
    }
    if (n?.type === "elasticsearch") {
      // One series per status; the current one reads 1.
      const status = this.valuesAt(node, "elasticsearch.cluster.health", at).find((v) => v.value === 1)?.attributes.status;
      if (status) {
        gauges.push({
          label: "Cluster health",
          value: status,
          level: status === "red" ? "error" : "ok",
          hint:
            status === "yellow"
              ? "Yellow: every shard has its primary, but replicas have no second node to go to. Expected with one node."
              : status === "red"
                ? "Red: some primary shards are not placed, so part of the data cannot be searched or written."
                : "Green: every shard and replica is placed.",
        });
      }
      const used = this.sumAt(node, "jvm.memory.heap.used", at);
      const max = this.sumAt(node, "jvm.memory.heap.max", at);
      if (used !== undefined && max) {
        const share = used / max;
        gauges.push({
          label: "Heap",
          value: `${Math.round(used / 1024 / 1024)} / ${Math.round(max / 1024 / 1024)} MB`,
          level: share >= 0.9 ? "warn" : "ok",
          hint: "JVM heap in use. It saws up and down as garbage is collected; staying near the top means it needs more heap or fewer large queries.",
        });
      }
    }
    if (n?.type === "qdrant") {
      const points = this.valuesAt(node, "collection_points", at);
      if (points.length) {
        gauges.push({
          label: "Points",
          value: points.reduce((sum, v) => sum + v.value, 0).toLocaleString("en-US"),
          hint: `Vectors stored, in ${points.length} collection${points.length === 1 ? "" : "s"}.`,
        });
      }
      const resident = this.sumAt(node, "memory_resident_bytes", at);
      const max = Number(n.config.memoryMb ?? 0);
      if (resident !== undefined) {
        const mb = resident / 1024 / 1024;
        gauges.push({
          label: "Memory",
          value: max ? `${Math.round(mb)} / ${max} MB` : `${Math.round(mb)} MB`,
          level: max && mb / max >= 0.85 ? "warn" : "ok",
          hint: "Resident memory: vectors and their HNSW index live here unless stored on disk. Past the limit, the container is killed.",
        });
      }
    }
    if (n?.type === "redis") {
      const used = this.sumAt(node, "redis.memory.used", at);
      const max = Number(n.config.maxMemoryMb ?? 0);
      if (used !== undefined) {
        const mb = used / 1024 / 1024;
        const share = max ? mb / max : 0;
        gauges.push({
          label: "Memory",
          value: max ? `${mb.toFixed(1)} / ${max} MB` : `${mb.toFixed(1)} MB`,
          level: share >= 0.95 ? "error" : share >= 0.8 ? "warn" : "ok",
          hint: "When memory is full, Redis evicts keys by the eviction policy.",
        });
      }
      const hits = this.deltaAt(node, "redis.keyspace.hits", at, 30);
      const misses = this.deltaAt(node, "redis.keyspace.misses", at, 30);
      if (hits !== undefined && misses !== undefined && hits + misses > 0) {
        const ratio = hits / (hits + misses);
        gauges.push({
          label: "Hit ratio",
          value: `${Math.round(ratio * 100)}%`,
          level: ratio < 0.5 ? "warn" : "ok",
          hint: `Lookups answered from cache in the last 30s (${hits} hits, ${misses} misses).`,
        });
      }
      const evicted = this.deltaAt(node, "redis.keys.evicted", at, 30);
      if (evicted) gauges.push({ label: "Evicted", value: `${evicted} keys / 30s`, level: "warn", hint: "Memory is full and keys are being dropped." });
      const keys = this.sumAt(node, "redis.db.keys", at);
      if (keys !== undefined) gauges.push({ label: "Keys", value: String(keys) });
    }
    return gauges.length ? gauges : undefined;
  }

  // ---------------------------------------------------------------- containers

  ingestContainers(rows: ContainerRow[], now = Date.now()): void {
    const system = this.system;
    const point: HealthPoint = { at: now, nodes: {} };
    const groups = new Map<string, ContainerRow[]>();
    for (const row of rows) {
      if (!row.node || row.role) continue;
      const list = groups.get(row.node) ?? [];
      list.push(row);
      groups.set(row.node, list);
    }
    for (const node of system?.nodes ?? []) {
      const list = groups.get(node.id) ?? [];
      const desired = Number(node.config.replicas ?? 1);
      const running = list.filter((r) => r.state === "running").length;
      const healthy = list.filter((r) => r.state === "running" && (r.health === "healthy" || r.health === "")).length;
      const starting = list.some((r) => r.state === "running" && r.health === "starting") || list.some((r) => r.state === "created" || r.state === "restarting");
      let health: NodeHealth;
      if (!list.length) health = this.running ? "down" : "unknown";
      else if (running === 0) health = starting ? "starting" : "down";
      else if (healthy >= desired) health = "up";
      else if (starting && healthy === 0) health = "starting";
      else health = "degraded";
      point.nodes[node.id] = { health, running, healthy };
    }
    for (const row of rows) this.lastContainerState.set(row.name, { state: row.state, health: row.health });
    this.health.push(point);
  }

  /** Container lifecycle from `docker events`: deaths, restarts and health changes. */
  /**
   * The faults injected on purpose and still in effect (from .covise/chaos.json). Each one that
   * starts or ends is announced in the feed, so its effects do not look like a bug.
   */
  setFaults(faults: FaultLive[], now = Date.now()): void {
    const before = new Map(this.faults.map((f) => [f.id, f]));
    const after = new Map(faults.map((f) => [f.id, f]));
    for (const f of faults) if (!before.has(f.id)) this.event(now, "fault", "warning", `Fault injected: ${f.summary}, for ${Math.round((f.expiresAt - f.startedAt) / 1000)} s.`, f.node ?? f.from);
    for (const f of this.faults) if (!after.has(f.id)) this.event(now, "fault", "info", `Fault over: ${f.summary}.`, f.node ?? f.from);
    this.faults = faults;
  }

  ingestDockerEvent(e: DockerEvent): void {
    if (!e.node || e.role) return;
    if (e.action === "pause") {
      this.event(e.at, "down", "warning", `${e.name} is paused: it takes connections but answers nothing.`, e.node);
      return;
    }
    if (e.action === "unpause") {
      this.event(e.at, "up", "info", `${e.name} is running again.`, e.node);
      return;
    }
    if (e.action === "die") {
      this.died.add(e.name);
      const code = e.exitCode ?? 0;
      this.event(e.at, "down", code === 0 ? "warning" : "error", `${e.name} stopped${code ? ` with exit code ${code}${code === 137 ? " (killed: out of memory or forced stop)" : ""}` : ""}.`, e.node);
    } else if (e.action === "start" && this.died.has(e.name)) {
      this.died.delete(e.name);
      this.restarts.push({ node: e.node, at: e.at });
      this.event(e.at, "restart", "warning", `${e.name} restarted.`, e.node);
    } else if (e.action === "health_status: unhealthy") {
      this.event(e.at, "unhealthy", "error", `${e.name} is failing its health check, so it gets no traffic.`, e.node);
    } else if (e.action === "health_status: healthy") {
      const prev = this.lastContainerState.get(e.name);
      if (prev?.health === "unhealthy") this.event(e.at, "up", "info", `${e.name} is healthy again.`, e.node);
      this.lastContainerState.set(e.name, { state: "running", health: "healthy" });
    }
  }

  private healthAt(at: number): HealthPoint | undefined {
    for (let i = this.health.length - 1; i >= 0; i--) if (this.health[i]!.at <= at) return this.health[i];
    return this.health[0];
  }

  // ---------------------------------------------------------------- logs and events

  ingestLog(entry: Omit<LogEntry, "id">): LogEntry {
    const full = { ...entry, id: this.nextLogId++ };
    this.logs.push(full);
    this.newLogs.push(full);
    if (this.logs.length > this.maxLogs) this.logs.splice(0, this.logs.length - this.maxLogs);
    if (this.newLogs.length > this.maxLogs) this.newLogs.splice(0, this.newLogs.length - this.maxLogs);
    return full;
  }

  private event(at: number, kind: LiveEventKind, severity: LiveEvent["severity"], message: string, node?: string, traceId?: string): void {
    const e: LiveEvent = { id: this.nextEventId++, at, kind, severity, node, message, traceId };
    this.events.push(e);
    this.newEvents.push(e);
    if (this.events.length > 1000) this.events.splice(0, this.events.length - 1000);
  }

  // ---------------------------------------------------------------- periodic work

  /** Expire waiting spans, prune history and raise error-spike alerts. Call about once a second. */
  tick(now = Date.now()): void {
    for (const [parent, list] of this.pending) {
      const keep = list.filter((w) => w.deadline > now);
      if (keep.length) this.pending.set(parent, keep);
      else this.pending.delete(parent);
    }
    const oldest = Math.floor(now / 1000) - this.retentionSec;
    for (const second of this.buckets.keys()) if (second < oldest) this.buckets.delete(second);
    const cutoff = oldest * 1000;
    for (const byNode of this.series.values()) {
      for (const s of byNode.values()) {
        const first = s.points.findIndex((p) => p.at >= cutoff);
        if (first > 0) s.points.splice(0, first);
      }
    }
    const firstHealth = this.health.findIndex((h) => h.at >= cutoff);
    if (firstHealth > 0) this.health.splice(0, firstHealth - 1);

    for (const node of this.system?.nodes ?? []) {
      const acc = this.window(nodeKey(node.id), now);
      if (acc.errors >= 3 && acc.errors / acc.count >= 0.05) {
        const last = this.alerted.get(node.id) ?? 0;
        if (now - last > 30_000) {
          this.alerted.set(node.id, now);
          this.event(now, "error-spike", "error", `${node.id}: ${Math.round((acc.errors / acc.count) * 100)}% of requests failing (${acc.errors} of ${acc.count} in ${this.windowSec}s).`, node.id);
        }
      }
    }
  }

  private window(key: string, at: number): Acc {
    const acc = emptyAcc();
    const end = Math.floor(at / 1000) - 1;
    for (let s = end - this.windowSec + 1; s <= end; s++) {
      const a = this.buckets.get(s)?.get(key);
      if (a) merge(acc, a);
    }
    return acc;
  }

  // ---------------------------------------------------------------- reading

  snapshot(at = Date.now(), live = true, windowSec = this.windowSec): LiveSnapshot {
    const system = this.system;
    const end = Math.floor(at / 1000) - 1;
    const start = end - windowSec + 1;
    const windowAccs = new Map<string, Acc>();
    for (let s = start; s <= end; s++) {
      for (const [key, a] of this.buckets.get(s) ?? []) {
        let acc = windowAccs.get(key);
        if (!acc) {
          acc = emptyAcc();
          windowAccs.set(key, acc);
        }
        merge(acc, a);
      }
    }

    const edgeAccs = new Map<string, Acc>();
    const undeclared: UndeclaredLive[] = [];
    for (const [key, flow] of this.flows) {
      const acc = windowAccs.get(`f:${key}`);
      const edge = system ? matchEdge(system, flow) : undefined;
      if (edge) {
        const k = edgeKey(edge.index);
        const into = edgeAccs.get(k) ?? emptyAcc();
        if (acc) merge(into, acc);
        edgeAccs.set(k, into);
      } else if (acc && acc.count) {
        undeclared.push({ from: flow.from, to: flow.to, protocol: flow.protocol, stats: stats(acc, windowSec) });
      }
    }
    const edges: Record<string, LiveStats> = {};
    for (const edge of system?.edges ?? []) {
      const acc = edgeAccs.get(edgeKey(edge.index));
      edges[edgeKey(edge.index)] = acc ? stats(acc, windowSec) : { ...EMPTY_STATS };
    }

    const routes: Record<string, Record<string, LiveStats>> = {};
    for (const [key, acc] of windowAccs) {
      if (!key.startsWith("r:") || !acc.count) continue;
      const [node, route] = key.slice(2).split("\u0000") as [string, string];
      (routes[node] ??= {})[route] = stats(acc, windowSec);
    }

    const healthPoint = this.healthAt(at);
    const nodes: Record<string, NodeLive> = {};
    for (const node of system?.nodes ?? []) {
      const h = healthPoint?.nodes[node.id];
      const external = node.manifest.category === "external";
      // A third party sends no telemetry of its own: what it served is the sum of the calls made to it.
      let inboundAcc = windowAccs.get(nodeKey(node.id));
      if (external) {
        inboundAcc = undefined;
        for (const edge of system?.edges ?? []) {
          if (edge.to !== node.id) continue;
          const acc = edgeAccs.get(edgeKey(edge.index));
          if (!acc) continue;
          inboundAcc ??= emptyAcc();
          merge(inboundAcc, acc);
        }
        if (inboundAcc?.rejected) {
          // Calls a caller's circuit breaker refused never reached it: they stay on the edge, not here.
          inboundAcc.count -= inboundAcc.rejected;
          inboundAcc.errors -= inboundAcc.rejected;
          inboundAcc.rejected = 0;
          if (!inboundAcc.count) inboundAcc = undefined;
        }
      }
      const serves = external || node.type === "fastapi-service" || node.type === "websocket-service" || node.type === "worker" || node.type === "nginx";
      const inbound = serves ? (inboundAcc ? stats(inboundAcc, windowSec) : { ...EMPTY_STATS }) : undefined;
      const unmanaged = external && node.config.mode === "real";
      nodes[node.id] = {
        health: unmanaged ? healthFromCalls(inbound!) : (h?.health ?? (this.running ? "starting" : "unknown")),
        replicas: unmanaged
          ? { running: 0, healthy: 0, desired: 0 }
          : { running: h?.running ?? 0, healthy: h?.healthy ?? 0, desired: Number(node.config.replicas ?? 1) },
        restarts: this.restarts.filter((r) => r.node === node.id && r.at <= at).length,
        inbound,
        queues: this.queuesAt(node.id, at),
        lag: this.lagAt(node.id, at),
        gauges: this.gaugesAt(node.id, at),
      };
    }

    const sinceTelemetry = this.lastTelemetryAt === undefined ? Infinity : at - this.lastTelemetryAt;
    const telemetry: LiveSnapshot["telemetry"] = !this.running
      ? "off"
      : this.lastTelemetryAt === undefined
        ? "waiting"
        : sinceTelemetry < 15_000
          ? "flowing"
          : "silent";

    return {
      at,
      windowSec: windowSec,
      live,
      sessionStart: this.sessionStart,
      telemetry,
      lastTelemetryAt: this.lastTelemetryAt,
      nodes,
      edges,
      routes,
      undeclared,
      timeline: this.timeline(Math.max(at, Date.now())),
      ...(live && this.faults.length
        ? {
            faults: this.faults.map((f) => {
              const edge = f.from && f.to ? system?.edges.find((e) => e.from === f.from && e.to === f.to) : undefined;
              return edge ? { ...f, edge: edgeKey(edge.index) } : f;
            }),
          }
        : {}),
    };
  }

  /** Requests per second across every block since the session started, at most 300 points. */
  timeline(until = Date.now()): TimelinePoint[] {
    const first = Math.max(Math.floor(this.sessionStart / 1000), Math.floor(until / 1000) - this.retentionSec);
    const last = Math.floor(until / 1000) - 1;
    const seconds = Math.max(0, last - first + 1);
    const step = Math.max(1, Math.ceil(seconds / 300));
    const out: TimelinePoint[] = [];
    for (let s = first; s <= last; s += step) {
      let count = 0;
      let errors = 0;
      for (let t = s; t < s + step && t <= last; t++) {
        for (const [key, a] of this.buckets.get(t) ?? []) {
          if (!key.startsWith("n:")) continue;
          count += a.count;
          errors += a.errors;
        }
      }
      out.push({ at: s * 1000, rate: count / step, errors: errors / step });
    }
    return out;
  }

  /** Summaries of traces that changed since the last call. */
  drainTraces(): TraceSummary[] {
    const out: TraceSummary[] = [];
    for (const [traceId, record] of this.traces) {
      if (!record.dirty) continue;
      record.dirty = false;
      out.push(this.summarize(traceId, record));
    }
    return out;
  }

  summaries(): TraceSummary[] {
    return [...this.traces].map(([id, r]) => this.summarize(id, r));
  }

  private summarize(traceId: string, record: TraceRecord): TraceSummary {
    const ids = new Set(record.spans.map((s) => s.spanId));
    const root = record.spans.find((s) => !s.parentSpanId || !ids.has(s.parentSpanId)) ?? record.spans[0]!;
    const start = Math.min(...record.spans.map((s) => s.start));
    const end = Math.max(...record.spans.map((s) => s.start + s.durationMs));
    return {
      traceId,
      name: root.name,
      node: root.node,
      start,
      durationMs: end - start,
      spanCount: record.spans.length,
      errorCount: record.spans.filter((s) => s.error).length,
      nodes: [...new Set(record.spans.map((s) => s.node))],
    };
  }

  /** Every span of a trace, in start order, each annotated with the diagram hop it represents. */
  trace(traceId: string): TraceSpan[] | undefined {
    const record = this.traces.get(traceId);
    if (!record) return undefined;
    const byId = new Map(record.spans.map((s) => [s.spanId, s]));
    return [...record.spans]
      .sort((a, b) => a.start - b.start)
      .map((span) => ({ ...span, hop: this.hopOf(span, byId) }));
  }

  private hopOf(span: TraceSpan, byId: Map<string, TraceSpan>): TraceSpan["hop"] {
    let flow: Flow | undefined;
    if (span.kind === "server") {
      const parent = span.parentSpanId ? byId.get(span.parentSpanId) : undefined;
      if (!parent || parent.node === span.node || (parent.kind === "client" && parent.peer === span.node)) return undefined;
      flow = { from: parent.node, to: span.node, protocol: "http" };
    } else if (span.peer && span.peer !== span.node && (span.kind === "client" || span.kind === "producer" || span.kind === "consumer")) {
      const protocol = protocolOfAttributes(span.attributes);
      if (!protocol) return undefined;
      const channel = String(span.attributes["messaging.destination.name"] ?? "") || undefined;
      flow =
        isMessaging(protocol)
          ? { from: span.node, to: span.peer, protocol, mode: span.kind === "consumer" ? "consume" : "publish", channel }
          : { from: span.node, to: span.peer, protocol };
    }
    if (!flow) return undefined;
    const edge = this.system ? matchEdge(this.system, flow) : undefined;
    // Consumers pull from the broker: data flows broker -> consumer.
    const [from, to] = flow.mode === "consume" ? [flow.to, flow.from] : [flow.from, flow.to];
    return { from, to, edge: edge ? edgeKey(edge.index) : undefined };
  }

  drainLogs(): LogEntry[] {
    const out = this.newLogs;
    this.newLogs = [];
    return out;
  }

  drainEvents(): LiveEvent[] {
    const out = this.newEvents;
    this.newEvents = [];
    return out;
  }

  recentLogs(): LogEntry[] {
    return [...this.logs];
  }

  recentEvents(): LiveEvent[] {
    return [...this.events];
  }
}

/** Health of something Covise does not run, judged only by how calls to it went. */
function healthFromCalls(inbound: LiveStats): NodeHealth {
  // Calls our own breaker refused never reached them, so they say nothing about their health.
  const rejected = inbound.rejected ?? 0;
  const made = inbound.count - rejected;
  if (!made) return "unknown";
  const errorRate = (inbound.errors - rejected) / made;
  if (errorRate >= 0.5) return "down";
  if (errorRate >= 0.05) return "degraded";
  return "up";
}
