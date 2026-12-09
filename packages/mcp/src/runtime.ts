import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { LiveSnapshot, TraceSpan, TraceSummary } from "@covise/core";
import {
  compose,
  listContainers,
  LiveApiClient,
  LiveSession,
  missingSecrets,
  processAlive,
  readOwner,
  secretPlaceholders,
  type ContainerRow,
} from "@covise/live";
import { ToolError, type Project } from "./project.js";

/** Live data, read in this process or through the owner's API. */
export interface LiveReader {
  owner: "this server" | "vscode" | "another Covise MCP server";
  snapshot(): Promise<LiveSnapshot>;
  summaries(): Promise<TraceSummary[]>;
  trace(traceId: string): Promise<TraceSpan[] | undefined>;
}

export type RunPhase = "stopped" | "starting" | "running" | "failed";

/** Starts, stops and watches the project's stack. Logs go to stderr: stdout is the protocol. */
export class Runtime {
  private session?: LiveSession;
  private phase: RunPhase = "stopped";
  private starting?: Promise<void>;
  private output: string[] = [];
  private failure?: string;

  constructor(private readonly project: Project) {}

  private get root(): string {
    return this.project.root;
  }

  private log(line: string): void {
    process.stderr.write(`[covise-mcp] ${line}\n`);
  }

  private record(chunk: string): void {
    this.output.push(...chunk.split(/\r?\n/).filter(Boolean));
    if (this.output.length > 200) this.output = this.output.slice(-200);
  }

  async containers(): Promise<ContainerRow[]> {
    if (!existsSync(join(this.root, "docker-compose.yml"))) return [];
    return listContainers(this.root);
  }

  private async running(): Promise<boolean> {
    return (await this.containers()).some((c) => c.state === "running");
  }

  async status(): Promise<{ phase: RunPhase; failure?: string; output?: string[]; containers: ContainerRow[] }> {
    const containers = await this.containers();
    if (this.phase === "stopped" && containers.some((c) => c.state === "running")) this.phase = "running";
    if (this.phase === "running" && !containers.some((c) => c.state === "running")) this.phase = "stopped";
    return {
      phase: this.phase,
      ...(this.failure ? { failure: this.failure, output: this.output.slice(-40) } : {}),
      containers,
    };
  }

  private async apply(): Promise<{ phase: RunPhase; message: string }> {
    const session = await this.ensureSession();
    this.output = [];
    this.log(`docker compose up in ${this.root} (applying changes to the running system)`);
    const result = await compose(this.root, ["up", "-d", "--build", "--wait", "--remove-orphans"], {
      env: session.env(),
      onOutput: (chunk) => this.record(chunk),
    });
    if (result.code !== 0) {
      this.failure = "Applying the changes failed: the system did not become healthy. output holds the end of docker compose's output.";
      return { phase: "failed", message: this.failure };
    }
    return { phase: "running", message: "Already running: applied the changes. Only containers whose code or settings changed were rebuilt and restarted." };
  }

  /** A session listening where the collector already sends, if a previous owner left that behind. */
  private async ensureSession(): Promise<LiveSession> {
    if (this.session) return this.session;
    const previous = readOwner(this.root);
    const session = new LiveSession({
      root: this.root,
      token: previous?.receiver.token ?? randomBytes(24).toString("hex"),
      port: previous?.receiver.port,
    });
    await session.listen();
    this.session = session;
    return session;
  }

  /**
   * Start the stack, or take over watching it if it already runs and nobody watches it.
   * Waits up to waitMs for it to become healthy, then returns either way: poll status.
   */
  async run(waitMs: number): Promise<{ phase: RunPhase; message: string }> {
    if (this.starting) return this.wait(waitMs);
    const owner = await this.liveOwner();
    if (await this.running()) {
      if (owner && owner.pid !== process.pid) {
        return { phase: "running", message: `Already running, watched by ${owner.by === "vscode" ? "VS Code" : "another Covise MCP server"}. The live tools read its data.` };
      }
      await this.attach();
      // Apply what changed since it started: compose recreates only the containers whose definition
      // changed (generated code, settings, a mounted config's fingerprint), the rest keep running.
      return this.apply();
    }
    if (!existsSync(join(this.root, "docker-compose.yml"))) throw new ToolError("Generate the system first (the generate tool).");
    const missing = missingSecrets(this.root);
    if (missing.length) {
      throw new ToolError(
        `Not starting: ${missing.map((m) => `${m.name} is not set (${m.message})`).join("; ")}. Set them in the .env file next to system.yaml. Covise never writes real keys.`,
      );
    }
    const session = await this.ensureSession();
    session.setSystem(this.project.system());
    this.phase = "starting";
    this.failure = undefined;
    this.output = [];
    this.log(`docker compose up in ${this.root}`);
    this.starting = (async () => {
      const result = await compose(this.root, ["up", "-d", "--build", "--wait", "--remove-orphans"], {
        env: session.env(),
        onOutput: (chunk) => this.record(chunk),
      });
      if (result.code !== 0) {
        this.phase = "failed";
        this.failure = "The system did not become healthy. output holds the end of docker compose's output.";
        return;
      }
      await session.follow({ fresh: true });
      await session.claim("mcp");
      this.phase = "running";
    })().finally(() => {
      this.starting = undefined;
    });
    return this.wait(waitMs);
  }

