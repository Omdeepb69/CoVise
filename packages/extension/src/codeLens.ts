import * as vscode from "vscode";
import { lensesFor, lensLine } from "@covise/analysis";
import { normalize, parseSystem, type LiveSnapshot, type NormalizedSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import type { CodeAnalysis } from "./codeAnalysis";

export const REVEAL_COMMAND = "covise.revealOnDiagram";

/**
 * Above each function in services/<block>/app/*.py: the diagram connection it implements and,
 * while the system runs, that route's or connection's live numbers. Built from the last code
 * analysis (run on save), re-anchored on the function's current line, so lenses follow edits.
 */
export class CoviseLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private readonly disposables: vscode.Disposable[] = [];
  private lastLiveRefresh = 0;
  /** Refreshes caused by live updates, for tests. */
  liveRefreshes = 0;
  private liveTimer?: NodeJS.Timeout;

  constructor(
    private readonly analysis: CodeAnalysis,
    private readonly snapshot: (root: string) => LiveSnapshot | undefined,
    onLive: (listener: () => void) => vscode.Disposable,
  ) {
    this.disposables.push(
      this.changed,
      analysis.onDidAnalyze(() => this.changed.fire()),
      // Snapshots tick every second: refresh the numbers at most every 3 s.
      onLive(() => {
        if (this.liveTimer) return;
        const wait = Math.max(0, this.lastLiveRefresh + 3000 - Date.now());
        this.liveTimer = setTimeout(() => {
          this.liveTimer = undefined;
          this.lastLiveRefresh = Date.now();
          this.liveRefreshes++;
          this.changed.fire();
        }, wait);
      }),
    );
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const m = /^(.*)[\\/]services[\\/]([^\\/]+)[\\/](app[\\/].*\.py)$/.exec(document.uri.fsPath);
    if (!m) return [];
    const [, root, service, file] = m as unknown as [string, string, string, string];
    const analysis = this.analysis.last.get(root);
    const design = this.analysis.designs.get(root);
    if (!analysis?.facts || !design) return [];
    // The live numbers are keyed by the open system.yaml, which may have unsaved edits.
    const yaml = vscode.Uri.joinPath(vscode.Uri.file(root), "system.yaml");
    const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === yaml.fsPath);
    let current: NormalizedSystem | undefined = design.system;
    if (open?.isDirty) {
      const parsed = parseSystem(open.getText());
      current = parsed.ok ? normalize(parsed.model, registry) : undefined;
    }
    const lenses = lensesFor(design.system, design.services, analysis.facts, service, file.replace(/\\/g, "/"), current ? this.snapshot(root) : undefined, current ?? design.system);
    const lines = document.getText().split(/\r?\n/);
    const out: vscode.CodeLens[] = [];
    const anchors = new Map<string, number | undefined>();
    for (const lens of lenses) {
      const key = `${lens.function}@${lens.line}`;
      if (!anchors.has(key)) anchors.set(key, lensLine(lines, lens.function, lens.line));
      const line = anchors.get(key);
      if (line === undefined) continue;
      out.push(
        new vscode.CodeLens(new vscode.Range(line, 0, line, 0), {
          title: lens.title,
          tooltip: lens.tooltip,
          command: REVEAL_COMMAND,
          arguments: [vscode.Uri.joinPath(vscode.Uri.file(root), "system.yaml"), lens.target],
        }),
      );
    }
    return out;
  }

  dispose(): void {
    clearTimeout(this.liveTimer);
    for (const d of this.disposables) d.dispose();
  }
}
