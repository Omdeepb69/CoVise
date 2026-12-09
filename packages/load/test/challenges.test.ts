import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalize, parseSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { generate, pythonSymbols, writeFiles } from "@covise/codegen";
import { analyzeProject } from "@covise/analysis";
import { CHALLENGES, challengeScenarioYaml, checkRules, findChallenge, formatGrade, gradePhase, parseScenarioFile, scoreOf, type StepResult } from "../src/index.js";

const result = (p: Partial<StepResult>): StepResult => ({ rate: 30, achieved: 30, count: 600, p50: 5, p95: 8, p99: 12, errorRate: 0, rateLimited: 0, serverErrors: 0, clientErrors: 0, noResponse: 0, dropped: 0, measureSeconds: 20, ...p });

describe("challenges", () => {
  it("every starter is a valid design that serves the challenge's requests, with no real third party", async () => {
    for (const c of CHALLENGES) {
      const parsed = parseSystem(c.starter);
      if (!parsed.ok) throw new Error(`${c.id}: ${parsed.error}`);
      const system = normalize(parsed.model, registry);
      expect(system.diagnostics.filter((d) => d.severity === "error"), c.id).toEqual([]);
      expect(system.nodes.some((n) => n.type === "external-api" && n.config.mode === "real"), c.id).toBe(false);
      const root = mkdtempSync(join(tmpdir(), `covise-challenge-${c.id}-`));
      try {
        await writeFiles(root, generate(parsed.model, registry).files);
        const facts = (await analyzeProject(root, system)).facts!;
        const s = parseScenarioFile(challengeScenarioYaml(c), system, pythonSymbols(system), facts);
        // Each request is served by a route the generated code has.
        expect(s.requests.every((r) => r.served), c.id).toBe(true);
        expect(c.hints.length, c.id).toBeGreaterThan(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 180_000);

  it("grades each target of a phase, per request when it names one", () => {
    const c = findChallenge("slow-partner")!;
    const phase = c.phases[1]!;
    const graded = gradePhase(
      phase,
      result({ byRequest: { "GET /api/items": { count: 450, p50: 5, p95: 9, p99: 14, errorRate: 0 }, "GET /api/upstream/llm": { count: 150, p50: 5000, p95: 5001, p99: 5002, errorRate: 1 } } }),
      "api → llm: +3000 ms latency",
    );
    expect(graded.slos.map((s) => s.passed)).toEqual([true, false]);
    expect(graded.slos[1]!.why).toBe("p95 5001 ms is over 1500 ms");
    // A request the run did not measure fails, rather than passing by default.
    expect(gradePhase(phase, result({})).slos.every((s) => !s.passed && /no GET/.test(s.why!))).toBe(true);
    const whole = gradePhase(findChallenge("front-door")!.phases[0]!, result({ errorRate: 0.32, p95: 4 }));
    expect(whole.slos[0]!.why).toBe("32% errors is over 1.0%");
  });

  it("does not let a design pass by switching a protection off", () => {
    const c = findChallenge("front-door")!;
    const off = parseSystem(c.starter.replace("    type: nginx\n", "    type: nginx\n    config:\n      rateLimitEnabled: false\n"));
    if (!off.ok) throw new Error(off.error);
    const rules = checkRules(c, normalize(off.model, registry));
    expect(rules.map((r) => r.passed)).toEqual([false]);
    const phases = [gradePhase(c.phases[0]!, result({}))];
    expect(scoreOf(phases, rules)).toEqual({ met: 1, of: 2 });
    const text = formatGrade({ challenge: c.id, title: c.title, startedAt: "", passed: false, score: scoreOf(phases, rules), phases, rules, outcome: "graded" }, c);
    expect(text).toMatch(/not passed yet \(1 of 2 targets met\)/);
    expect(text).toMatch(/✗ rule: the gateway's rate limit must stay on/);
    expect(text).toContain(`Hint: ${c.hints[0]}`);
  });
});

describe("per-request results from k6", () => {
  it("reads each request's figures from a real k6 v2.4.0 summary, whatever the request is called", async () => {
    const { readFileSync } = await import("node:fs");
    const { parseSummary } = await import("../src/index.js");
    const json = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/k6-summary-by-request.json"), "utf8"));
    const r = parseSummary(json, 20, 2);
    // Names k6's tag syntax cannot hold (a comma, a colon): tagged by index, mapped back.
    expect(Object.keys(r.byRequest ?? {}).sort()).toEqual(["GET /items?ids=1,2", "POST /v1/items:batch"]);
    const items = r.byRequest!["GET /items?ids=1,2"]!;
    const llm = r.byRequest!["POST /v1/items:batch"]!;
    expect(items.count + llm.count).toBe(r.count);
    expect(items.count).toBeGreaterThan(llm.count);
    // Nothing listened: every request failed.
    expect(items.errorRate).toBe(1);
  });
});
