/**
 * Live view data shared by the extension host and the webview.
 * The host aggregates raw telemetry; the webview only ever sees these shapes.
 */

export interface LiveStats {
  count: number;
  errors: number;
  /** Requests or messages per second over the window. */
  rate: number;
  /** errors / count, 0..1. */
  errorRate: number;
  p50: number;
  p95: number;
  p99: number;
  /**
   * Calls refused by the caller's own circuit breaker without reaching the target. Counted in
   * count and errors (the connection is failing), never in latency: they took no time.
   */
  rejected?: number;
}

export type NodeHealth = "up" | "starting" | "degraded" | "down" | "unknown";

export interface QueueGauge {
  name: string;
  ready: number;
  unacked: number;
  consumers: number;
  /** Messages waiting in <name>.dlq. */
  dead: number;
}

export interface LagGauge {
  group: string;
  topic: string;
  lag: number;
  /** Records in <topic>.dlt. */
  dead: number;
}

export type Level = "ok" | "warn" | "error";

export interface Gauge {
  label: string;
  value: string;
  level?: Level;
  hint?: string;
}

export interface NodeLive {
  health: NodeHealth;
  replicas: { running: number; healthy: number; desired: number };
  /** Restarts seen during this session. */
  restarts: number;
  /** Requests served (HTTP) or messages processed (consumers) on this node. */
  inbound?: LiveStats;
  queues?: QueueGauge[];
  lag?: LagGauge[];
  gauges?: Gauge[];
}

export interface UndeclaredLive {
  from: string;
  to: string;
  protocol: string;
  stats: LiveStats;
}

/**
 * off: the system is not running. waiting: running, nothing received yet.
 * flowing: telemetry arrived recently. silent: running, but nothing for a while.
 */
export type TelemetryStatus = "off" | "waiting" | "flowing" | "silent";

export interface TimelinePoint {
  at: number;
  rate: number;
  errors: number;
}

export interface LiveSnapshot {
  at: number;
  windowSec: number;
  /** False while the user is looking at a past moment. */
  live: boolean;
  sessionStart: number;
  telemetry: TelemetryStatus;
  lastTelemetryAt?: number;
  nodes: Record<string, NodeLive>;
  /** Keyed by edgeKey(index) of the current document. */
  edges: Record<string, LiveStats>;
  /** HTTP server traffic per block and route ("GET /items/{item_id}"), routes with traffic only. */
  routes?: Record<string, Record<string, LiveStats>>;
  undeclared: UndeclaredLive[];
  timeline: TimelinePoint[];
  /** Faults injected on purpose and still in effect (live only). */
  faults?: FaultLive[];
}

export type SpanKindName = "server" | "client" | "producer" | "consumer" | "internal";

export interface TraceSpan {
  spanId: string;
  parentSpanId?: string;
  node: string;
  name: string;
  kind: SpanKindName;
  start: number;
  durationMs: number;
  error: boolean;
  statusMessage?: string;
  /** The block this span talks to, when it talks to one. */
  peer?: string;
  /** The hop between two blocks this span represents, in data-flow direction, and its diagram edge. */
  hop?: { from: string; to: string; edge?: string };
  attributes: Record<string, string | number | boolean>;
  events?: { name: string; at: number; attributes?: Record<string, string | number | boolean> }[];
}

export interface TraceSummary {
  traceId: string;
  name: string;
  node: string;
  start: number;
  durationMs: number;
  spanCount: number;
  errorCount: number;
  nodes: string[];
}

export type LogLevel = "debug" | "info" | "warning" | "error";

export interface LogEntry {
  id: number;
  at: number;
  node: string;
  /** Container name suffix: api-2, worker-migrate-1. */
  instance: string;
  level: LogLevel;
  message: string;
  traceId?: string;
  requestId?: string;
  fields?: Record<string, unknown>;
}

export type LiveEventKind = "down" | "up" | "restart" | "unhealthy" | "error-spike" | "undeclared" | "dead-letter" | "telemetry" | "fault";

/** Faults chaos testing can inject: on a block (crash one replica, stop, pause) or a connection (latency, loss). */
export type FaultKind = "crash" | "stop" | "pause" | "latency" | "loss";

/** A fault injected on purpose, as the live view shows it. */
export interface FaultLive {
  id: string;
  kind: FaultKind;
  /** The block, for crash, stop and pause. */
  node?: string;
  /** The connection's ends, for latency and loss. */
  from?: string;
  to?: string;
  /** edgeKey of the connection on the current diagram, when it is there. */
  edge?: string;
  /** "api → db: +200 ms latency" */
  summary: string;
  startedAt: number;
  expiresAt: number;
}

/** Where injected faults are recorded, so every tool sees and can revert them. */
export const CHAOS_FILE = ".covise/chaos.json";

export interface LiveEvent {
  id: number;
  at: number;
  kind: LiveEventKind;
  severity: "info" | "warning" | "error";
  node?: string;
  message: string;
  traceId?: string;
}

export const EMPTY_STATS: LiveStats = { count: 0, errors: 0, rate: 0, errorRate: 0, p50: 0, p95: 0, p99: 0 };

export function formatRate(rate: number): string {
  if (rate === 0) return "0/s";
  if (rate < 0.1) return "<0.1/s";
  if (rate < 10) return `${rate.toFixed(1)}/s`;
  if (rate < 1000) return `${Math.round(rate)}/s`;
  return `${(rate / 1000).toFixed(1)}k/s`;
}

export function formatMs(ms: number): string {
  if (ms < 1) return `${ms.toFixed(2)}ms`;
  if (ms < 10) return `${ms.toFixed(1)}ms`;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
}
