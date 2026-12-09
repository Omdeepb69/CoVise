import { existsSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { CHAOS_FILE, normalize, parseSystem, type FaultKind, type NormalizedSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { ChaosError, ChaosRunner, CHAOS_LIMITS, isNetworkFault, type Fault, type FaultRequest } from "@covise/chaos";
import type { Runner } from "./runner";

const KINDS: { kind: FaultKind; label: string; detail: string }[] = [
  { kind: "crash", label: "Crash one replica", detail: "Kill one container of a block; it comes back when the fault ends." },
  { kind: "stop", label: "Stop a block", detail: "Stop every replica of a block." },
  { kind: "pause", label: "Pause a block", detail: "Freeze it: it accepts connections but answers nothing, like a hung process." },
  { kind: "latency", label: "Slow a connection", detail: "Add delay to what one block sends another." },
  { kind: "loss", label: "Drop packets on a connection", detail: "Lose a share of what one block sends another." },
];

/**
 * Chaos testing from VS Code: inject a fault on the running stack, watch the diagram, take it back.
 * Faults are recorded in .covise/chaos.json, so the MCP server sees and can clear them too.
 */
export class ChaosCommands {
  private readonly runners = new Map<string, ChaosRunner>();

  constructor(private readonly runner: Runner) {
    // Faults whose time ran out while no tool was watching are reverted on start.
    // Expired ones are reverted while VS Code runs too, whoever injected them.
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const runner = this.chaos(folder.uri.fsPath);
      if (existsSync(join(folder.uri.fsPath, CHAOS_FILE))) void runner.reconcile().catch(() => undefined);
    }
  }

  /** A stack is running at root: revert its expired faults on time from now on, wherever its folder is. */
  track(root: string): void {
    void this.chaos(root).reconcile().catch(() => undefined);
  }

  chaos(root: string): ChaosRunner {
    let r = this.runners.get(root);
    if (!r) {
      r = new ChaosRunner(root);
      r.watch();
      this.runners.set(root, r);
    }
    return r;
  }

  private system(document: vscode.TextDocument): NormalizedSystem | undefined {
    const parsed = parseSystem(document.getText());
    if (!parsed.ok) {
      void vscode.window.showErrorMessage(`system.yaml: ${parsed.error}`);
      return undefined;
    }
    return normalize(parsed.model, registry);
  }

  /** Asks what to break when no request is given. */
  private async ask(system: NormalizedSystem): Promise<FaultRequest | undefined> {
    const picked = await vscode.window.showQuickPick(KINDS.map((k) => ({ label: k.label, detail: k.detail, fault: k.kind })), { title: "Inject a fault", placeHolder: "What should go wrong?" });
    if (!picked) return undefined;
    const kind = picked.fault;
    const req: FaultRequest = { kind };
    if (!isNetworkFault(kind)) {
      const blocks = system.nodes.filter((n) => !(n.type === "external-api" && n.config.mode === "real"));
      const b = await vscode.window.showQuickPick(blocks.map((n) => ({ label: n.id, description: n.manifest.label })), { title: picked.label, placeHolder: "Which block?" });
      if (!b) return undefined;
      req.block = b.label;
    } else {
      const edges = system.edges.filter((e) => {
        const from = system.nodes.find((n) => n.id === e.from);
        const to = system.nodes.find((n) => n.id === e.to);
        return from?.type !== "external-api" && !(to?.type === "external-api" && to.config.mode === "real");
      });
      const e = await vscode.window.showQuickPick(
        edges.map((x) => ({ label: `${x.from} → ${x.to}`, description: x.protocol, from: x.from, to: x.to })),
        { title: picked.label, placeHolder: "Which connection?" },
      );
      if (!e) return undefined;
      req.from = e.from;
      req.to = e.to;
      const number = async (prompt: string, value: string, max: number) => {
        const v = await vscode.window.showInputBox({ title: picked.label, prompt, value, validateInput: (s) => (/^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= max ? undefined : `A whole number from 1 to ${max}`) });
        return v === undefined ? undefined : Number(v);
      };
      if (kind === "latency") req.ms = await number("Added delay in milliseconds", "200", CHAOS_LIMITS.maxDelayMs);
      else req.percent = await number("Share of packets lost, in percent", "30", 100);
      if ((kind === "latency" ? req.ms : req.percent) === undefined) return undefined;
    }
    const fallback = kind === "crash" ? CHAOS_LIMITS.defaultCrashSeconds : CHAOS_LIMITS.defaultSeconds;
    const s = await vscode.window.showInputBox({
      title: picked.label,
      prompt: "Seconds until it reverts by itself",
      value: String(fallback),
      validateInput: (v) => (/^\d+$/.test(v) && Number(v) >= CHAOS_LIMITS.minSeconds && Number(v) <= CHAOS_LIMITS.maxSeconds ? undefined : `From ${CHAOS_LIMITS.minSeconds} to ${CHAOS_LIMITS.maxSeconds}`),
    });
    if (s === undefined) return undefined;
    req.seconds = Number(s);
    return req;
  }

  async inject(document: vscode.TextDocument, root: string, request?: FaultRequest): Promise<Fault | undefined> {
    if ((await this.runner.refresh(root)) !== "running") {
      void vscode.window.showWarningMessage("Run the system first: faults go into the running stack.");
      return undefined;
    }
    const system = this.system(document);
    if (!system) return undefined;
    const req = request ?? (await this.ask(system));
    if (!req) return undefined;
    try {
      const f = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Covise: injecting the fault…" }, () => this.chaos(root).inject(system, req));
      const seconds = Math.round((f.expiresAt - f.startedAt) / 1000);
      void vscode.window.showWarningMessage(`Covise: ${f.summary}, for ${seconds} s. It reverts by itself.`, "Take it back").then((c) => c && void this.clear(root, f.id));
      return f;
    } catch (e) {
      if (request) throw e;
      void vscode.window.showErrorMessage(e instanceof ChaosError ? e.message : `Could not inject the fault: ${(e as Error).message}`);
      return undefined;
    }
  }

  async list(root: string): Promise<Fault[]> {
    return this.chaos(root).list();
  }

  /** Takes back one fault, or every one (also ones another tool injected). */
  async clear(root: string, id?: string, notify = true): Promise<Fault[]> {
    const cleared = await this.chaos(root).clear(id);
    if (!id && notify) void vscode.window.showInformationMessage(cleared.length ? `Covise: took back ${cleared.length} fault${cleared.length === 1 ? "" : "s"}.` : "Covise: no faults were in effect.");
    return cleared;
  }

  /** Faults this window injected end with it; network faults would end on time regardless. */
  async dispose(): Promise<void> {
    for (const [, r] of this.runners) {
      await r.releaseOwn().catch(() => undefined);
      r.dispose();
    }
  }
}
