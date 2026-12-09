import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { applyOps, normalize, OpError, parseSystem, type HostMessage, type WebviewMessage } from "@covise/core";
import { registry } from "@covise/blocks";
import { locateCode } from "@covise/codegen";
import { generateProject, projectRoot } from "./project";
import type { Runner } from "./runner";
import type { LiveManager } from "./live";

type FocusTarget = { kind: "node"; id: string } | { kind: "edge"; index: number };

export class DesignerProvider implements vscode.CustomTextEditorProvider {
  static readonly viewType = "covise.designer";
  private readonly panels = new Map<string, { root: string; panels: Set<vscode.WebviewPanel> }>();
  private active?: { document: vscode.TextDocument; panel: vscode.WebviewPanel; dispatch: (m: WebviewMessage) => Promise<void> };
  readyCount = 0;
  /** What has been posted to webviews, by message type: lets integration tests see the host→webview path. */
  private readonly generated = new vscode.EventEmitter<string>();
  /** Fires with the project root after a successful generate. */
  readonly onGenerated = this.generated.event;
  private readonly readyPanels = new WeakSet<vscode.WebviewPanel>();
  private readonly pendingFocus = new Map<string, FocusTarget>();
  readonly posted = new Map<HostMessage["type"], { count: number; last: HostMessage }>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly runner: Runner,
    private readonly live: LiveManager,
    private readonly output: vscode.OutputChannel,
  ) {
    context.subscriptions.push(
      runner.onChange((root, state) => this.broadcast(root, [{ type: "runState", state }])),
      live.onMessages((root, messages) => this.broadcast(root, messages)),
    );
  }

  private broadcast(root: string, messages: HostMessage[]): void {
    for (const entry of this.panels.values()) {
      if (entry.root !== root) continue;
      for (const panel of entry.panels) for (const m of messages) this.postTo(panel, m);
    }
  }

  private postTo(panel: vscode.WebviewPanel, message: HostMessage): void {
    const seen = this.posted.get(message.type);
    this.posted.set(message.type, { count: (seen?.count ?? 0) + 1, last: message });
    void panel.webview.postMessage(message);
  }

  /** Open the designer for systemUri with a block or connection selected. */
  async reveal(systemUri: vscode.Uri, target: FocusTarget): Promise<void> {
    const key = systemUri.toString();
    const ready = [...(this.panels.get(key)?.panels ?? [])].filter((p) => this.readyPanels.has(p));
    if (ready.length) {
      ready[0]!.reveal();
      for (const panel of ready) this.postTo(panel, { type: "focus", target });
      return;
    }
    // A new panel: focus once its webview has the document.
    this.pendingFocus.set(key, target);
    await vscode.commands.executeCommand("vscode.openWith", systemUri, DesignerProvider.viewType);
  }

  activeDocument(): vscode.TextDocument | undefined {
    return this.active?.document;
  }

  /** Routes a message through the same handler the webview uses. For integration tests. */
  async dispatchToActive(message: WebviewMessage): Promise<void> {
    if (!this.active) throw new Error("No active designer panel.");
    await this.active.dispatch(message);
  }

  async resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): Promise<void> {
    const key = document.uri.toString();
    const webviewRoot = vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview");
    panel.webview.options = { enableScripts: true, localResourceRoots: [webviewRoot] };
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, "media", "logo-small.svg");
    panel.webview.html = this.html(panel.webview, webviewRoot);

    const entry = this.panels.get(key) ?? { root: projectRoot(document).fsPath, panels: new Set<vscode.WebviewPanel>() };
    entry.panels.add(panel);
    this.panels.set(key, entry);
    const post = (message: HostMessage) => this.postTo(panel, message);
    const sendDocument = () => post({ type: "document", text: document.getText(), version: document.version });

    const dispatch = async (message: WebviewMessage) => {
      await this.handle(message, document, post, sendDocument);
      if (message.type !== "ready") return;
      this.readyPanels.add(panel);
      const focus = this.pendingFocus.get(key);
      this.pendingFocus.delete(key);
      if (focus) post({ type: "focus", target: focus });
    };
    this.active = { document, panel, dispatch };

    const subscriptions: vscode.Disposable[] = [
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.toString() !== key || !e.contentChanges.length) return;
        sendDocument();
        this.live.setSystem(entry.root, document.getText());
      }),
      panel.onDidChangeViewState(() => {
        if (panel.active) this.active = { document, panel, dispatch };
        else if (this.active?.panel === panel) this.active = undefined;
      }),
      panel.webview.onDidReceiveMessage(dispatch),
    ];

    panel.onDidDispose(() => {
      for (const s of subscriptions) s.dispose();
      entry.panels.delete(panel);
      if (!entry.panels.size) this.panels.delete(key);
      if (this.active?.panel === panel) this.active = undefined;
    });
  }

  private async handle(
    message: WebviewMessage,
    document: vscode.TextDocument,
    post: (m: HostMessage) => void,
    sendDocument: () => void,
  ): Promise<void> {
    const root = projectRoot(document).fsPath;
    switch (message.type) {
      case "ready":
        this.readyCount++;
        sendDocument();
        post({ type: "runState", state: await this.runner.refresh(root) });
        try {
          await this.live.attach(root, document.getText());
        } catch (error) {
          this.output.appendLine(`Live view could not attach: ${String(error)}`);
        }
        for (const m of this.live.catchUp(root)) post(m);
        break;
      case "ops":
        await this.applyOps(document, message.ops, post, sendDocument);
        break;
      case "generate":
        await this.generate(document, post, message.force, true);
        break;
      case "run": {
        const generated = await this.generate(document, post, false);
        if (generated) await this.live.run(root, document.getText());
        break;
      }
      case "stop":
        await this.live.stop(root);
        break;
      case "getTrace":
        post(this.live.trace(root, message.traceId));
        break;
      case "liveAt":
        this.live.viewAt(root, message.at);
        break;
      case "openText":
        await vscode.commands.executeCommand("vscode.openWith", document.uri, "default", { viewColumn: vscode.ViewColumn.Beside });
        break;
      case "openCode":
        await this.openCode(document, message.target);
        break;
      case "openUrl":
        if (/^https?:\/\/localhost(:\d+)?\//.test(message.url)) await vscode.env.openExternal(vscode.Uri.parse(message.url));
        break;
    }
  }

  private async applyOps(
    document: vscode.TextDocument,
    ops: Extract<WebviewMessage, { type: "ops" }>["ops"],
    post: (m: HostMessage) => void,
    sendDocument: () => void,
  ): Promise<void> {
    let next: string;
    try {
      next = applyOps(document.getText(), ops);
    } catch (error) {
      post({ type: "error", message: error instanceof OpError ? error.message : `Could not apply the change: ${String(error)}` });
      sendDocument();
      return;
    }
    if (next === document.getText()) return;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), next);
    const ok = await vscode.workspace.applyEdit(edit);
    if (!ok) {
      post({ type: "error", message: "VS Code rejected the edit. Is the file read-only?" });
      sendDocument();
    }
  }

  /** offerApply: after a plain Generate (not Run), offer to apply the changes to a running system. */
  async generate(document: vscode.TextDocument, post: (m: HostMessage) => void, force = false, offerApply = false): Promise<boolean> {
    const summary = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: "Covise: generating" },
      () => generateProject(document, this.output, force),
    );
    post({ type: "generated", summary });
    if (!summary.ok) return false;
    this.generated.fire(projectRoot(document).fsPath);
    if (summary.conflicts.length && !force) {
      const choice = await vscode.window.showWarningMessage(
        `${summary.conflicts.length} generated file${summary.conflicts.length === 1 ? " was" : "s were"} edited by hand and kept. Move your changes into app/, or overwrite them.`,
        "Show files",
        "Overwrite",
      );
      if (choice === "Show files") this.output.show();
      if (choice === "Overwrite") return this.generate(document, post, true, offerApply);
    }
    // A running system keeps running the previous version until compose recreates what changed.
    const root = projectRoot(document).fsPath;
    if (offerApply && summary.written + summary.created + summary.removed > 0 && this.runner.state(root) === "running") {
      void vscode.window
        .showInformationMessage(
          "The system is still running the previous version. Apply the changes? Only the containers whose code or settings changed are rebuilt and restarted.",
          "Apply now",
        )
        .then(async (choice) => {
          if (choice) await this.live.run(root, document.getText());
        });
    }
    return true;
  }

  /** Open a block's code or configuration, or the line where a service uses a connection. */
  private async openCode(document: vscode.TextDocument, target: FocusTarget): Promise<void> {
    const parsed = parseSystem(document.getText());
    if (!parsed.ok) {
      void vscode.window.showWarningMessage("Fix the errors in system.yaml first: Covise cannot read the design.");
      return;
    }
    const root = projectRoot(document).fsPath;
    const read = (path: string) => {
      try {
        return readFileSync(join(root, path), "utf8");
      } catch {
        return undefined;
      }
    };
    const list = (path: string) => {
      try {
        return readdirSync(join(root, path));
      } catch {
        return [];
      }
    };
    const found = locateCode(normalize(parsed.model, registry), target, read, list);
    if (!found) {
      const what = target.kind === "node" ? target.id : "This connection";
      const choice = await vscode.window.showInformationMessage(`${what} has no code yet. Generate the system first.`, "Generate");
      if (choice) await vscode.commands.executeCommand("covise.generate");
      return;
    }
    const at = new vscode.Position(found.line, 0);
    const editor = await vscode.window.showTextDocument(vscode.Uri.file(join(root, found.path)), {
      viewColumn: vscode.ViewColumn.Beside,
      preview: false,
      selection: new vscode.Range(at, at),
    });
    editor.revealRange(new vscode.Range(at, at), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    if (found.note) void vscode.window.showInformationMessage(found.note);
  }

  private html(webview: vscode.Webview, root: vscode.Uri): string {
    const nonce = randomBytes(16).toString("base64");
    const script = webview.asWebviewUri(vscode.Uri.joinPath(root, "webview.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(root, "webview.css"));
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${webview.cspSource} data:`,
      `font-src ${webview.cspSource}`,
    ].join("; ");
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="stylesheet" href="${style}" />
<title>Covise Designer</title>
</head>
<body>
<div id="root"></div>
<script type="module" nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }
}
