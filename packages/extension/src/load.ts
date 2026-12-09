import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { normalize, parseSystem, type NormalizedSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { pythonSymbols } from "@covise/codegen";
import { CALIBRATION, DEFAULT_SETTINGS, formatEstimate, deriveScenario, formatReport, loadRunning, LoadSession, stopLoad, parseScenarioFile, SCENARIO_FILE, type BenchmarkSettings, type LoadReport, type Scenario } from "@covise/load";
import type { CodeAnalysis } from "./codeAnalysis";
import type { LiveManager } from "./live";
import type { Runner } from "./runner";

/**
 * Load tests and benchmarks from VS Code: one run per project, shown as a cancellable progress
 * notification, reported in the Covise output channel. The live view shows what the traffic does.
 */
export class LoadCommands {
  private readonly sessions = new Map<string, LoadSession>();

  constructor(
    private readonly runner: Runner,
    private readonly live: LiveManager,
    private readonly analysis: CodeAnalysis,
    private readonly output: vscode.OutputChannel,
  ) {}

  session(root: string): LoadSession {
    let s = this.sessions.get(root);
    if (!s) {
      s = new LoadSession(root, async () => this.live.source(root));
      this.sessions.set(root, s);
    }
    return s;
  }

  private async prepare(document: vscode.TextDocument, root: string): Promise<{ scenario: Scenario; text: string; system: NormalizedSystem } | undefined> {
    if ((await this.runner.refresh(root)) !== "running") {
      void vscode.window.showWarningMessage("Run the system first: load goes to the running stack.");
      return undefined;
    }
    if (this.session(root).running || (await loadRunning(root))) {
      void vscode.window.showWarningMessage("A load test is already running for this system. Stop it first.");
      return undefined;
    }
    if (document.isDirty) await document.save();
    const text = document.getText();
    const parsed = parseSystem(text);
    if (!parsed.ok) {
      void vscode.window.showErrorMessage(`system.yaml: ${parsed.error}`);
      return undefined;
    }
    const system = normalize(parsed.model, registry);
    const analysis = await this.analysis.run(root);
    if (!analysis?.facts) {
      void vscode.window.showErrorMessage(`Finding the routes to load needs code analysis: ${analysis?.runner ?? "it did not run"}.`);
      return undefined;
    }
    const file = join(root, SCENARIO_FILE);
    try {
      const scenario = existsSync(file)
        ? parseScenarioFile(readFileSync(file, "utf8"), system, pythonSymbols(system), analysis.facts)
        : deriveScenario(system, pythonSymbols(system), analysis.facts);
      return { scenario, text, system };
    } catch (e) {
      void vscode.window.showErrorMessage((e as Error).message);
      return undefined;
    }
  }

  private show(report: LoadReport): void {
    this.output.appendLine(`\n[${new Date().toLocaleTimeString()}] ${report.kind === "benchmark" ? "Benchmark" : "Load test"} of ${report.target}`);
    this.output.appendLine(formatReport(report));
    // A calibration run is about its prediction.
    const first = (report.kind === "load" && report.estimate ? formatEstimate(report.estimate) : formatReport(report)).split("\n")[0]!;
    void vscode.window.showInformationMessage(`Covise: ${first}`, "Show report").then((c) => c && this.output.show(true));
  }

  private async withProgress(title: string, root: string, run: (progress: vscode.Progress<{ message?: string }>) => Promise<LoadReport>): Promise<LoadReport | undefined> {
    const session = this.session(root);
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
      token.onCancellationRequested(() => void session.cancel());
      try {
        const report = await run(progress);
        this.show(report);
        return report;
      } catch (e) {
        void vscode.window.showErrorMessage(`Covise: ${(e as Error).message}`);
        return undefined;
      }
    });
  }

  async benchmark(document: vscode.TextDocument, root: string, settings: BenchmarkSettings = DEFAULT_SETTINGS): Promise<LoadReport | undefined> {
    const ready = await this.prepare(document, root);
    if (!ready) return undefined;
    const { scenario, text, system } = ready;
    this.output.appendLine(`Benchmark: ${scenario.requests.map((r) => r.name).join(", ")} to ${scenario.target}`);
    return this.withProgress("Covise: benchmark", root, (progress) =>
      this.session(root).benchmark(scenario, system, settings, (s) =>
        progress.report({ message: `${s.rate} req/s: ${s.verdict.ok ? `ok, p95 ${Math.round(s.result.p95)} ms` : s.verdict.reasons.join(", ")}` }),
      ),
    );
  }

  /** Predicts the capacity from the design, after a light calibration load. */
  async estimate(document: vscode.TextDocument, root: string, expected?: number | null): Promise<LoadReport | undefined> {
    if (expected === undefined) {
      const v = await vscode.window.showInputBox({
        title: "Expected requests per second (optional)",
        prompt: "Leave empty to just predict the capacity",
        validateInput: (s) => (s === "" || Number(s) > 0 ? undefined : "A number above 0, or empty"),
      });
      if (v === undefined) return undefined;
      expected = v === "" ? null : Number(v);
    }
    const ready = await this.prepare(document, root);
    if (!ready) return undefined;
    const { scenario, system } = ready;
    return this.withProgress(`Covise: measuring route times and CPU (${CALIBRATION.rate} req/s for ${CALIBRATION.seconds} s, then up to ${CALIBRATION.cpuRate} req/s if the system has room) to predict the capacity`, root, () =>
      this.session(root).estimate(scenario, system, expected ?? undefined),
    );
  }

  async loadTest(document: vscode.TextDocument, root: string, rate?: number, seconds?: number): Promise<LoadReport | undefined> {
    rate ??= Number(await vscode.window.showInputBox({ title: "Requests per second", value: "50", validateInput: (v) => (Number(v) > 0 ? undefined : "A number above 0") }));
    if (!(rate > 0)) return undefined;
    seconds ??= Number(await vscode.window.showInputBox({ title: "For how many seconds", value: "30", validateInput: (v) => (Number(v) >= 5 && Number(v) <= 600 ? undefined : "5 to 600") }));
    if (!(seconds >= 5)) return undefined;
    const ready = await this.prepare(document, root);
    if (!ready) return undefined;
    const { scenario, text, system } = ready;
    return this.withProgress(`Covise: ${rate} requests per second for ${seconds} s`, root, () =>
      this.session(root).load(scenario, system, rate, seconds),
    );
  }

  async stop(root: string): Promise<void> {
    await this.sessions.get(root)?.cancel();
    // Also load another tool started.
    await stopLoad(root);
  }

  async dispose(): Promise<void> {
    for (const s of this.sessions.values()) if (s.running) await s.cancel();
  }
}
