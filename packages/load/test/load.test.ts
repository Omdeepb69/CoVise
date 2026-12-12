import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalize, parseSystem, type NormalizedSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { generate, pythonSymbols, writeFiles, type PyService } from "@covise/codegen";
import { analyzeProject, type Facts } from "@covise/analysis";
import { averageResources, benchmark, deriveScenario, designHash, formatReport, growing, judge, k6Script, parseScenarioFile, parseStats, parseSummary, previousBenchmark, rateLimitHint, ScenarioError, type LoadReport, type StepResult } from "../src/index.js";

const FIXTURE = join(import.meta.dirname, "../../../e2e/fixtures/shop.yaml");
let root: string;
let system: NormalizedSystem;
let services: PyService[];
let facts: Facts;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "covise-load-"));
  const parsed = parseSystem(readFileSync(FIXTURE, "utf8"));
  if (!parsed.ok) throw new Error(parsed.error);
  system = normalize(parsed.model, registry);
  await writeFiles(root, generate(parsed.model, registry).files);
  services = pythonSymbols(system);
  facts = (await analyzeProject(root, system)).facts!;
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("request mix", () => {
  it("derives GET routes reachable through the gateway, with its prefixes, and says what it left out", () => {
    const s = deriveScenario(system, services, facts);
    expect(s.target).toBe("gateway");
    expect(s.baseUrl).toBe("http://gateway:80");
    expect(s.requests.map((r) => r.name)).toEqual(["GET /api/", "GET /api/items", "GET /catalog/", "GET /catalog/items", "GET /catalog/stats"]);
    const skipped = Object.fromEntries(s.skipped.map((x) => [x.name, x.reason]));
    expect(skipped["GET /api/items/{item_id}"]).toMatch(/path parameters/);
    expect(skipped["POST /api/items"]).toMatch(/not a GET/);
    expect(skipped["GET /api/upstream/partner"]).toMatch(/partner \(the real API\)/);
    expect(skipped["GET /api/upstream/llm"]).toMatch(/llm \(a mock\)/);
  });

  it("targets a service directly on its own paths, and refuses blocks that do not serve HTTP load", () => {
    expect(deriveScenario(system, services, facts, "api").requests.map((r) => r.name)).toEqual(["GET /", "GET /items"]);
    expect(() => deriveScenario(system, services, facts, "db")).toThrow(ScenarioError);
    expect(() => deriveScenario(system, services, facts, "nowhere")).toThrow(/no block named nowhere/);
  });

  it("reads load.yaml: short and long forms, weights, bodies; refuses other hosts and real third parties", () => {
    const s = parseScenarioFile(
      `target: api
requests:
  - GET /items
  - { method: post, path: /items, body: { name: load }, weight: 3 }
`,
      system,
      services,
      facts,
    );
    expect(s.source).toBe("load.yaml");
    expect(s.requests).toEqual([
      { name: "GET /items", method: "GET", path: "/items", weight: 1, served: { service: "api", route: "GET /items", reaches: ["db"] } },
      // Writes reach the database, and the broker and topic through the outbox.
      { name: "POST /items", method: "POST", path: "/items", weight: 3, body: { name: "load" }, served: { service: "api", route: "POST /items", reaches: ["db", "events", "mq"] } },
    ]);
    const parse = (text: string) => () => parseScenarioFile(text, system, services, facts);
    expect(parse("requests:\n  - GET http://example.com/x\n")).toThrow(/must start with \//);
    expect(parse("requests:\n  - GET //example.com/x\n")).toThrow(/other hosts are not allowed/);
    expect(parse("requests:\n  - GET /api/upstream/partner\n")).toThrow(/real third-party API/);
    expect(parse("allowRealThirdParties: true\nrequests:\n  - GET /api/upstream/partner\n")()).toMatchObject({ requests: [{ path: "/api/upstream/partner" }] });
    expect(parse("requests: []\n")).toThrow(/list the requests/);
  });

  it("writes a k6 script at a fixed arrival rate, measuring only after the warm-up", () => {
    const s = deriveScenario(system, services, facts, "api");
    const script = k6Script({ ...s, requests: [...s.requests, { name: "POST /items", method: "POST", path: "/items", body: { name: "x" }, weight: 2 }] }, {
      rate: 200,
      warmupSeconds: 5,
      measureSeconds: 10,
      maxInFlight: 150,
      timeoutSeconds: 5,
    });
    const options = JSON.parse(/export const options = (\{[\s\S]*?\n\});/.exec(script)![1]!);
    expect(options.scenarios.warmup).toMatchObject({ executor: "constant-arrival-rate", rate: 200, duration: "5s", startTime: "0s" });
    expect(options.scenarios.measure).toMatchObject({ executor: "constant-arrival-rate", rate: 200, duration: "10s", startTime: "5s", maxVUs: 150 });
    expect(Object.keys(options.thresholds)).toContain("http_req_duration{scenario:measure}");
    // A redirect may point at another host: it is measured, never followed.
    expect(options.maxRedirects).toBe(0);
    expect(script).toContain('"body":"{\\"name\\":\\"x\\"}"');
    expect(script).toContain('"Content-Type":"application/json"');
    expect(script).toContain('const BASE = "http://api:8000"');
  });
});

const step = (p: Partial<StepResult>): StepResult => ({
  rate: 100,
  achieved: 100,
  count: 1000,
  p50: 10,
  p95: 50,
  p99: 80,
  errorRate: 0,
  rateLimited: 0,
  serverErrors: 0,
  clientErrors: 0,
  noResponse: 0,
  dropped: 0,
  measureSeconds: 10,
  ...p,
});
const limits = { p95Ms: 500, errorRate: 0.01 };

describe("benchmark", () => {
  it("judges each way a step can fail", () => {
    expect(judge(step({}), limits)).toEqual({ ok: true, reasons: [], why: [] });
    expect(judge(step({ p95: 900 }), limits).why).toEqual(["p95 was 900 ms (limit 500 ms)"]);
    expect(judge(step({ errorRate: 0.2, rateLimited: 200, clientErrors: 200 }), limits).reasons).toEqual(["rate-limited", "errors"]);
    expect(judge(step({ errorRate: 0.05, serverErrors: 30, noResponse: 20 }), limits).why).toEqual(["5.0% of requests failed (limit 1.0%): 30 server errors, 20 timeouts or refused connections"]);
    expect(judge(step({ achieved: 70 }), limits).reasons).toEqual(["throughput"]);
    expect(judge(step({ backlogGrowing: ["mq/tasks"] }), limits).why).toEqual(["the backlog of mq/tasks kept growing: consumers are falling behind"]);
    expect(judge(step({ dropped: 300, achieved: 70, generatorSaturated: true }), limits).reasons).toEqual(["generator"]);
    // Dropped while the generator had CPU to spare: the system was too slow to take them.
    // Dropped while the system was too slow (p95 over the limit): the system's fault.
    expect(judge(step({ dropped: 8, rate: 20, achieved: 19, count: 230, measureSeconds: 12, p95: 700 }), limits).why).toEqual([
      "p95 was 700 ms (limit 500 ms)",
      "8 of 240 requests could not even be sent: every connection was still waiting on the system",
    ]);
    // Dropped while it answered within the limits: the generator's cap on requests in flight.
    const capped = judge(step({ dropped: 900, rate: 600, achieved: 525, count: 6300, measureSeconds: 12, p95: 400, maxInFlight: 200 }), limits);
    expect(capped.reasons).toEqual(["generator"]);
    expect(capped.why[0]).toMatch(/all 200 requests it may have in flight were waiting, though the system answered within the limits/);
  });

  // A system that holds 340 requests per second: above it, latency climbs.
  const system340 = async (rate: number) => step({ rate, achieved: Math.min(rate, 340), p95: rate <= 340 ? 80 : 2000 });

  it("climbs until a step fails, then narrows the gap", async () => {
    const seen: number[] = [];
    const r = await benchmark({ start: 50, max: 5000, growth: 2, refine: 3, limits, runStep: system340, onStep: (s) => seen.push(s.rate) });
    expect(seen).toEqual([50, 100, 200, 400, 300, 350, 330]);
    expect(r.outcome).toBe("found-limit");
    expect(r.sustained).toBe(330);
    expect(r.breaking?.rate).toBe(350);
    expect(r.breaking?.verdict.reasons).toEqual(["latency"]);
  });

  it("stops at the maximum asked for, on the first failing step, or when the generator gives out", async () => {
    expect(await benchmark({ start: 50, max: 150, growth: 2, refine: 2, limits, runStep: system340 })).toMatchObject({ outcome: "reached-max", sustained: 150 });
    expect(await benchmark({ start: 500, max: 5000, growth: 2, refine: 2, limits, runStep: system340 })).toMatchObject({ outcome: "failed-at-start", sustained: 0 });
    const weak = async (rate: number) => step({ rate, achieved: Math.min(rate, 200), dropped: rate > 200 ? (rate - 200) * 10 : 0, generatorSaturated: rate > 200 });
    const r = await benchmark({ start: 100, max: 5000, growth: 2, refine: 2, limits, runStep: weak });
    expect(r).toMatchObject({ outcome: "generator-limited", sustained: 200 });
    let n = 0;
    expect(await benchmark({ start: 10, max: 5000, growth: 2, refine: 0, limits, runStep: system340, cancelled: () => ++n > 2 })).toMatchObject({ outcome: "cancelled" });
  });
});

describe("runner helpers", () => {
  it("reads a real k6 summary: only the measured part, failures by kind", () => {
    // Recorded with k6 v2.4.0 and no network: 1 s warm-up, then 3 s at 5/s, every request unanswered.
    const summary = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/k6-summary-no-response.json"), "utf8"));
    const r = parseSummary(summary, 5, 3);
    expect(r).toMatchObject({ rate: 5, count: 16, errorRate: 1, noResponse: 16, rateLimited: 0, serverErrors: 0, dropped: 0, measureSeconds: 3 });
    expect(r.achieved).toBeCloseTo(16 / 3);
    expect(judge(r, limits).reasons).toEqual(["errors"]);
    expect(() => parseSummary({ metrics: {} }, 5, 3)).toThrow(/no measured requests/);
  });

  it("sums CPU and memory over a block's replicas, and names the generator", () => {
    const lines = [
      '{"ID":"aaa111","CPUPerc":"95.5%","MemUsage":"120MiB / 1GiB"}',
      '{"ID":"bbb222","CPUPerc":"88.1%","MemUsage":"110.5MiB / 1GiB"}',
      '{"ID":"ccc333","CPUPerc":"3.2%","MemUsage":"1.5GiB / 4GiB"}',
      '{"ID":"ddd444","CPUPerc":"150%","MemUsage":"300MiB / 512MiB"}',
    ].join("\n");
    const ids = new Map([["aaa111fff", "api"], ["bbb222fff", "api"], ["ccc333fff", "db"], ["ddd444fff", "load generator"]]);
    expect(parseStats(lines, ids)).toEqual({
      api: { cpu: 183.6, memoryMb: 231, containers: 2 },
      db: { cpu: 3.2, memoryMb: 1536, containers: 1 },
      "load generator": { cpu: 150, memoryMb: 300, containers: 1 },
    });
  });

  it("takes the median of CPU samples, so one spike does not count", () => {
    const sample = (api: number) => ({ api: { cpu: api, memoryMb: 100, containers: 2 } });
    expect(averageResources([sample(14), sample(69), sample(13)])).toEqual({ api: { cpu: 14, memoryMb: 100, containers: 2 } });
    expect(averageResources([])).toBeUndefined();
  });

  it("sees a backlog that grows during a step, not one that is merely large", () => {
    const snap = (ready: number, lag: number) =>
      ({ nodes: { mq: { queues: [{ name: "tasks", ready, unacked: 0, consumers: 1, dead: 0 }] }, events: { lag: [{ group: "worker", topic: "item-events", lag, dead: 0 }] } } }) as never;
    expect(growing(snap(10, 5000), snap(400, 5020))).toEqual(["mq/tasks"]);
    expect(growing(snap(1000, 0), snap(1040, 0))).toEqual([]);
  });
});

describe("results", () => {
  const model = () => {
    const parsed = parseSystem(readFileSync(FIXTURE, "utf8"));
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.model;
  };

  it("counts a design as the same when only the layout, labels or comments change", () => {
    const m = model();
    const moved = { ...m, layout: { ...m.layout, api: { x: 999, y: 999 } }, nodes: { ...m.nodes, api: { ...m.nodes.api!, label: "The API" } } };
    expect(designHash(normalize(moved, registry))).toBe(designHash(system));
    const scaled = { ...m, nodes: { ...m.nodes, api: { ...m.nodes.api!, config: { ...m.nodes.api!.config, replicas: 4 } } } };
    expect(designHash(normalize(scaled, registry))).not.toBe(designHash(system));
  });

  it("compares with the last finished benchmark of the same mix", () => {
    const dir = mkdtempSync(join(tmpdir(), "covise-results-"));
    try {
      mkdirSync(join(dir, ".covise/benchmarks"), { recursive: true });
      const report = (at: string, p: Partial<LoadReport>): LoadReport =>
        ({ kind: "benchmark", startedAt: at, finishedAt: at, target: "api", requests: [{ name: "GET /items", weight: 1 }], skipped: [], designHash: "d1", scenarioHash: "s1", settings: { limits: { p95Ms: 500, errorRate: 0.01 }, start: 25, max: 5000, growth: 1.6, refine: 2, warmupSeconds: 5, measureSeconds: 12, maxInFlight: 200, timeoutSeconds: 5 }, steps: [], outcome: "found-limit", sustained: 200, caveat: "Measured here.", ...p }) as LoadReport;
      const write = (name: string, r: LoadReport) => writeFileSync(join(dir, ".covise/benchmarks", name), JSON.stringify(r));
      write("2026-12-01T10-00-00-000Z-benchmark.json", report("2026-12-01T10:00:00.000Z", { sustained: 200 }));
      write("2026-12-02T10-00-00-000Z-benchmark.json", report("2026-12-02T10:00:00.000Z", { sustained: 260 }));
      write("2026-12-03T10-00-00-000Z-benchmark.json", report("2026-12-03T10:00:00.000Z", { sustained: 90, outcome: "cancelled" }));
      write("2026-12-04T10-00-00-000Z-benchmark.json", report("2026-12-04T10:00:00.000Z", { sustained: 999, scenarioHash: "other" }));
      expect(previousBenchmark(dir, "s1")?.sustained).toBe(260);
      const now = report("2026-12-05T10:00:00.000Z", { sustained: 390, designHash: "d2", previous: { at: "2026-12-02T10:00:00.000Z", sustained: 260, sameDesign: false } });
      expect(formatReport(now)).toContain("Last benchmark of this mix (2026-12-02 10:00, before the design changed): 260 requests per second (+50%).");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("explains a gateway's 429s as its per-client rate limit, and only then", () => {
    const why = ["24% of requests were refused with 429 (rate limited)"];
    const hinted = rateLimitHint(system, "gateway", why);
    expect(hinted).toHaveLength(2);
    expect(hinted[1]).toMatch(/gateway allows 100 requests per second per client \(burst 200\).*rateLimitRps/);
    expect(rateLimitHint(system, "api", why)).toEqual(why);
    expect(rateLimitHint(system, "gateway", ["p95 was 900 ms (limit 500 ms)"])).toEqual(["p95 was 900 ms (limit 500 ms)"]);
  });
});

describe("load tests against services that check tokens", () => {
  it("signs a token with the secret compose gives the services, and adds it to requests without one", async () => {
    const { createHmac } = await import("node:crypto");
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { loadToken, withLogin, LOAD_USER } = await import("../src/index.js");
    const root = mkdtempSync(join(tmpdir(), "covise-login-"));
    try {
      expect(loadToken(root)).toBeUndefined();
      writeFileSync(join(root, "docker-compose.yml"), 'services:\n  api:\n    environment:\n      JWT_SECRET: ${JWT_SECRET:-dev-secret-of-at-least-32-characters}\n      JWT_ISSUER: ""\n      JWT_AUDIENCE: shop\n');
      const verify = (token: string, secret: string) => {
        const [h, p, s] = token.split(".");
        expect(createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url")).toBe(s);
        return JSON.parse(Buffer.from(p!, "base64url").toString()) as Record<string, unknown>;
      };
      const claims = verify(loadToken(root, {})!, "dev-secret-of-at-least-32-characters");
      expect(claims).toMatchObject({ sub: LOAD_USER, aud: "shop" });
      expect(claims.iss).toBeUndefined();
      writeFileSync(join(root, ".env"), "JWT_SECRET=from-dot-env-and-also-long-enough-here\n");
      verify(loadToken(root, {})!, "from-dot-env-and-also-long-enough-here");
      verify(loadToken(root, { JWT_SECRET: "from-the-environment-wins-over-dotenv" })!, "from-the-environment-wins-over-dotenv");
      const scenario = withLogin(
        { target: "gateway", baseUrl: "http://x", source: "derived", skipped: [], requests: [
          { name: "a", method: "GET", path: "/a", weight: 1 },
          { name: "b", method: "GET", path: "/b", weight: 1, headers: { authorization: "Bearer mine" } },
        ] },
        "tok",
      );
      expect(scenario.requests.map((r) => r.headers)).toEqual([{ Authorization: "Bearer tok" }, { authorization: "Bearer mine" }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
