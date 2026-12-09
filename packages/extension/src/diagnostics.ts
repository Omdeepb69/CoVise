import * as vscode from "vscode";
import { lint, locate, normalize, parseSystem, type Severity } from "@covise/core";
import { registry } from "@covise/blocks";
import { isSystemFile } from "./project";

const SEVERITY: Record<Severity, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
};

export function registerDiagnostics(context: vscode.ExtensionContext): void {
  const collection = vscode.languages.createDiagnosticCollection("covise");
  context.subscriptions.push(collection);

  const update = (document: vscode.TextDocument) => {
    if (!isSystemFile(document.uri)) return;
    const text = document.getText();
    const parsed = parseSystem(text);
    if (!parsed.ok) {
      const line = Math.max(0, (parsed.line ?? 1) - 1);
      collection.set(document.uri, [
        new vscode.Diagnostic(document.lineAt(Math.min(line, document.lineCount - 1)).range, parsed.error, vscode.DiagnosticSeverity.Error),
      ]);
      return;
    }
    const diagnostics = lint(normalize(parsed.model, registry)).map((d) => {
      const at = locate(text, d.target) ?? { start: 0, end: 0 };
      const range = new vscode.Range(document.positionAt(at.start), document.positionAt(Math.max(at.start, Math.min(at.end, at.start + 200))));
      const diagnostic = new vscode.Diagnostic(range, d.explain ? `${d.message}\n\n${d.explain}` : d.message, SEVERITY[d.severity]);
      diagnostic.source = "covise";
      diagnostic.code = d.code;
      return diagnostic;
    });
    collection.set(document.uri, diagnostics);
  };

  for (const document of vscode.workspace.textDocuments) update(document);
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(update),
    vscode.workspace.onDidChangeTextDocument((e) => update(e.document)),
    vscode.workspace.onDidCloseTextDocument((d) => collection.delete(d.uri)),
  );
}
