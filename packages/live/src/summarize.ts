import { edgeKey, type LiveSnapshot, type LiveStats, type NormalizedSystem, type TraceSpan, type TraceSummary } from "@covise/core";

const r = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;

function stats(s: LiveStats | undefined) {
  if (!s || s.count === 0) return undefined;
  return {
    count: s.count,
    rate_per_s: r(s.rate, 2),
    p50_ms: r(s.p50),
    p95_ms: r(s.p95),
    p99_ms: r(s.p99),
    error_rate: r(s.errorRate, 3),
    ...(s.rejected ? { refused_by_circuit_breaker: s.rejected } : {}),
  };
}

/** The live snapshot without its timeline, rounded, with connections named by their ends. */
export function metrics(snapshot: LiveSnapshot, system: NormalizedSystem, node?: string) {
  const nodes = Object.entries(snapshot.nodes)
    .filter(([id]) => !node || id === node)
    .map(([id, n]) => ({
      id,
      health: n.health,
      replicas: `${n.replicas.healthy}/${n.replicas.desired} healthy`,
      ...(n.restarts ? { restarts: n.restarts } : {}),
      ...(stats(n.inbound) ? { inbound: stats(n.inbound) } : {}),
      ...(n.queues?.length ? { queues: n.queues } : {}),
      ...(n.lag?.length ? { kafka_lag: n.lag } : {}),
      ...(n.gauges?.length ? { gauges: n.gauges.map((g) => ({ [g.label]: g.value, ...(g.level && g.level !== "ok" ? { level: g.level } : {}) })) } : {}),
    }));
  const connections = system.edges
    .filter((e) => !node || e.from === node || e.to === node)
    .map((e) => ({ from: e.from, to: e.to, protocol: e.protocol, ...(stats(snapshot.edges[edgeKey(e.index)]) ?? { idle: true }) }));
  return {
    telemetry: snapshot.telemetry,
    window_s: snapshot.windowSec,
    ...(snapshot.faults?.length ? { faults_in_effect: snapshot.faults.map((f) => ({ id: f.id, what: f.summary, seconds_left: Math.max(0, Math.round((f.expiresAt - snapshot.at) / 1000)) })) } : {}),
    nodes,
    connections,
    ...(snapshot.undeclared.length
      ? { not_on_diagram: snapshot.undeclared.map((u) => ({ from: u.from, to: u.to, protocol: u.protocol, ...stats(u.stats) })) }
      : {}),
  };
}

interface Timed {
  span: TraceSpan;
  selfMs: number;
  depth: number;
}

/** Time a span spent itself: its duration minus the union of its children's (clipped to it). */
function selfTimes(spans: TraceSpan[]): Timed[] {
  const byParent = new Map<string, TraceSpan[]>();
  const ids = new Set(spans.map((s) => s.spanId));
  for (const s of spans) {
    if (!s.parentSpanId || !ids.has(s.parentSpanId)) continue;
    const list = byParent.get(s.parentSpanId) ?? [];
    list.push(s);
    byParent.set(s.parentSpanId, list);
  }
  const out: Timed[] = [];
  const visit = (s: TraceSpan, depth: number) => {
    const end = s.start + s.durationMs;
    const intervals = (byParent.get(s.spanId) ?? [])
      .map((c) => [Math.max(s.start, c.start), Math.min(end, c.start + c.durationMs)] as const)
      .filter(([a, b]) => b > a)
      .sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let cursor = -Infinity;
    for (const [a, b] of intervals) {
      const from = Math.max(a, cursor);
      if (b > from) covered += b - from;
      cursor = Math.max(cursor, b);
    }
    out.push({ span: s, selfMs: Math.max(0, s.durationMs - covered), depth });
    for (const c of (byParent.get(s.spanId) ?? []).sort((a, b) => a.start - b.start)) visit(c, depth + 1);
  };
  for (const root of spans.filter((s) => !s.parentSpanId || !ids.has(s.parentSpanId)).sort((a, b) => a.start - b.start)) visit(root, 0);
  return out;
}

/** One trace as an indented list, capped: the agent needs the shape, not every span. */
export function formatTrace(traceId: string, spans: TraceSpan[], limit = 60) {
  const timed = selfTimes(spans);
  const start = Math.min(...spans.map((s) => s.start));
  return {
    trace_id: traceId,
    duration_ms: r(Math.max(...spans.map((s) => s.start + s.durationMs)) - start),
    span_count: spans.length,
    spans: timed.slice(0, limit).map(({ span: s, selfMs, depth }) => ({
      at_ms: r(s.start - start),
      depth,
      node: s.node,
      name: s.name,
      kind: s.kind,
      ...(s.hop ? { hop: `${s.hop.from} -> ${s.hop.to}` } : s.peer ? { peer: s.peer } : {}),
      duration_ms: r(s.durationMs),
      self_ms: r(selfMs),
      ...(s.error ? { error: s.statusMessage || true } : {}),
    })),
    ...(timed.length > limit ? { omitted_spans: timed.length - limit } : {}),
  };
}

export interface Finding {
  where: string;
  kind: "latency" | "errors" | "saturation" | "backlog" | "health";
  summary: string;
  evidence: Record<string, unknown>;
  trace_ids?: string[];
}

