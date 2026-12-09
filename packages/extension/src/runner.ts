import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import type { RunState } from "@covise/core";
import { missingSecrets, secretPlaceholders } from "@covise/live";

type Listener = (root: string, state: RunState) => void;

export { missingSecrets };

/** Placeholders for commands that never use the secrets (ps, down), so a missing key cannot block stopping. */
const placeholders = secretPlaceholders;

export class Runner implements vscode.Disposable {
  private readonly states = new Map<string, RunState>();
  private readonly listeners = new Set<Listener>();

  constructor(private readonly output: vscode.OutputChannel) {}

  onChange(listener: Listener): vscode.Disposable {
    this.listeners.add(listener);
    return new vscode.Disposable(() => this.listeners.delete(listener));
  }

  state(root: string): RunState {
    return this.states.get(root) ?? "unknown";
  }

  private set(root: string, state: RunState): void {
    this.states.set(root, state);
    for (const l of this.listeners) l(root, state);
  }

  private compose(root: string, args: string[], stream: boolean, env?: Record<string, string>): Promise<{ code: number; stdout: string }> {
    return new Promise((resolve) => {
      const child = spawn("docker", ["compose", ...args], { cwd: root, env: { ...process.env, ...env } });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stream) this.output.append(chunk.toString());
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stream) this.output.append(chunk.toString());
      });
      child.on("error", (error) => {
        this.output.appendLine(`Could not start docker: ${error.message}`);
        resolve({ code: -1, stdout });
      });
      child.on("close", (code) => resolve({ code: code ?? -1, stdout }));
    });
  }

  async refresh(root: string): Promise<RunState> {
    if (!existsSync(join(root, "docker-compose.yml"))) {
      this.set(root, "stopped");
      return "stopped";
    }
    const current = this.states.get(root);
    if (current === "starting" || current === "stopping") return current;
    const { code, stdout } = await this.compose(root, ["ps", "-q"], false, placeholders(root));
    const state: RunState = code === 0 ? (stdout.trim() ? "running" : "stopped") : "unknown";
    this.set(root, state);
    return state;
  }

  async up(root: string, env?: Record<string, string>): Promise<boolean> {
    if (!existsSync(join(root, "docker-compose.yml"))) {
      void vscode.window.showWarningMessage("Generate the system before running it.");
      return false;
    }
    const missing = missingSecrets(root);
    if (missing.length) {
      const names = missing.map((m) => m.name).join(", ");
      this.output.appendLine(`\nNot starting: ${missing.map((m) => `${m.name} is not set (${m.message})`).join("; ")}.`);
      void vscode.window
        .showErrorMessage(`Set ${names} in the .env file next to system.yaml before running. Real third-party API keys are never written by Covise.`, "Open .env")
        .then(async (choice) => {
          if (!choice) return;
          const uri = vscode.Uri.file(join(root, ".env"));
          if (!existsSync(uri.fsPath)) await vscode.workspace.fs.writeFile(uri, Buffer.from(missing.map((m) => `${m.name}=\n`).join("")));
          await vscode.window.showTextDocument(uri);
        });
      return false;
    }
    this.set(root, "starting");
    this.output.show(true);
    this.output.appendLine(`\n$ docker compose up -d --build --wait   (${root})`);
    const { code } = await this.compose(root, ["up", "-d", "--build", "--wait", "--remove-orphans"], true, env);
    if (code !== 0) {
      this.set(root, "stopped");
      await this.refresh(root);
      void vscode.window.showErrorMessage("The system did not become healthy. See the Covise output for the failing container.", "Show output").then((choice) => {
        if (choice) this.output.show();
      });
      return false;
    }
    this.set(root, "running");
    return true;
  }

  /** Point a running collector at the live view again. A no-op when nothing changed. */
  async reconnectCollector(root: string, env: Record<string, string>): Promise<void> {
    await this.compose(root, ["up", "-d", "--no-deps", "otel-collector"], false, env);
  }

  async down(root: string): Promise<void> {
    this.set(root, "stopping");
    this.output.appendLine(`\n$ docker compose down   (${root})`);
    await this.compose(root, ["down", "--remove-orphans"], true, placeholders(root));
    this.set(root, "stopped");
  }

  dispose(): void {
    this.listeners.clear();
  }
}
