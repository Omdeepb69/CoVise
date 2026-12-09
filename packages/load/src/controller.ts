/** What one step measured, from the generator's side: what clients would see. */
export interface StepResult {
  /** Requests per second asked for. */
  rate: number;
  /** Requests per second that completed, over the measured part. */
  achieved: number;
  count: number;
  p50: number;
  p95: number;
  p99: number;
  /** Share of requests that failed (status >= 400 or no response), 0..1. */
  errorRate: number;
  /** 429 answers: a rate limit, most often the gateway's per-client limit. */
  rateLimited: number;
  serverErrors: number;
  clientErrors: number;
  /** Timeouts and refused connections. */
  noResponse: number;
  /**
   * Requests the generator could not send at their time: every connection it may use was busy.
   * The system's fault when it is slow; the generator's only when it is out of CPU itself.
   */
  dropped: number;
  /** The generator used nearly all the CPU it may use during the step. */
  generatorSaturated?: boolean;
  /** Requests the generator may have in flight at once. */
  maxInFlight?: number;
  /** Per request, when the mix has several. */
  byRequest?: Record<string, { count: number; p50: number; p95: number; p99: number; errorRate: number }>;
  measureSeconds: number;
  /** Queues or topics whose backlog grew during the step: consumers falling behind. */
  backlogGrowing?: string[];
}

export interface Limits {
  /** p95 latency above this fails a step. */
  p95Ms: number;
  /** Error share above this fails a step, 0..1. */
  errorRate: number;
}

export type Reason = "rate-limited" | "errors" | "latency" | "throughput" | "backlog" | "generator";

export interface Verdict {
  ok: boolean;
  reasons: Reason[];
  /** One sentence per reason, with the numbers. */
  why: string[];
}

const pct = (x: number) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;

/** Whether the system sustained a step, and if not, every way it did not. */
export function judge(s: StepResult, limits: Limits): Verdict {
  const reasons: Reason[] = [];
  const why: string[] = [];
  const asked = s.rate * s.measureSeconds;
  const dropped = s.dropped > Math.max(2, asked * 0.01);
  // Drops while the system answered within the limits: the generator's cap on requests in
  // flight (rate × latency above it) or its CPU ran out, not the system.
  const withinLimits = s.p95 <= limits.p95Ms && s.errorRate <= limits.errorRate;
  if (dropped && (s.generatorSaturated || withinLimits)) {
    reasons.push("generator");
    why.push(
      s.generatorSaturated
        ? `the load generator ran out of CPU and could not send ${s.dropped} of ${Math.round(asked)} requests: this step says nothing about the system`
        : `the load generator could not send ${s.dropped} of ${Math.round(asked)} requests: all ${s.maxInFlight ?? "its"} requests it may have in flight were waiting, though the system answered within the limits. This step says nothing about the system`,
    );
  }
  if (s.count && s.rateLimited / s.count > 0.01) {
    reasons.push("rate-limited");
    why.push(`${pct(s.rateLimited / s.count)} of requests were refused with 429 (rate limited)`);
  }
  if (s.errorRate > limits.errorRate) {
    reasons.push("errors");
    const parts = [s.serverErrors && `${s.serverErrors} server errors`, s.noResponse && `${s.noResponse} timeouts or refused connections`, s.clientErrors && `${s.clientErrors} other 4xx`].filter(Boolean);
    why.push(`${pct(s.errorRate)} of requests failed (limit ${pct(limits.errorRate)})${parts.length ? `: ${parts.join(", ")}` : ""}`);
  }
  if (s.p95 > limits.p95Ms) {
    reasons.push("latency");
    why.push(`p95 was ${Math.round(s.p95)} ms (limit ${limits.p95Ms} ms)`);
  }
  // A dropped request never left the generator: don't also count it as the system's shortfall.
  if (!reasons.includes("generator") && (s.achieved < s.rate * 0.9 || dropped)) {
    reasons.push("throughput");
    why.push(
      dropped
        ? `${s.dropped} of ${Math.round(asked)} requests could not even be sent: every connection was still waiting on the system`
        : `only ${s.achieved.toFixed(0)} of ${s.rate} requests per second completed`,
    );
  }
  if (s.backlogGrowing?.length) {
    reasons.push("backlog");
    why.push(`the backlog of ${s.backlogGrowing.join(", ")} kept growing: consumers are falling behind`);
  }
  return { ok: reasons.length === 0, reasons, why };
}

export interface BenchmarkOptions {
  /** First step, requests per second. */
  start: number;
  /** Never ask for more than this. */
  max: number;
  /** Each step asks for this many times the last one, until a step fails. */
  growth: number;
  /** After the first failure, this many steps halve the gap between the last pass and the failure. */
  refine: number;
  limits: Limits;
  runStep: (rate: number) => Promise<StepResult>;
  onStep?: (step: Step, index: number) => void;
  /** Checked between steps; true stops the benchmark. */
  cancelled?: () => boolean;
}

export interface Step {
  rate: number;
  result: StepResult;
  verdict: Verdict;
}

export interface BenchmarkResult {
  steps: Step[];
  /** The highest rate sustained within the limits, as completed requests per second; 0 when none was. */
  sustained: number;
  /** The first failing step, which says what gave out. */
  breaking?: Step;
  /** How the benchmark ended. */
  outcome: "found-limit" | "reached-max" | "generator-limited" | "cancelled" | "failed-at-start";
}

const roundRate = (n: number) => (n < 20 ? Math.max(1, Math.round(n)) : n < 200 ? Math.round(n / 5) * 5 : Math.round(n / 10) * 10);

/**
 * A staircase: steps at growing fixed rates until one fails the limits, then a few steps
 * between the last pass and that failure. The result is the highest sustained rate and the
 * step that broke it.
 */
export async function benchmark(o: BenchmarkOptions): Promise<BenchmarkResult> {
  const steps: Step[] = [];
  let pass: Step | undefined;
  let fail: Step | undefined;
  const run = async (rate: number): Promise<Step | undefined> => {
    if (o.cancelled?.()) return undefined;
    const result = await o.runStep(rate);
    const step = { rate, result, verdict: judge(result, o.limits) };
    steps.push(step);
    o.onStep?.(step, steps.length - 1);
    return step;
  };
  const finish = (outcome: BenchmarkResult["outcome"]): BenchmarkResult => ({
    steps,
    sustained: pass ? pass.result.achieved : 0,
    ...(fail ? { breaking: fail } : {}),
    outcome,
  });

  let rate = Math.min(o.start, o.max);
  for (;;) {
    const step = await run(rate);
    if (!step) return finish("cancelled");
    if (step.verdict.reasons.includes("generator")) {
      fail = step;
      return finish("generator-limited");
    }
    if (!step.verdict.ok) {
      fail = step;
      break;
    }
    pass = step;
    if (rate >= o.max) return finish("reached-max");
    rate = Math.min(o.max, Math.max(rate + 1, roundRate(rate * o.growth)));
  }
  if (!pass) return finish("failed-at-start");

  for (let i = 0; i < o.refine; i++) {
    const mid = roundRate((pass.rate + fail.rate) / 2);
    if (mid <= pass.rate || mid >= fail.rate) break;
    const step = await run(mid);
    if (!step) return finish("cancelled");
    if (step.verdict.reasons.includes("generator")) {
      fail = step;
      return finish("generator-limited");
    }
    if (step.verdict.ok) pass = step;
    else fail = step;
  }
  return finish("found-limit");
}
