import * as vscode from "vscode";
import type { HostMessage, LiveSnapshot, RunState, WebviewMessage } from "@covise/core";
import { DesignerProvider } from "./designer";
import { registerDiagnostics } from "./diagnostics";
import { CodeAnalysis } from "./codeAnalysis";
import { CoviseLensProvider, REVEAL_COMMAND } from "./codeLens";
import { LoadCommands } from "./load";
import { ChaosCommands } from "./chaos";
import { ChallengeCommands } from "./challenges";
import type { Fault, FaultRequest } from "@covise/chaos";
import { isSystemFile, projectRoot } from "./project";
import { Runner } from "./runner";
import { LiveManager } from "./live";

const STARTER = `# Covise system design. Open this file to edit it visually.
version: 1
name: my-system
nodes: {}
edges: []
layout: {}
`;

export interface CoviseApi {
  readyCount(): number;
  /** How many messages of a type were posted to designer webviews, and the latest one. */
  posted(type: HostMessage["type"]): { count: number; last: HostMessage } | undefined;
  dispatch(message: WebviewMessage): Promise<void>;
  runState(root: string): RunState;
  liveSnapshot(root: string): LiveSnapshot | undefined;
  mcpCommand(): string;
  /** How often the code lenses were refreshed for new live numbers. */
  lensRefreshes(): number;
  /** Benchmark or load-test a project from tests, without prompts. */
  benchmark(root: string, settings?: import("@covise/load").BenchmarkSettings): Promise<import("@covise/load").LoadReport | undefined>;
  loadTest(root: string, rate: number, seconds: number): Promise<import("@covise/load").LoadReport | undefined>;
  stopLoad(root: string): Promise<void>;
  /** Predict the capacity after a light calibration load; no prompts. */
  estimateCapacity(root: string, expected?: number): Promise<import("@covise/load").LoadReport | undefined>;
  /** Inject a fault on the running stack (no prompts when a request is given). */
  injectFault(root: string, request: FaultRequest): Promise<Fault | undefined>;
  listFaults(root: string): Promise<Fault[]>;
  /** Write a challenge's starter into root; refuses a folder with a design. */
  startChallenge(id: string, root: string): Promise<string | undefined>;
  clearFaults(root: string, id?: string): Promise<Fault[]>;
  /** Analyze a project's Python code against its system.yaml now. */
  analyzeCode(root: string): Promise<import("@covise/analysis").Analysis | undefined>;
}

let activeLoads: LoadCommands | undefined;
let activeChaos: ChaosCommands | undefined;

