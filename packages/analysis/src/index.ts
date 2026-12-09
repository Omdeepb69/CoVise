import { normalize, type NormalizedSystem, type SystemModel } from "@covise/core";
import { registry } from "@covise/blocks";
import { pythonSymbols } from "@covise/codegen";
import { codeFindings, type CodeFinding } from "./drift.js";
import type { Facts } from "./facts.js";
import { findRunner, runAnalyzer, type Runner } from "./run.js";

export * from "./facts.js";
export * from "./drift.js";
export * from "./lenses.js";
export { findRunner, runAnalyzer, AnalyzerError, LIBCST_VERSION, type Runner } from "./run.js";

export interface Analysis {
  /** How Python ran, or why it could not. */
  runner: string;
  available: boolean;
  facts?: Facts;
  findings: CodeFinding[];
}

let cached: Promise<Runner | { unavailable: string }> | undefined;

/** Analyze every Python block's app/ code in root against the design. */
export async function analyzeProject(root: string, design: SystemModel | NormalizedSystem): Promise<Analysis> {
  const system = "nodes" in design && Array.isArray(design.nodes) ? (design as NormalizedSystem) : normalize(design as SystemModel, registry);
  cached ??= findRunner();
  const runner = await cached;
  if ("unavailable" in runner) {
    cached = undefined; // look again next time: the user may install uv meanwhile
    return { runner: runner.unavailable, available: false, findings: [] };
  }
  const services = pythonSymbols(system);
  const facts = await runAnalyzer(root, services.map((s) => ({ id: s.id, dir: s.dir })), runner);
  return { runner: runner.label, available: true, facts, findings: codeFindings(system, services, facts) };
}
