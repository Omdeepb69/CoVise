import type { StepResult } from "./controller.js";

interface Metric {
  type?: string;
  values?: Record<string, number>;
}

/** Per-request figures, present when the mix has several requests. */
function byRequest(metrics: Record<string, Metric>, names: unknown): Pick<StepResult, "byRequest"> {
  const out: NonNullable<StepResult["byRequest"]> = {};
  if (!Array.isArray(names)) return {};
  for (const [key, metric] of Object.entries(metrics)) {
    const m = /^http_reqs\{scenario:measure,req:r(\d+)\}$/.exec(key);
    if (!m) continue;
    const name = names[Number(m[1])];
    if (typeof name !== "string") continue;
    const v = (metric: string, k: string) => metrics[`${metric}{scenario:measure,req:r${m[1]}}`]?.values?.[k] ?? 0;
    out[name] = { count: metric.values?.count ?? 0, p50: v("http_req_duration", "med"), p95: v("http_req_duration", "p(95)"), p99: v("http_req_duration", "p(99)"), errorRate: v("http_req_failed", "rate") };
  }
  return Object.keys(out).length ? { byRequest: out } : {};
}

/** The measured part of a step from k6's summary (handleSummary data). */
export function parseSummary(json: unknown, rate: number, measureSeconds: number): StepResult {
  const metrics = ((json as { metrics?: Record<string, Metric> })?.metrics ?? {}) as Record<string, Metric>;
  const v = (name: string, key: string) => metrics[name]?.values?.[key] ?? 0;
  const m = (name: string) => `${name}{scenario:measure}`;
  if (!metrics[m("http_reqs")] && !metrics[m("iterations")]) throw new Error("The load generator's summary has no measured requests.");
  const count = v(m("http_reqs"), "count");
  const failed = v(m("http_req_failed"), "rate");
  return {
    rate,
    achieved: count / measureSeconds,
    count,
    p50: v(m("http_req_duration"), "med"),
    p95: v(m("http_req_duration"), "p(95)"),
    p99: v(m("http_req_duration"), "p(99)"),
    errorRate: failed,
    rateLimited: v("covise_rate_limited", "count"),
    serverErrors: v("covise_server_errors", "count"),
    clientErrors: v("covise_client_errors", "count"),
    noResponse: v("covise_no_response", "count"),
    dropped: v(m("dropped_iterations"), "count"),
    measureSeconds,
    ...byRequest(metrics, (json as { covise_requests?: unknown })?.covise_requests),
  };
}
