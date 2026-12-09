import type { FaultRequest } from "@covise/chaos";
import type { NormalizedSystem } from "@covise/core";
import type { StepResult } from "./controller.js";

/** A target for one phase: the whole mix, or one request of it. */
export interface Slo {
  /** "GET /api/items": one request of the mix. Left out: all of it. */
  request?: string;
  p95Ms?: number;
  errorRate?: number;
}

export interface Phase {
  name: string;
  seconds: number;
  /** Injected as the phase starts, taken back as it ends. */
  fault?: FaultRequest;
  slos: Slo[];
}

/** A rule the design must keep: the challenge is not passed by switching a protection off. */
export interface Rule {
  block: string;
  key: string;
  equals: unknown;
  why: string;
}

export interface Challenge {
  id: string;
  title: string;
  /** The situation, as a story. */
  brief: string;
  /** What passing means, in one sentence. */
  goal: string;
  /** Nudges, most general first: they name concepts, not the answer. */
  hints: string[];
  /** The design to start from (system.yaml). */
  starter: string;
  target: string;
  requests: { method: string; path: string; weight: number }[];
  rate: number;
  phases: Phase[];
  rules?: Rule[];
}

const PHASE_WARMUP = 3;
export const CHALLENGE_WARMUP_SECONDS = PHASE_WARMUP;

/**
 * Built-in challenges. Each uses routes the generated code has, and was checked both ways on a
 * real stack: its starter fails, and a known solution passes (e2e/challenges.ts).
 */
export const CHALLENGES: Challenge[] = [
  {
    id: "front-door",
    title: "Through the front door",
    brief:
      "A partner's server sends you 150 requests per second, all from one address, to GET /api/items. They get errors. Your gateway limits how fast one client may send, to protect the system from a runaway client. Keep that protection, and let the partner through.",
    goal: "150 requests per second from one client through the gateway, with fewer than 1% errors and p95 under 300 ms, with the gateway's rate limit still on.",
    hints: [
      "Look at the errors' status code: who answers 429?",
      "A per-client rate limit counts requests per second from one address. A burst allowance only absorbs a short excess.",
      "The gateway's rate limit settings are on the gateway block.",
    ],
    starter: `version: 1
name: front-door
nodes:
  gateway:
    type: nginx
  api:
    type: fastapi-service
  db:
    type: postgres
edges:
  - from: gateway
    to: api
    config:
      path: /api
      stripPrefix: true
  - from: api
    to: db
layout: {}
`,
    target: "gateway",
    requests: [{ method: "GET", path: "/api/items", weight: 1 }],
    rate: 150,
    phases: [{ name: "partner traffic", seconds: 20, slos: [{ errorRate: 0.01, p95Ms: 300 }] }],
    rules: [{ block: "gateway", key: "rateLimitEnabled", equals: true, why: "the gateway's rate limit must stay on: it protects the system from a runaway client" }],
  },
  {
    id: "lose-a-replica",
    title: "Lose a replica, keep serving",
    brief:
      "Servers crash: a bad deploy, an out-of-memory kill, a host failing. At 40 requests per second, one instance of your API will crash for 15 seconds. Users should barely notice.",
    goal: "At 40 requests per second, fewer than 2% errors before, during and after one API instance crashes.",
    hints: [
      "How many copies of the API are running? What answers requests while one is down?",
      "The gateway sends requests to every running copy and stops using one that fails.",
    ],
    starter: `version: 1
name: lose-a-replica
nodes:
  gateway:
    type: nginx
  api:
    type: fastapi-service
    config:
      replicas: 1
  db:
    type: postgres
edges:
  - from: gateway
    to: api
    config:
      path: /api
      stripPrefix: true
  - from: api
    to: db
layout: {}
`,
    target: "gateway",
    requests: [{ method: "GET", path: "/api/items", weight: 1 }],
    rate: 40,
    phases: [
      { name: "steady", seconds: 10, slos: [{ errorRate: 0.02 }] },
      { name: "one instance crashed", seconds: 15, fault: { kind: "crash", block: "api" }, slos: [{ errorRate: 0.02 }] },
      { name: "after", seconds: 10, slos: [{ errorRate: 0.02 }] },
    ],
  },
  {
    id: "slow-partner",
    title: "When a partner slows down",
    brief:
      "Your API calls a third-party service (llm) on GET /api/upstream/llm. One day it takes 3 seconds more to answer. Your own pages, which do not need it, must stay fast; and the requests that do need it should fail fast with a clear error rather than leave users waiting.",
    goal: "While llm is 3 s slower: GET /api/items p95 under 300 ms, and GET /api/upstream/llm p95 under 1.5 s.",
    hints: [
      "How long does your API wait for llm before giving up, and how many times does it try again?",
      "After repeated failures, there is a way to stop calling a failing service for a while and answer at once.",
      "Both are settings on the connection from api to llm.",
    ],
    starter: `version: 1
name: slow-partner
nodes:
  gateway:
    type: nginx
  api:
    type: fastapi-service
  db:
    type: postgres
  llm:
    type: external-api
    config:
      mockLatencyMs: 50
edges:
  - from: gateway
    to: api
    config:
      path: /api
      stripPrefix: true
  - from: api
    to: db
  - from: api
    to: llm
layout: {}
`,
    target: "gateway",
    requests: [
      { method: "GET", path: "/api/items", weight: 3 },
      { method: "GET", path: "/api/upstream/llm", weight: 1 },
    ],
    rate: 30,
    phases: [
      { name: "normal", seconds: 10, slos: [{ request: "GET /api/items", p95Ms: 300 }] },
      {
        name: "llm 3 s slower",
        seconds: 25,
        fault: { kind: "latency", from: "api", to: "llm", ms: 3000 },
        slos: [
          { request: "GET /api/items", p95Ms: 300 },
          { request: "GET /api/upstream/llm", p95Ms: 1500 },
        ],
      },
    ],
  },
];

