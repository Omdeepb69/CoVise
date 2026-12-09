import * as vscode from "vscode";
import { parseSystem, type GenerateSummary } from "@covise/core";
import { registry } from "@covise/blocks";
import { generate, writeFiles } from "@covise/codegen";

export function projectRoot(document: vscode.TextDocument): vscode.Uri {
  return vscode.Uri.joinPath(document.uri, "..");
}

export function isSystemFile(uri: vscode.Uri): boolean {
  return /(^|[\\/.])system\.yaml$/.test(uri.path);
}

export async function generateProject(document: vscode.TextDocument, output: vscode.OutputChannel, force = false): Promise<GenerateSummary> {
  const at = Date.now();
  const parsed = parseSystem(document.getText());
  if (!parsed.ok) return { at, ok: false, written: 0, created: 0, removed: 0, conflicts: [], message: `system.yaml: ${parsed.error}` };

  const result = generate(parsed.model, registry);
  if (!result.ok) {
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    return { at, ok: false, written: 0, created: 0, removed: 0, conflicts: [], message: `Fix ${errors.length} error${errors.length === 1 ? "" : "s"} in the design first: ${errors[0]?.message ?? ""}` };
  }
  if (document.isDirty) await document.save();
  const root = projectRoot(document).fsPath;
  const report = await writeFiles(root, result.files, { force });

  output.appendLine(`[${new Date(at).toLocaleTimeString()}] Generate ${parsed.model.name} in ${root}${force ? " (overwrite)" : ""}`);
  const section = (label: string, items: string[]) => items.length && output.appendLine(`  ${label} (${items.length}):\n${items.map((i) => `    ${i}`).join("\n")}`);
  section("written", report.written);
  section("created (yours from now on)", report.created);
  section("appended stubs to", report.appended);
  section("not recreated because you deleted them", report.declined);
  section("removed", report.removed);
  if (report.conflicts.length) {
    output.appendLine(`  kept because you edited them (${report.conflicts.length}):`);
    for (const c of report.conflicts) output.appendLine(`    ${c.path}: ${c.reason}`);
  }
  output.appendLine(`  unchanged: ${report.unchanged.length}`);

  return {
    at,
    ok: true,
    written: report.written.length,
    created: report.created.length + report.appended.length,
    removed: report.removed.length,
    conflicts: report.conflicts.map((c) => c.path),
  };
}
