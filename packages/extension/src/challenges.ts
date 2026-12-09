import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { normalize, parseSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { pythonSymbols } from "@covise/codegen";
import { CHALLENGES, challengeScenarioYaml, findChallenge, formatGrade, loadRunning, parseScenarioFile, type Challenge, type Grade } from "@covise/load";
import type { ChaosCommands } from "./chaos";
import type { CodeAnalysis } from "./codeAnalysis";
import type { LoadCommands } from "./load";
import type { Runner } from "./runner";

/** Whether a folder has a design a starter would replace. */
export function hasDesign(root: string): boolean {
  const file = join(root, "system.yaml");
  if (!existsSync(file)) return false;
  const parsed = parseSystem(readFileSync(file, "utf8"));
  return !parsed.ok || Object.keys(parsed.model.nodes).length > 0;
}

/** Design challenges: a starting design that does not meet a goal yet, and automatic grading. */
export class ChallengeCommands {
  private readonly hintsShown = new Map<string, number>();

  constructor(
    private readonly runner: Runner,
    private readonly analysis: CodeAnalysis,
    private readonly loads: LoadCommands,
    private readonly chaos: ChaosCommands,
    private readonly output: vscode.OutputChannel,
  ) {}

  private async pick(title: string): Promise<Challenge | undefined> {
    const c = await vscode.window.showQuickPick(
      CHALLENGES.map((x) => ({ label: x.title, detail: x.goal, id: x.id })),
      { title, placeHolder: "Which challenge?" },
    );
    return c && findChallenge(c.id);
  }

  /**
   * Writes the starter into root, which must have no design: a design is never replaced. Without a
   * root, uses the open folder if it has none, else asks for an empty folder.
   */
  async start(id?: string, root?: string): Promise<{ root: string; challenge: Challenge } | undefined> {
    const c = id ? findChallenge(id) : await this.pick("Start a challenge");
    if (!c) return undefined;
    if (root && hasDesign(root)) throw new Error("This folder already has a design: a starter would replace it.");
    if (!root) {
      const open = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (open && !hasDesign(open)) root = open;
      else {
        const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: "Start the challenge here", title: "An empty folder for the challenge (your design here stays as it is)" });
        if (!picked?.[0]) return undefined;
        root = picked[0].fsPath;
        if (hasDesign(root)) {
          void vscode.window.showErrorMessage("That folder already has a design. Pick an empty folder.");
          return undefined;
        }
      }
    }
    writeFileSync(join(root, "system.yaml"), c.starter);
    this.output.appendLine(`\n${c.title}\n\n${c.brief}\n\nGoal: ${c.goal}\n\nGenerate and run the design, then "Covise: Grade a Challenge".`);
    const uri = vscode.Uri.file(join(root, "system.yaml"));
    if (vscode.workspace.getWorkspaceFolder(uri)) await vscode.commands.executeCommand("covise.openDesigner", uri);
    else await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(root), { forceNewWindow: true });
    void vscode.window.showInformationMessage(`Covise challenge: ${c.goal}`, "Show brief").then((x) => x && this.output.show(true));
    return { root, challenge: c };
  }

  async hint(id?: string): Promise<string | undefined> {
    const c = id ? findChallenge(id) : await this.pick("A hint for a challenge");
    if (!c) return undefined;
    const n = Math.min((this.hintsShown.get(c.id) ?? 0) + 1, c.hints.length);
    this.hintsShown.set(c.id, n);
    const hint = c.hints[n - 1]!;
    void vscode.window.showInformationMessage(`Hint ${n} of ${c.hints.length}: ${hint}`);
    return hint;
  }

  async grade(document: vscode.TextDocument, root: string, id?: string): Promise<Grade | undefined> {
    const c = id ? findChallenge(id) : await this.pick("Grade a challenge");
    if (!c) return undefined;
    if ((await this.runner.refresh(root)) !== "running") {
      void vscode.window.showWarningMessage("Run the system first: grading sends load to the running stack.");
      return undefined;
    }
    const session = this.loads.session(root);
    if (session.running || (await loadRunning(root))) {
      void vscode.window.showWarningMessage("A load test is already running for this system. Stop it first.");
      return undefined;
    }
    if (document.isDirty) await document.save();
    const parsed = parseSystem(document.getText());
    if (!parsed.ok) {
      void vscode.window.showErrorMessage(`system.yaml: ${parsed.error}`);
      return undefined;
    }
    const system = normalize(parsed.model, registry);
    const analysis = await this.analysis.run(root);
    if (!analysis?.facts) {
      void vscode.window.showErrorMessage(`Grading needs code analysis: ${analysis?.runner ?? "it did not run"}.`);
      return undefined;
    }
    let scenario;
    try {
      scenario = parseScenarioFile(challengeScenarioYaml(c), system, pythonSymbols(system), analysis.facts);
    } catch (e) {
      void vscode.window.showErrorMessage(`The design does not serve this challenge's requests: ${(e as Error).message}`);
      return undefined;
    }
    const grade = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Covise: grading "${c.title}"`, cancellable: true }, (progress, token) => {
      token.onCancellationRequested(() => void session.cancel());
      progress.report({ message: c.phases.map((p) => p.name).join(", then ") });
      return session.challenge(c, scenario, system, this.chaos.chaos(root));
    });
    const text = formatGrade(grade, c);
    this.output.appendLine(`\n[${new Date().toLocaleTimeString()}] ${text}`);
    void vscode.window.showInformationMessage(`Covise: ${text.split("\n")[0]}`, "Show details").then((x) => x && this.output.show(true));
    return grade;
  }
}
