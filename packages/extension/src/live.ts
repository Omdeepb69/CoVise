import { stopLoad, type LiveSource } from "@covise/load";
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { normalize, parseSystem, type HostMessage, type LiveSnapshot } from "@covise/core";
import { registry } from "@covise/blocks";
import { LiveSession } from "@covise/live";
import type { Runner } from "./runner";

type Listener = (root: string, messages: HostMessage[]) => void;

interface Saved {
  port: number;
  token: string;
}

/**
 * One live session per project folder. The receiver's port and token are kept
 * in workspace state, so after a window reload a stack that is still running
 * keeps reaching the same address.
 */
export class LiveManager implements vscode.Disposable {
  private readonly sessions = new Map<string, LiveSession>();
  private readonly following = new Set<string>();
  private readonly listeners = new Set<Listener>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly runner: Runner,
    private readonly output: vscode.OutputChannel,
  ) {}

  onMessages(listener: Listener): vscode.Disposable {
    this.listeners.add(listener);
    return new vscode.Disposable(() => this.listeners.delete(listener));
  }

  private emit(root: string, messages: HostMessage[]): void {
    for (const l of this.listeners) l(root, messages);
  }

  private async session(root: string): Promise<LiveSession> {
    let session = this.sessions.get(root);
    if (session) return session;
    const key = `covise.live:${root}`;
    const saved = this.context.workspaceState.get<Saved>(key);
    const token = saved?.token ?? randomBytes(24).toString("hex");
    session = new LiveSession({
      root,
      token,
      port: saved?.port,
      onUpdate: (u) => {
        const messages: HostMessage[] = [{ type: "live", snapshot: u.snapshot }];
        if (u.traces.length || u.logs.length || u.events.length) messages.push({ type: "liveFeed", traces: u.traces, logs: u.logs, events: u.events });
        this.emit(root, messages);
      },
    });
    this.sessions.set(root, session);
    await session.listen();
    if (session.port !== saved?.port || !saved) await this.context.workspaceState.update(key, { port: session.port, token });
    return session;
  }

  setSystem(root: string, text: string): void {
    const session = this.sessions.get(root);
    if (!session) return;
    const parsed = parseSystem(text);
    if (parsed.ok) session.setSystem(normalize(parsed.model, registry));
  }

  async run(root: string, text: string): Promise<boolean> {
    const session = await this.session(root);
    this.setSystem(root, text);
    const ok = await this.runner.up(root, session.env());
    if (ok) {
      await session.follow({ fresh: true });
      await this.claim(root, session);
      this.following.add(root);
      this.onFollow?.(root);
    }
    return ok;
  }

  /** Called when a running stack is followed (run, or a designer attaching to it). */
  onFollow?: (root: string) => void;

  /** Called before the stack stops: load tests end as stopped, not failed. */
  beforeStop?: (root: string) => Promise<void>;

  async stop(root: string): Promise<void> {
    await this.beforeStop?.(root);
    // A load generator on the stack's network would keep compose from removing it.
    await stopLoad(root);
    await this.runner.down(root);
    this.sessions.get(root)?.pause();
    this.sessions.get(root)?.release();
    this.following.delete(root);
  }

  /** A designer opened: if the stack is already running, start (or keep) following it. */
  async attach(root: string, text: string): Promise<void> {
    if (this.following.has(root)) return;
    if ((await this.runner.refresh(root)) !== "running") return;
    const session = await this.session(root);
    this.setSystem(root, text);
    // The collector may still point at an older address or token: recreate just it if so.
    await this.runner.reconnectCollector(root, session.env());
    await session.follow({ fresh: true });
    await this.claim(root, session);
    this.following.add(root);
    this.onFollow?.(root);
    this.output.appendLine(`Live view attached to the running system in ${root}`);
  }

  /** Let other tools (the Covise MCP server) read this live data: see .covise/live.json. */
  private async claim(root: string, session: LiveSession): Promise<void> {
    try {
      await session.claim("vscode");
    } catch (error) {
      this.output.appendLine(`Could not share live data with other tools: ${(error as Error).message}`);
    }
  }

  /** Everything a newly opened designer needs to show the session so far. */
  catchUp(root: string): HostMessage[] {
    const session = this.sessions.get(root);
    if (!session) return [{ type: "live", snapshot: null }];
    const store = session.store;
    return [
      { type: "live", snapshot: session.snapshot() },
      {
        type: "liveFeed",
        reset: true,
        traces: store.summaries().slice(-300),
        logs: store.recentLogs().slice(-1500),
        events: store.recentEvents(),
      },
    ];
  }

  trace(root: string, traceId: string): HostMessage {
    return { type: "trace", traceId, spans: this.sessions.get(root)?.trace(traceId) ?? null };
  }

  viewAt(root: string, at: number | null): void {
    this.sessions.get(root)?.setViewAt(at);
  }

  /** Live data for load tests: always the present moment, even while the canvas is rewound. */
  source(root: string): LiveSource | undefined {
    const session = this.sessions.get(root);
    if (!session || !this.following.has(root)) return undefined;
    return {
      snapshot: async () => session.store.snapshot(),
      summaries: async () => session.store.summaries(),
      trace: async (id) => session.store.trace(id),
    };
  }

  snapshot(root: string): LiveSnapshot | undefined {
    return this.sessions.get(root)?.snapshot();
  }

  dispose(): void {
    for (const s of this.sessions.values()) void s.close();
    this.sessions.clear();
    this.listeners.clear();
  }
}