export function findChallenge(id: string): Challenge | undefined {
  return CHALLENGES.find((c) => c.id === id);
}

/** The challenge's mix, as a load.yaml the scenario parser checks against the design. */
export function challengeScenarioYaml(c: Challenge): string {
  return [`target: ${c.target}`, "requests:", ...c.requests.map((r) => `  - { method: ${r.method}, path: ${JSON.stringify(r.path)}, weight: ${r.weight} }`), ""].join("\n");
}

export interface SloResult {
  slo: Slo;
  measured: { p95Ms?: number; errorRate?: number; count: number };
  passed: boolean;
  why?: string;
}

export interface PhaseResult {
  name: string;
  fault?: string;
  slos: SloResult[];
  passed: boolean;
}

export interface RuleResult {
  rule: Rule;
  passed: boolean;
}

export interface Grade {
  challenge: string;
  title: string;
  startedAt: string;
  passed: boolean;
  /** Targets and rules met, of all of them. */
  score: { met: number; of: number };
  phases: PhaseResult[];
  rules: RuleResult[];
  outcome: "graded" | "cancelled";
}

/** Rules are checked on the design before any load is sent. */
export function checkRules(c: Challenge, system: NormalizedSystem): RuleResult[] {
  return (c.rules ?? []).map((rule) => ({ rule, passed: system.nodes.find((n) => n.id === rule.block)?.config[rule.key] === rule.equals }));
}

const pct = (x: number) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;

export function gradePhase(phase: Phase, result: StepResult, fault?: string): PhaseResult {
  const slos = phase.slos.map((slo): SloResult => {
    const r = slo.request ? result.byRequest?.[slo.request] : result;
    if (!r || !r.count) return { slo, measured: { count: 0 }, passed: false, why: `no ${slo.request ?? ""} requests were measured` };
    const why: string[] = [];
    if (slo.p95Ms !== undefined && r.p95 > slo.p95Ms) why.push(`p95 ${Math.round(r.p95)} ms is over ${slo.p95Ms} ms`);
    if (slo.errorRate !== undefined && r.errorRate > slo.errorRate) why.push(`${pct(r.errorRate)} errors is over ${pct(slo.errorRate)}`);
    return {
      slo,
      measured: { count: r.count, ...(slo.p95Ms !== undefined ? { p95Ms: Math.round(r.p95) } : {}), ...(slo.errorRate !== undefined ? { errorRate: r.errorRate } : {}) },
      passed: !why.length,
      ...(why.length ? { why: why.join(", ") } : {}),
    };
  });
  return { name: phase.name, ...(fault ? { fault } : {}), slos, passed: slos.every((s) => s.passed) };
}

export function scoreOf(phases: PhaseResult[], rules: RuleResult[]): Grade["score"] {
  const all = [...phases.flatMap((p) => p.slos.map((s) => s.passed)), ...rules.map((r) => r.passed)];
  return { met: all.filter(Boolean).length, of: all.length };
}

export function formatGrade(g: Grade, c?: Challenge): string {
  const lines: string[] = [];
  lines.push(g.outcome === "cancelled" ? `${g.title}: stopped before the end.` : `${g.title}: ${g.passed ? "PASSED" : "not passed yet"} (${g.score.met} of ${g.score.of} targets met).`);
  for (const r of g.rules) lines.push(`  ${r.passed ? "✓" : "✗"} rule: ${r.rule.why}`);
  for (const p of g.phases) {
    lines.push(`  ${p.name}${p.fault ? ` (${p.fault})` : ""}:`);
    for (const s of p.slos) {
      const what = [s.slo.request ?? "all requests", s.slo.p95Ms !== undefined ? `p95 ≤ ${s.slo.p95Ms} ms` : "", s.slo.errorRate !== undefined ? `errors ≤ ${pct(s.slo.errorRate)}` : ""].filter(Boolean).join(", ");
      const got = [s.measured.p95Ms !== undefined ? `p95 ${s.measured.p95Ms} ms` : "", s.measured.errorRate !== undefined ? `${pct(s.measured.errorRate)} errors` : "", `${s.measured.count} requests`].filter(Boolean).join(", ");
      lines.push(`    ${s.passed ? "✓" : "✗"} ${what}: ${got}${s.why ? `. ${s.why}` : ""}`);
    }
  }
  if (!g.passed && c && g.outcome === "graded") lines.push("", `Hint: ${c.hints[0]}`, "(Ask for the next hint if you need it.)");
  return lines.join("\n");
}