  private async wait(waitMs: number): Promise<{ phase: RunPhase; message: string }> {
    const starting = this.starting;
    if (starting) await Promise.race([starting, new Promise((r) => setTimeout(r, waitMs))]);
    if (this.phase === "running") return { phase: "running", message: "Running and healthy." };
    if (this.phase === "failed") return { phase: "failed", message: `${this.failure}\n${this.output.slice(-40).join("\n")}` };
    return { phase: this.phase, message: "Still starting (building images can take minutes). Call status to follow it." };
  }

  /** Follow a running stack nobody else watches: point its collector here. */
  private attaching?: Promise<void>;

  private attach(): Promise<void> {
    this.attaching ??= this.doAttach().finally(() => {
      this.attaching = undefined;
    });
    return this.attaching;
  }

  private async doAttach(): Promise<void> {
    if (this.phase === "running" && this.session && readOwner(this.root)?.pid === process.pid) return;
    const session = await this.ensureSession();
    session.setSystem(this.project.system());
    // A no-op when the collector already sends to this address and token.
    // Only the collector is touched, so keys it never reads may be placeholders here.
    const result = await compose(this.root, ["up", "-d", "--no-deps", "otel-collector"], { env: { ...secretPlaceholders(this.root), ...session.env() } });
    if (result.code !== 0) throw new ToolError(`Could not point the collector here: ${result.stderr.trim().split("\n").slice(-3).join(" ")}`);
    await session.follow({ fresh: true });
    await session.claim("mcp");
    this.phase = "running";
  }

  async stop(): Promise<string> {
    if (this.starting) await this.starting.catch(() => undefined);
    const result = await compose(this.root, ["down", "--remove-orphans"], { env: secretPlaceholders(this.root) });
    this.session?.pause();
    this.session?.release();
    this.phase = "stopped";
    if (result.code !== 0) throw new ToolError(`docker compose down failed: ${result.stderr.trim().split("\n").slice(-5).join("\n")}`);
    return "Stopped: every container of this system is removed.";
  }

  /**
   * The process watching the stack now. A pid alone is not proof: after a reboot Docker restarts
   * the stack (restart: unless-stopped) and the old pid may belong to anything. Another owner
   * counts only if its API answers with the token.
   */
  private async liveOwner() {
    const owner = readOwner(this.root);
    if (!owner || !processAlive(owner.pid)) return undefined;
    if (owner.pid === process.pid) return owner;
    try {
      await new LiveApiClient(owner, 1000).ping();
      return owner;
    } catch {
      return undefined;
    }
  }

  /**
   * At startup: if the stack runs and nobody watches it (the previous server exited), listen
   * where its collector sends right away. Telemetry that arrives before anyone listens is lost.
   */
  async adopt(): Promise<void> {
    if ((await this.liveOwner()) || this.phase !== "stopped" || !(await this.running())) return;
    await this.attach();
    this.log("watching the running system");
  }

  /** Whoever holds the live data now, or undefined when the system is not running under Covise. */
  async live(): Promise<LiveReader | undefined> {
    const owner = await this.liveOwner();
    if (owner && owner.pid !== process.pid) {
      // Someone else pointed the collector at themselves since: our session receives nothing now.
      if (this.session && this.phase === "running") this.session.pause();
      const client = new LiveApiClient(owner);
      return {
        owner: owner.by === "vscode" ? "vscode" : "another Covise MCP server",
        snapshot: () => client.snapshot(),
        summaries: () => client.summaries(),
        trace: (id) => client.trace(id),
      };
    }
    const running = this.phase !== "starting" && (await this.running());
    if (!running && this.phase === "running") {
      // Stopped by someone else (VS Code's Stop, docker compose down): no stale numbers.
      this.session?.pause();
      this.session?.release();
      this.phase = "stopped";
    }
    if (!(owner && this.session) && running) await this.attach();
    const session = this.session;
    if (!session || this.phase !== "running") return undefined;
    session.setSystem(this.project.system());
    return {
      owner: "this server",
      snapshot: async () => session.snapshot(),
      summaries: async () => session.store.summaries(),
      trace: async (id) => session.trace(id),
    };
  }

  /** The server is exiting; the stack may keep running, and the next server takes over. */
  async close(): Promise<void> {
    await this.session?.close({ keepOwnerFile: this.phase === "running" });
  }
}