export function activate(context: vscode.ExtensionContext): CoviseApi {
  const output = vscode.window.createOutputChannel("Covise");
  const runner = new Runner(output);
  const live = new LiveManager(context, runner, output);
  const designer = new DesignerProvider(context, runner, live, output);
  context.subscriptions.push(output, runner, live);

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(DesignerProvider.viewType, designer, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),
  );
  registerDiagnostics(context);
  const analysis = new CodeAnalysis(output);
  context.subscriptions.push(analysis, designer.onGenerated((root) => analysis.schedule(root, 0)));
  const loads = new LoadCommands(runner, live, analysis, output);
  activeLoads = loads;
  const chaos = new ChaosCommands(runner);
  activeChaos = chaos;
  const challenges = new ChallengeCommands(runner, analysis, loads, chaos, output);
  live.onFollow = (root) => chaos.track(root);
  live.beforeStop = async (root) => {
    await loads.stop(root);
    // Nothing stays paused or slowed, whoever injected it.
    await chaos.clear(root, undefined, false).catch(() => undefined);
  };
  const lenses = new CoviseLensProvider(
    analysis,
    (root) => live.snapshot(root),
    (listener) => live.onMessages((_, messages) => messages.some((m) => m.type === "live") && listener()),
  );
  context.subscriptions.push(
    lenses,
    vscode.languages.registerCodeLensProvider({ language: "python", pattern: "**/services/*/app/**/*.py" }, lenses),
    vscode.commands.registerCommand(REVEAL_COMMAND, (systemUri: vscode.Uri, target: { kind: "node"; id: string } | { kind: "edge"; index: number }) =>
      designer.reveal(systemUri, target),
    ),
  );

  const currentDocument = async (): Promise<vscode.TextDocument | undefined> => {
    const fromDesigner = designer.activeDocument();
    if (fromDesigner) return fromDesigner;
    const editor = vscode.window.activeTextEditor;
    if (editor && isSystemFile(editor.document.uri)) return editor.document;
    const found = await vscode.workspace.findFiles("**/system.yaml", "**/node_modules/**", 2);
    if (found.length === 1) return vscode.workspace.openTextDocument(found[0]!);
    void vscode.window.showInformationMessage(found.length ? "Open the system.yaml you want to use first." : "No system.yaml in this workspace. Run “Covise: New System”.");
    return undefined;
  };

  const silentPost = (_: HostMessage) => undefined;

  context.subscriptions.push(
    vscode.commands.registerCommand("covise.newSystem", async () => {
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (!folder) {
        void vscode.window.showWarningMessage("Open a folder first: Covise creates system.yaml and the generated project inside it.");
        return;
      }
      const target = vscode.Uri.joinPath(folder.uri, "system.yaml");
      try {
        await vscode.workspace.fs.stat(target);
      } catch {
        const name = folder.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 40) || "my-system";
        await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(STARTER.replace("my-system", name)));
      }
      await vscode.commands.executeCommand("vscode.openWith", target, DesignerProvider.viewType);
    }),
    vscode.commands.registerCommand("covise.openDesigner", async (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (target && isSystemFile(target)) await vscode.commands.executeCommand("vscode.openWith", target, DesignerProvider.viewType);
    }),
    vscode.commands.registerCommand("covise.generate", async () => {
      const document = await currentDocument();
      if (!document) return;
      const ok = await designer.generate(document, silentPost, false, true);
      if (ok) void vscode.window.setStatusBarMessage("$(check) Covise: generated", 4000);
    }),
    vscode.commands.registerCommand("covise.run", async () => {
      const document = await currentDocument();
      if (!document) return;
      if (await designer.generate(document, silentPost)) await live.run(projectRoot(document).fsPath, document.getText());
    }),
    vscode.commands.registerCommand("covise.benchmark", async () => {
      const document = await currentDocument();
      if (document) await loads.benchmark(document, projectRoot(document).fsPath);
    }),
    vscode.commands.registerCommand("covise.estimateCapacity", async () => {
      const document = await currentDocument();
      if (document) await loads.estimate(document, projectRoot(document).fsPath);
    }),
    vscode.commands.registerCommand("covise.loadTest", async () => {
      const document = await currentDocument();
      if (document) await loads.loadTest(document, projectRoot(document).fsPath);
    }),
    vscode.commands.registerCommand("covise.stopLoad", async () => {
      const document = await currentDocument();
      if (document) await loads.stop(projectRoot(document).fsPath);
    }),
    vscode.commands.registerCommand("covise.startChallenge", () => challenges.start().catch((e: Error) => void vscode.window.showErrorMessage(e.message))),
    vscode.commands.registerCommand("covise.challengeHint", () => challenges.hint()),
    vscode.commands.registerCommand("covise.gradeChallenge", async () => {
      const document = await currentDocument();
      if (document) await challenges.grade(document, projectRoot(document).fsPath);
    }),
    vscode.commands.registerCommand("covise.injectFault", async () => {
      const document = await currentDocument();
      if (document) await chaos.inject(document, projectRoot(document).fsPath);
    }),
    vscode.commands.registerCommand("covise.clearFaults", async () => {
      const document = await currentDocument();
      if (document) await chaos.clear(projectRoot(document).fsPath);
    }),
    vscode.commands.registerCommand("covise.stop", async () => {
      const document = await currentDocument();
      if (document) await live.stop(projectRoot(document).fsPath);
    }),
    vscode.commands.registerCommand("covise.setupMcp", async () => {
      const document = await currentDocument();
      if (!document) return;
      const command = mcpCommand(context.extensionPath, projectRoot(document).fsPath);
      await vscode.env.clipboard.writeText(command);
      void vscode.window.showInformationMessage(
        "Copied a command that connects Claude Code to this system: run it in a terminal. Agents can then edit the design, generate, run, and read live metrics and traces (also while VS Code runs it).",
      );
    }),
  );

  return {
    readyCount: () => designer.readyCount,
    posted: (type) => designer.posted.get(type),
    dispatch: (message) => designer.dispatchToActive(message),
    runState: (root) => runner.state(root),
    liveSnapshot: (root) => live.snapshot(root),
    analyzeCode: (root: string) => analysis.run(root),
    lensRefreshes: () => lenses.liveRefreshes,
    benchmark: async (root, settings) => loads.benchmark(await vscode.workspace.openTextDocument(vscode.Uri.joinPath(vscode.Uri.file(root), "system.yaml")), root, settings),
    loadTest: async (root, rate, seconds) => loads.loadTest(await vscode.workspace.openTextDocument(vscode.Uri.joinPath(vscode.Uri.file(root), "system.yaml")), root, rate, seconds),
    stopLoad: (root) => loads.stop(root),
    estimateCapacity: async (root, expected) => loads.estimate(await vscode.workspace.openTextDocument(vscode.Uri.joinPath(vscode.Uri.file(root), "system.yaml")), root, expected ?? null),
    injectFault: async (root, request) => chaos.inject(await vscode.workspace.openTextDocument(vscode.Uri.joinPath(vscode.Uri.file(root), "system.yaml")), root, request),
    listFaults: (root) => chaos.list(root),
    startChallenge: async (id, root) => (await challenges.start(id, root))?.root,
    clearFaults: (root, id) => chaos.clear(root, id, false),
    mcpCommand: () => mcpCommand(context.extensionPath, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ""),
  };
}

/** The shell command that registers the bundled MCP server with Claude Code for one project. */
export function mcpCommand(extensionPath: string, root: string): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `claude mcp add covise -- node ${q(`${extensionPath}/dist/covise-mcp.mjs`)} --root ${q(root)}`;
}

/** VS Code waits for this promise: no load generator outlives the extension. */
export async function deactivate(): Promise<void> {
  await activeLoads?.dispose();
  await activeChaos?.dispose();
}