/**
 * What limits the system now, from evidence: where the slowest recent requests spend their
 * own time (span self time, attributed to a block or to the connection it waits on), plus
 * failing connections, saturated pools, growing backlogs and unhealthy blocks.
 */
export function explainBottleneck(
  snapshot: LiveSnapshot,
  system: NormalizedSystem,
  summaries: TraceSummary[],
  traces: Map<string, TraceSpan[]>,
): { verdict: string; findings: Finding[]; based_on: Record<string, unknown> } {
  const requests = summaries.filter((t) => t.spanCount > 1);
  const findings: Finding[] = [];

  for (const [id, n] of Object.entries(snapshot.nodes)) {
    if (n.health === "down" || n.health === "degraded") {
      findings.push({ where: id, kind: "health", summary: `${id} is ${n.health}: ${n.replicas.healthy} of ${n.replicas.desired} replicas healthy.`, evidence: { replicas: n.replicas, restarts: n.restarts } });
    }
    for (const g of n.gauges ?? []) {
      if (g.level === "warn" || g.level === "error") findings.push({ where: id, kind: "saturation", summary: `${id}: ${g.label} at ${g.value}${g.hint ? ` (${g.hint})` : ""}.`, evidence: { gauge: g } });
    }
    for (const q of n.queues ?? []) {
      if (q.ready >= 100 || q.dead > 0) findings.push({ where: `${id} queue ${q.name}`, kind: "backlog", summary: `Queue ${q.name}: ${q.ready} waiting, ${q.consumers} consumers, ${q.dead} dead-lettered.`, evidence: { ...q } });
    }
    for (const l of n.lag ?? []) {
      if (l.lag >= 100 || l.dead > 0) findings.push({ where: `${id} topic ${l.topic}`, kind: "backlog", summary: `Group ${l.group} is ${l.lag} records behind on ${l.topic}${l.dead ? `, ${l.dead} dead-lettered` : ""}.`, evidence: { ...l } });
    }
  }
  for (const e of system.edges) {
    const s = snapshot.edges[edgeKey(e.index)];
    if (!s || s.count < 5) continue;
    if (s.errorRate >= 0.05) {
      findings.push({
        where: `${e.from} -> ${e.to}`,
        kind: "errors",
        summary: `${Math.round(s.errorRate * 100)}% of ${e.from}'s calls to ${e.to} fail${s.rejected ? ` (${s.rejected} refused by its circuit breaker)` : ""}.`,
        evidence: { count: s.count, errors: s.errors, ...(s.rejected ? { refused_by_circuit_breaker: s.rejected } : {}) },
      });
    }
  }

  // Where the slowest requests spend their own time.
  const slowest = [...requests].sort((a, b) => b.durationMs - a.durationMs).slice(0, 20);
  const share = new Map<string, { ms: number; traces: Set<string>; spans: number }>();
  let total = 0;
  for (const t of slowest) {
    const spans = traces.get(t.traceId);
    if (!spans?.length) continue;
    for (const { span, selfMs } of selfTimes(spans)) {
      if (span.kind === "consumer" || span.kind === "producer") continue; // asynchronous: not on the request's path
      const key = span.hop && (span.kind === "client" || span.kind === "internal") ? `${span.hop.from} -> ${span.hop.to}` : span.node;
      const entry = share.get(key) ?? { ms: 0, traces: new Set<string>(), spans: 0 };
      entry.ms += selfMs;
      entry.spans += 1;
      entry.traces.add(t.traceId);
      share.set(key, entry);
      total += selfMs;
    }
  }
  const ranked = [...share.entries()].sort((a, b) => b[1].ms - a[1].ms);
  const latency: Finding[] = ranked
    .filter(([, v]) => total > 0 && v.ms / total >= 0.15)
    .slice(0, 3)
    .map(([key, v]) => {
      const pct = Math.round((v.ms / total) * 100);
      const waiting = key.includes(" -> ");
      return {
        where: key,
        kind: "latency" as const,
        summary: waiting
          ? `${pct}% of the time in the slowest requests is spent waiting on ${key.split(" -> ")[1]} (${key}).`
          : `${pct}% of the time in the slowest requests is spent inside ${key} itself.`,
        evidence: { share_of_time: r(v.ms / total, 2), avg_ms_per_request: r(v.ms / v.traces.size), requests: v.traces.size },
        trace_ids: [...v.traces].slice(0, 3),
      };
    });

  const order: Finding["kind"][] = ["health", "errors", "saturation", "backlog", "latency"];
  const rest = findings.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  // Broken first (down blocks, failing connections), then the main time sink, then pressure.
  const broken = rest.filter((f) => f.kind === "health" || f.kind === "errors");
  const pressure = rest.filter((f) => f.kind === "saturation" || f.kind === "backlog");
  const all = [...broken, ...latency.slice(0, 1), ...pressure, ...latency.slice(1)];
  const based_on = { requests_seen: requests.length, slowest_analysed: slowest.length, telemetry: snapshot.telemetry };
  if (requests.length < 10 && !rest.length) {
    return {
      verdict: `Not enough traffic to tell (${requests.length} requests traced). Send some requests through the system and ask again.`,
      findings: latency,
      based_on,
    };
  }
  const top = all[0];
  return { verdict: top ? top.summary : "Nothing stands out: no slow hop, failing connection, saturated pool or backlog.", findings: all, based_on };
}
