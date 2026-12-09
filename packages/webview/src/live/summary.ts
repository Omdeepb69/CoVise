import { formatMs, formatRate, type FaultLive, type Level, type LiveSnapshot, type LiveStats, type NodeHealth, type NodeLive } from "@covise/core";


export interface Metric {
  label: string;
  value: string;
  level?: Level;
}

/** What a fault does, in a few words for a badge: "+200 ms latency", "paused". */
export function faultBadge(f: FaultLive): string {
  if (f.kind === "crash") return "crashed";
  if (f.kind === "stop") return "stopped";
  if (f.kind === "pause") return "paused";
  return f.summary.slice(f.summary.indexOf(": ") + 2).replace(" of packets lost", " loss");
}

/** Seconds a fault has left, as of the snapshot. */
export function faultLeft(f: FaultLive, at: number): string {
  return `${Math.max(0, Math.ceil((f.expiresAt - at) / 1000))} s left`;
}

export const HEALTH_LABEL: Record<NodeHealth, string> = {
  up: "Healthy",
  starting: "Starting",
  degraded: "Degraded",
  down: "Down",
  unknown: "Unknown",
};

/** Whether live overlays should be drawn: the system runs, or the user is looking back at a run. */
export function isLive(snapshot: LiveSnapshot | null): snapshot is LiveSnapshot {
  return !!snapshot && (snapshot.telemetry !== "off" || !snapshot.live);
}

export function errorLevel(stats: LiveStats): Level {
  if (stats.errorRate >= 0.05 && stats.errors >= 2) return "error";
  if (stats.errors > 0) return "warn";
  return "ok";
}

export function percent(ratio: number): string {
  if (ratio === 0) return "0%";
  if (ratio < 0.001) return "<0.1%";
  if (ratio < 0.1) return `${(ratio * 100).toFixed(1)}%`;
  return `${Math.round(ratio * 100)}%`;
}

/** The two or three numbers that matter most for a block, for the block's face on the canvas. */
export function nodeMetrics(type: string, live: NodeLive): Metric[] {
  const out: Metric[] = [];
  if (live.inbound) {
    const s = live.inbound;
    out.push({ label: type === "worker" ? "handled" : type === "external-api" ? "calls" : "in", value: formatRate(s.rate) });
    if (s.count) out.push({ label: "p95", value: formatMs(s.p95) });
    if (s.errors) out.push({ label: "err", value: percent(s.errorRate), level: errorLevel(s) });
  }
  if (live.queues) {
    const ready = live.queues.reduce((a, q) => a + q.ready, 0);
    const dead = live.queues.reduce((a, q) => a + q.dead, 0);
    out.push({ label: "ready", value: String(ready), level: ready > 1000 ? "error" : ready > 100 ? "warn" : "ok" });
    const unacked = live.queues.reduce((a, q) => a + q.unacked, 0);
    if (unacked) out.push({ label: "in flight", value: String(unacked) });
    if (dead) out.push({ label: "dead", value: String(dead), level: "error" });
  }
  if (live.lag) {
    const lag = live.lag.reduce((a, l) => a + l.lag, 0);
    const dead = live.lag.reduce((a, l) => a + l.dead, 0);
    out.push({ label: "lag", value: String(lag), level: lag > 1000 ? "error" : lag > 100 ? "warn" : "ok" });
    if (dead) out.push({ label: "dead", value: String(dead), level: "error" });
  }
  for (const g of live.gauges ?? []) {
    if (out.length >= 3) break;
    if (g.label === "Keys") continue;
    out.push({ label: g.label === "Connections" ? "conn" : g.label === "Hit ratio" ? "hit" : g.label.toLowerCase(), value: g.value.replace(/ \/ /, "/"), level: g.level });
  }
  return out.slice(0, 3);
}

export function edgeMetrics(stats: LiveStats): string {
  if (!stats.count) return "idle";
  const parts = [formatRate(stats.rate), formatMs(stats.p95)];
  if (stats.errors) parts.push(`${percent(stats.errorRate)} err`);
  return parts.join(" · ");
}

/** Stroke width for a traffic rate: log scale so 1/s and 1000/s both read. */
export function strokeFor(rate: number): number {
  if (rate <= 0) return 1.5;
  return Math.min(4.5, 1.75 + Math.log10(1 + rate) * 1.1);
}

export function dotsFor(rate: number): number {
  if (rate <= 0) return 0;
  if (rate < 2) return 1;
  if (rate < 20) return 2;
  return 3;
}


