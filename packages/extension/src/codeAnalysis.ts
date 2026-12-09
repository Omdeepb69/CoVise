import * as vscode from "vscode";
import { locate, normalize, parseSystem, type NormalizedSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { pythonSymbols, type PyService } from "@covise/codegen";
import { analyzeProject, type Analysis, type CodeFinding } from "@covise/analysis";
import { isSystemFile } from "./project";

const SEVERITY = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
} as const;

/**
 * Checks the code in services/<block>/app against system.yaml, in the background: on activation,
 * when system.yaml or a Python file under services/ is saved, and after generate. Findings go to
 * the Problems panel, in their own collection so the design lint does not wipe them.
 */
export class CodeAnalysis implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection("covise-code");
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly runs = new Map<string, number>();
  private readonly disposables: vscode.Disposable[] = [];
  private warnedUnavailable = false;
  /** The last result per project root, for tests and the API. */
  readonly last = new Map<string, Analysis>();
  /** The design each last analysis was judged against, for the code lenses. */
  readonly designs = new Map<string, { system: NormalizedSystem; services: PyService[] }>();
  private readonly changed = new vscode.EventEmitter<string>();
  /** Fires with the project root after each analysis. */
  readonly onDidAnalyze = this.changed.event;

  constructor(private readonly output: vscode.OutputChannel) {
    this.disposables.push(
      this.collection,
      vscode.workspace.onDidSaveTextDocument((d) => {
        const root = this.rootFor(d.uri);
        if (root) this.schedule(root);
      }),
    );
    void vscode.workspace.findFiles("**/system.yaml", "**/node_modules/**", 20).then((files) => {
      for (const f of files) this.schedule(vscode.Uri.joinPath(f, "..").fsPath);
    });
  }

  /** The project a saved file belongs to: system.yaml itself, or a .py under <root>/services/. */
  private rootFor(uri: vscode.Uri): string | undefined {
    if (isSystemFile(uri)) return vscode.Uri.joinPath(uri, "..").fsPath;
    const m = /^(.*)[\\/]services[\\/][^\\/]+[\\/]app[\\/].*\.py$/.exec(uri.fsPath);
    return m?.[1];
  }

  schedule(root: string, delayMs = 400): void {
    clearTimeout(this.timers.get(root));
    this.timers.set(root, setTimeout(() => void this.run(root), delayMs));
  }

  async run(root: string): Promise<Analysis | undefined> {
    const run = (this.runs.get(root) ?? 0) + 1;
    this.runs.set(root, run);
    const yamlUri = vscode.Uri.joinPath(vscode.Uri.file(root), "system.yaml");
    let text: string;
    try {
      text = new TextDecoder().decode(await vscode.workspace.fs.readFile(yamlUri));
    } catch {
      return undefined;
    }
    const parsed = parseSystem(text);
    if (!parsed.ok) return undefined;
    let analysis: Analysis;
    const system = normalize(parsed.model, registry);
    try {
      analysis = await analyzeProject(root, system);
    } catch (e) {
      this.output.appendLine(`[code analysis] ${(e as Error).message}`);
      return undefined;
    }
    if (this.runs.get(root) !== run) return undefined; // a newer run started meanwhile
    if (!analysis.available) {
      if (!this.warnedUnavailable) this.output.appendLine(`[code analysis] ${analysis.runner}`);
      this.warnedUnavailable = true;
    }
    this.last.set(root, analysis);
    this.designs.set(root, { system, services: pythonSymbols(system) });
    this.publish(root, yamlUri, text, analysis.findings);
    this.changed.fire(root);
    return analysis;
  }

  private publish(root: string, yamlUri: vscode.Uri, text: string, findings: CodeFinding[]): void {
    // Replace everything this project had before.
    this.collection.forEach((uri) => {
      if (uri.fsPath === yamlUri.fsPath || uri.fsPath.startsWith(vscode.Uri.joinPath(vscode.Uri.file(root), "services").fsPath)) this.collection.delete(uri);
    });
    const byFile = new Map<string, vscode.Diagnostic[]>();
    const doc = yamlUri.fsPath;
    const lineIndex = text.split("\n");
    for (const f of findings) {
      let file = doc;
      let range: vscode.Range;
      if (f.at) {
        file = vscode.Uri.joinPath(vscode.Uri.file(root), f.at.file).fsPath;
        range = new vscode.Range(f.at.line - 1, 0, f.at.line - 1, 1000);
      } else {
        const at = locate(text, f.edge ? { kind: "edge", index: f.edge.index } : { kind: "node", id: f.node }) ?? { start: 0, end: 0 };
        range = new vscode.Range(position(lineIndex, at.start), position(lineIndex, Math.max(at.start, Math.min(at.end, at.start + 200))));
      }
      const d = new vscode.Diagnostic(range, f.explain ? `${f.message}\n\n${f.explain}` : f.message, SEVERITY[f.severity]);
      d.source = "covise";
      d.code = f.code;
      byFile.set(file, [...(byFile.get(file) ?? []), d]);
    }
    for (const [file, list] of byFile) this.collection.set(vscode.Uri.file(file), list);
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    for (const d of this.disposables) d.dispose();
    this.changed.dispose();
  }
}

function position(lines: string[], offset: number): vscode.Position {
  let line = 0;
  while (line < lines.length - 1 && offset > lines[line]!.length) {
    offset -= lines[line]!.length + 1;
    line++;
  }
  return new vscode.Position(line, Math.max(0, offset));
}
