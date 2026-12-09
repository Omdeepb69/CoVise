import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { explainBottleneck } from "@covise/live";
import type { LiveSnapshot, NormalizedSystem, TraceSpan, TraceSummary } from "@covise/core";
import { benchmark, judge, type BenchmarkResult, type Limits, type Step } from "../controller.js";
import { agrees, estimateCapacity, type CpuSample, type Estimate } from "../capacity.js";
import { CHALLENGE_WARMUP_SECONDS, checkRules, gradePhase, scoreOf, type Challenge, type Grade } from "../challenges.js";
import type { ChaosRunner, Fault } from "@covise/chaos";
import type { Scenario } from "../scenario.js";
import type { StepPlan } from "../script.js";
import { LoadRunner, LoadStopped, type MeasuredStep, type Resources } from "./runner.js";

/** Live data from whoever follows the stack: this process, VS Code, or an MCP server. */
export interface LiveSource {
  snapshot(): Promise<LiveSnapshot | undefined>;
  summaries(): Promise<TraceSummary[]>;
  trace(traceId: string): Promise<TraceSpan[] | undefined>;
}

export interface BenchmarkSettings {
  limits: Limits;
  start: number;
  max: number;
  growth: number;
  refine: number;
  warmupSeconds: number;
  measureSeconds: number;
  maxInFlight: number;
  timeoutSeconds: number;
}

export const DEFAULT_SETTINGS: BenchmarkSettings = {
  limits: { p95Ms: 500, errorRate: 0.01 },
  start: 25,
  max: 5000,
  growth: 1.6,
  refine: 2,
  // The live view averages over 10 s: a step shorter than warm-up + 10 s would mix in the step before.
  warmupSeconds: 5,
  measureSeconds: 12,
  maxInFlight: 200,
  timeoutSeconds: 5,
};

export interface LoadReport {
  kind: "benchmark" | "load";
  startedAt: string;
  finishedAt: string;
  target: string;
  requests: { name: string; weight: number }[];
  skipped: { name: string; reason: string }[];
  /** Same design and same mix give comparable results. */
  designHash: string;
  scenarioHash: string;
  settings: BenchmarkSettings;
  steps: (Step & { result: MeasuredStep })[];
  outcome: BenchmarkResult["outcome"] | "completed";
  /** Highest rate sustained within the limits (benchmark), or the rate completed (load). */
  sustained: number;
  breaking?: { rate: number; why: string[]; resources?: Resources };
  /** What the live view showed at the step that broke (or at the end of a load run). */
  bottleneck?: { verdict: string; findings: string[] };
  /** The last earlier benchmark with the same request mix. */
  previous?: { at: string; sustained: number; sameDesign: boolean };
  /**
   * What the design predicts, from route times measured at low load (a benchmark's first passing
   * step, or a short calibration load), and for a benchmark whether the measurement agrees.
   */
  estimate?: Estimate;
  agrees?: boolean;
  /** Why the run ended early when it was not stopped here. */
  stoppedBy?: string;
  /** Shown with every result: it was measured here, not in production. */
  caveat: string;
}

/** The calibration load of an estimate: light enough that nothing queues. */
/**
 * Route times are measured at a rate light enough for even a small design (or a gateway's burst).
 * At that rate a block uses a few percent of a core, too little to measure CPU reliably, so when
 * the first estimate shows room, CPU is measured again at up to cpuRate: never above cpuShare of
 * the capacity predicted so far.
 */
export const CALIBRATION = { rate: 5, seconds: 20, cpuRate: 25, cpuShare: 0.3 } as const;

export const CHALLENGES_DIR = ".covise/challenges";

export const RESULTS_DIR = ".covise/benchmarks";
const CAVEAT = "Measured on this machine, with the stack, the telemetry pipeline and the load generator sharing its CPU and memory. It compares designs; it does not predict production capacity.";

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * What makes two benchmarks comparable: the blocks, their settings and the connections. Not the
 * layout, labels or comments: dragging a block on the canvas does not change the design.
 */
export function designHash(system: NormalizedSystem): string {
  return hash(
    JSON.stringify({
      nodes: system.nodes.map((n) => [n.id, n.type, n.config]),
      edges: system.edges.map((e) => [e.from, e.to, e.protocol, e.config]),
    }),
  );
}

/** A 429 from a gateway is its per-client rate limit, which all generated load runs into. */
export function rateLimitHint(system: NormalizedSystem, target: string, why: string[]): string[] {
  const node = system.nodes.find((n) => n.id === target);
  if (node?.type !== "nginx" || !node.config.rateLimitEnabled || !why.some((w) => w.includes("429"))) return why;
  return [
    ...why,
    `${node.id} allows ${node.config.rateLimitRps} requests per second per client (burst ${node.config.rateLimitBurst}) and all generated load comes from one client: that is the limit measured. Raise or turn off its rate limit (rateLimitRps, rateLimitEnabled) to measure past it, or send load to a service directly`,
  ];
}

export function scenarioHash(s: Scenario): string {
  // What is sent, not what the analysis found about it: the same mix stays comparable.
  return hash(JSON.stringify({ target: s.target, requests: s.requests.map(({ served: _, ...r }) => r) }));
}

/** The last finished benchmark of this request mix, for before/after comparisons. */
export function previousBenchmark(root: string, scenario: string): LoadReport | undefined {
  const dir = join(root, RESULTS_DIR);
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().reverse();
  for (const f of files) {
    try {
      const r = JSON.parse(readFileSync(join(dir, f), "utf8")) as LoadReport;
      if (r.kind === "benchmark" && r.scenarioHash === scenario && r.outcome !== "cancelled") return r;
    } catch {
      /* skip unreadable */
    }
  }
  return undefined;
}

function save(root: string, report: LoadReport): string {
  const dir = join(root, RESULTS_DIR);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${report.startedAt.replace(/[:.]/g, "-")}-${report.kind}.json`);
  writeFileSync(`${file}.tmp`, JSON.stringify(report, null, 2));
  renameSync(`${file}.tmp`, file);
  return file;
}

export type SessionState = "idle" | "running" | "done" | "failed" | "cancelled";

/**
 * One load run at a time for one project: a benchmark (a staircase that finds the highest
 * sustained rate) or a plain load test (one rate for a while). Results are saved under
 * .covise/benchmarks and compared with the last benchmark of the same mix.
 */
export class LoadSession {
  state: SessionState = "idle";
  kind?: LoadReport["kind"] | "challenge";
  /** The last challenge graded, while running too (its finished phases). */
  grade?: Grade;
  steps: LoadReport["steps"] = [];
  report?: LoadReport;
  error?: string;
  /** The step running now, for progress. */
  current?: { rate: number; startedAt: number; seconds: number };
  private readonly runner: LoadRunner;
  private stop = false;

  constructor(
    readonly root: string,
    private readonly live?: () => Promise<LiveSource | undefined>,
  ) {
    this.runner = new LoadRunner(root);
  }

  get running(): boolean {
    return this.state === "running";
  }

  private async snapshot(): Promise<LiveSnapshot | undefined> {
    try {
      return await (await this.live?.())?.snapshot();
    } catch {
      return undefined;
    }
  }

  private async explain(system: NormalizedSystem): Promise<LoadReport["bottleneck"]> {
    try {
      const source = await this.live?.();
      const snapshot = await source?.snapshot();
      if (!source || !snapshot || snapshot.telemetry === "off") return undefined;
      const summaries = await source.summaries();
      const slowest = [...summaries].sort((a, b) => b.durationMs - a.durationMs).slice(0, 20);
      const traces = new Map<string, TraceSpan[]>();
      for (const t of slowest) {
        const spans = await source.trace(t.traceId);
        if (spans) traces.set(t.traceId, spans);
      }
      const e = explainBottleneck(snapshot, system, summaries, traces);
      return { verdict: e.verdict, findings: e.findings.map((f) => f.summary) };
    } catch {
      return undefined;
    }
  }

  /** CPU with no load running, or undefined if Docker cannot say. */
  private async idleCpu(): Promise<Resources | undefined> {
    return this.runner.idle().catch(() => undefined);
  }

  /** Container CPU measured during a step, for the estimate. */
  private async cpuSample(step: MeasuredStep, idle: Resources | undefined): Promise<CpuSample | undefined> {
    if (!step.resources || step.achieved <= 0) return undefined;
    const hostCores = await this.runner.cores().catch(() => undefined);
    return { rate: step.achieved, busy: step.resources, ...(idle ? { idle } : {}), ...(hostCores ? { hostCores } : {}) };
  }

  private async runStep(scenario: Scenario, plan: StepPlan, settings: BenchmarkSettings): Promise<MeasuredStep> {
    this.current = { rate: plan.rate, startedAt: Date.now(), seconds: plan.warmupSeconds + plan.measureSeconds };
    try {
      return await this.runner.step(scenario, { plan, snapshot: () => this.snapshot(), memoryMb: Math.max(256, Math.min(1024, settings.maxInFlight * 3)) });
    } finally {
      this.current = undefined;
    }
  }

  private begin(kind: LoadReport["kind"] | "challenge"): void {
    if (this.running) throw new Error("A load test is already running for this project. Stop it first.");
    this.state = "running";
    this.kind = kind;
    this.steps = [];
    this.report = undefined;
    this.grade = undefined;
    this.error = undefined;
    this.stop = false;
    this.runner.reset();
  }

  private finish(report: LoadReport): LoadReport {
    report.finishedAt = new Date().toISOString();
    this.report = report;
    this.state = report.outcome === "cancelled" ? "cancelled" : "done";
    save(this.root, report);
    return report;
  }

  private base(kind: LoadReport["kind"], scenario: Scenario, system: NormalizedSystem, settings: BenchmarkSettings): LoadReport {
    return {
      kind,
      startedAt: new Date().toISOString(),
      finishedAt: "",
      target: scenario.target,
      requests: scenario.requests.map((r) => ({ name: r.name, weight: r.weight })),
      skipped: scenario.skipped,
      designHash: designHash(system),
      scenarioHash: scenarioHash(scenario),
      settings,
      steps: this.steps,
      outcome: "completed",
      sustained: 0,
      caveat: CAVEAT,
    };
  }

  /** Find the highest rate the system sustains within the limits. */
  async benchmark(scenario: Scenario, system: NormalizedSystem, settings: BenchmarkSettings = DEFAULT_SETTINGS, onStep?: (s: Step) => void): Promise<LoadReport> {
    this.begin("benchmark");
    const report = this.base("benchmark", scenario, system, settings);
    const previous = previousBenchmark(this.root, report.scenarioHash);
    try {
      let breakingBottleneck: LoadReport["bottleneck"];
      let estimate: Estimate | undefined;
      const idle = await this.idleCpu();
      const result = await benchmark({
        ...settings,
        cancelled: () => this.stop,
        runStep: async (rate) => {
          const r = await this.runStep(scenario, { rate, warmupSeconds: settings.warmupSeconds, measureSeconds: settings.measureSeconds, maxInFlight: settings.maxInFlight, timeoutSeconds: settings.timeoutSeconds }, settings);
          // Read the live view right after the step, while its window still covers it.
          if (!judge(r, settings.limits).ok && !breakingBottleneck) breakingBottleneck = await this.explain(system);
          // The first step the system holds gives the route times at low load: predict from them.
          else if (!estimate) {
            const snap = await this.snapshot();
            if (snap) estimate = estimateCapacity(system, scenario, snap, undefined, await this.cpuSample(r, idle));
          }
          return r;
        },
        onStep: (s) => {
          this.steps.push(s as LoadReport["steps"][number]);
          onStep?.(s);
        },
      });
      report.outcome = result.outcome;
      report.sustained = Math.round(result.sustained);
      if (result.breaking) {
        const b = result.breaking as LoadReport["steps"][number];
        report.breaking = { rate: b.rate, why: rateLimitHint(system, scenario.target, b.verdict.why), ...(b.result.resources ? { resources: b.result.resources } : {}) };
      }
      if (breakingBottleneck) report.bottleneck = breakingBottleneck;
      if (estimate) {
        report.estimate = estimate;
        if (estimate.capacity !== undefined && result.outcome === "found-limit") report.agrees = agrees(estimate.capacity, report.sustained);
      }
      if (previous) report.previous = { at: previous.startedAt, sustained: previous.sustained, sameDesign: previous.designHash === report.designHash };
      return this.finish(report);
    } catch (e) {
      if (this.stop || e instanceof LoadStopped) {
        report.outcome = "cancelled";
        if (!this.stop) report.stoppedBy = (e as Error).message;
        return this.finish(report);
      }
      this.state = "failed";
      this.error = (e as Error).message;
      throw e;
    }
  }

  /** Send a fixed rate for a while, and watch what it does. */
  /**
   * Grades a challenge: each phase is one load step at the challenge's rate. A phase's fault goes in
   * when its measurement starts and is taken back when it ends, also when the run is stopped.
   */
  async challenge(c: Challenge, scenario: Scenario, system: NormalizedSystem, chaos: ChaosRunner): Promise<Grade> {
    this.begin("challenge");
    const grade: Grade = { challenge: c.id, title: c.title, startedAt: new Date().toISOString(), passed: false, score: { met: 0, of: 0 }, phases: [], rules: checkRules(c, system), outcome: "graded" };
    this.grade = grade;
    const settings = DEFAULT_SETTINGS;
    try {
      for (const phase of c.phases) {
        if (this.stop) throw new LoadStopped("Stopped.");
        let fault: Fault | undefined;
        let injecting: Promise<void> | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancelInjection: (() => void) | undefined;
        try {
          if (phase.fault) {
            const request = { ...phase.fault, seconds: Math.min(600, phase.seconds + 60) };
            injecting = new Promise<void>((done, fail) => {
              cancelInjection = done;
              timer = setTimeout(() => void chaos.inject(system, request).then((f) => ((fault = f), done()), fail), CHALLENGE_WARMUP_SECONDS * 1000);
            });
          }
          const result = await this.runStep(scenario, { rate: c.rate, warmupSeconds: CHALLENGE_WARMUP_SECONDS, measureSeconds: phase.seconds, maxInFlight: settings.maxInFlight, timeoutSeconds: 10 }, settings);
          await injecting;
          this.steps.push({ rate: c.rate, result, verdict: judge(result, settings.limits) });
          grade.phases.push(gradePhase(phase, result, fault?.summary));
        } finally {
          // Stopped before the fault went in: it never does.
          clearTimeout(timer);
          cancelInjection?.();
          await injecting?.catch(() => undefined);
          if (fault) await chaos.clear(fault.id).catch(() => undefined);
        }
      }
      grade.score = scoreOf(grade.phases, grade.rules);
      grade.passed = grade.score.met === grade.score.of;
    } catch (e) {
      if (!(this.stop || e instanceof LoadStopped)) {
        this.state = "failed";
        this.error = (e as Error).message;
        throw e;
      }
      grade.outcome = "cancelled";
      grade.score = scoreOf(grade.phases, grade.rules);
    }
    this.state = grade.outcome === "cancelled" ? "cancelled" : "done";
    const dir = join(this.root, CHALLENGES_DIR);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${grade.startedAt.replace(/[:.]/g, "-")}-${c.id}.json`), JSON.stringify(grade, null, 2));
    return grade;
  }

  /**
   * Predicts the capacity: a short, light calibration load measures each route's time, then the
   * design's limits are worked out from it. With an expected rate, says how loaded each limit would be.
   */
  async estimate(scenario: Scenario, system: NormalizedSystem, expected?: number, settings: BenchmarkSettings = DEFAULT_SETTINGS): Promise<LoadReport> {
    const first = await this.load(scenario, system, CALIBRATION.rate, CALIBRATION.seconds, settings, { expected });
    if (first.outcome === "cancelled" || first.breaking || !first.estimate) return first;
    // How much load is safe, from the limits that do not depend on the CPU this light load could
    // not measure well: rate limits, pools, queues. If the second step breaks anyway, the first stands.
    const steady = first.estimate.limits.filter((l) => l.kind !== "cpu").map((l) => l.capacity);
    const room = steady.length ? Math.min(...steady) : CALIBRATION.cpuRate / CALIBRATION.cpuShare;
    const cpuRate = Math.min(CALIBRATION.cpuRate, Math.floor(room * CALIBRATION.cpuShare));
    if (cpuRate <= CALIBRATION.rate) return first;
    // Route times from both steps (the live view's window covers them), CPU from the second.
    const second = await this.load(scenario, system, cpuRate, CALIBRATION.seconds, settings, { expected });
    if (!second.estimate || second.breaking) return first;
    second.steps = [...first.steps, ...second.steps];
    return second;
  }

  async load(scenario: Scenario, system: NormalizedSystem, rate: number, seconds: number, settings: BenchmarkSettings = DEFAULT_SETTINGS, estimate?: { expected?: number }): Promise<LoadReport> {
    this.begin("load");
    const report = this.base("load", scenario, system, settings);
    try {
      const idle = estimate ? await this.idleCpu() : undefined;
      const result = await this.runStep(scenario, { rate, warmupSeconds: 0, measureSeconds: seconds, maxInFlight: settings.maxInFlight, timeoutSeconds: settings.timeoutSeconds }, settings);
      const step = { rate, result, verdict: judge(result, settings.limits) };
      this.steps.push(step);
      report.sustained = Math.round(result.achieved);
      if (!step.verdict.ok) report.breaking = { rate, why: rateLimitHint(system, scenario.target, step.verdict.why), ...(result.resources ? { resources: result.resources } : {}) };
      if (estimate) {
        const snap = await this.snapshot();
        if (snap) report.estimate = estimateCapacity(system, scenario, snap, estimate.expected, await this.cpuSample(result, idle));
      }
      const b = await this.explain(system);
      if (b) report.bottleneck = b;
      return this.finish(report);
    } catch (e) {
      if (this.stop || e instanceof LoadStopped) {
        report.outcome = "cancelled";
        if (!this.stop) report.stoppedBy = (e as Error).message;
        return this.finish(report);
      }
      this.state = "failed";
      this.error = (e as Error).message;
      throw e;
    }
  }

  /** Stop the run: the generator container is removed at once. */
  async cancel(): Promise<void> {
    this.stop = true;
    await this.runner.cancel();
  }
}
