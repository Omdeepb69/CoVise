import type { LiveEvent, LiveSnapshot, LogEntry, NormalizedSystem, TraceSpan, TraceSummary } from "@covise/core";
import { parseComposeLine } from "../logs.js";
import { LiveStore, type StoreOptions } from "../store.js";
import { composeProject, LineFollower, listContainers, parseDockerEvent } from "./docker.js";
import { readFaults } from "./faults.js";
import { startReceiver, type Receiver } from "./receiver.js";
import { clearOwner, startLiveApi, writeOwner, type LiveApi, type LiveOwner } from "./owner.js";

export interface LiveUpdate {
  snapshot: LiveSnapshot;
  traces: TraceSummary[];
  logs: LogEntry[];
  events: LiveEvent[];
}

export interface SessionOptions {
  /** Folder with docker-compose.yml. */
  root: string;
  token: string;
  /** Preferred receiver port, so a running collector keeps reaching us after a reload. */
  port?: number;
  host?: string;
  store?: StoreOptions;
  tickMs?: number;
  onUpdate?: (update: LiveUpdate) => void;
}

/**
 * Everything live about one running system: the OTLP receiver, container
 * state, logs and lifecycle events, aggregated in a LiveStore and published
 * once per tick.
 */
export class LiveSession {
  readonly store: LiveStore;
  private receiver?: Receiver;
  private api?: LiveApi;
  private logs?: LineFollower;
  private events?: LineFollower;
  private timers: NodeJS.Timeout[] = [];
  private viewAt: number | null = null;
  private system?: NormalizedSystem;
  private lastLogAt = 0;

  constructor(private readonly options: SessionOptions) {
    this.store = new LiveStore(options.store);
  }

  get port(): number | undefined {
    return this.receiver?.port;
  }

  /** Environment for `docker compose up`, so the collector sends here. */
  env(): Record<string, string> {
    if (!this.receiver) throw new Error("live session not started");
    return { COVISE_OTLP_ENDPOINT: this.receiver.endpoint, COVISE_OTLP_TOKEN: this.options.token };
  }

  setSystem(system: NormalizedSystem): void {
    this.system = system;
    this.store.setSystem(system);
  }

  /** Begin listening. Call before `docker compose up` so no telemetry is lost. */
  async listen(): Promise<void> {
    if (this.receiver) return;
    this.receiver = await startReceiver({
      token: this.options.token,
      port: this.options.port,
      host: this.options.host,
      onTraces: (spans) => this.store.ingestSpans(spans),
      onMetrics: (points) => this.store.ingestMetrics(points),
    });
  }

  /** Follow the running stack: containers, logs, lifecycle events, and publish ticks. */
  async follow(options: { fresh: boolean }): Promise<void> {
    await this.listen();
    this.stopFollowing();
    if (options.fresh) this.store.reset();
    this.store.running = true;
    const root = this.options.root;
    const project = await composeProject(root);

    const since = new Date(Math.max(this.lastLogAt, this.store.sessionStart - 5000)).toISOString();
    this.logs = new LineFollower(
      () => ["compose", "logs", "--follow", "--no-color", "--timestamps", "--since", this.lastLogAt ? new Date(this.lastLogAt + 1).toISOString() : since],
      root,
      (line) => this.onLogLine(line),
    );
    this.logs.start();
    if (project) {
      this.events = new LineFollower(
        () => [
          "events",
          "--format",
          "{{json .}}",
          "--filter",
          `label=com.docker.compose.project=${project}`,
          "--filter",
          "type=container",
          "--filter",
          "event=die",
          "--filter",
          "event=start",
          "--filter",
          "event=health_status",
          "--filter",
          "event=pause",
          "--filter",
          "event=unpause",
        ],
        root,
        (line) => {
          const e = parseDockerEvent(line);
          if (e) this.store.ingestDockerEvent(e);
        },
      );
      this.events.start();
    }

    const poll = async () => {
      this.store.ingestContainers(await listContainers(root));
      this.store.setFaults(readFaults(root));
    };
    await poll();
    this.timers.push(setInterval(() => void poll(), 2000));
    this.timers.push(setInterval(() => this.publish(), this.options.tickMs ?? 1000));
  }

  private nodeFor(service: string): string {
    const ids = new Set(this.system?.nodes.map((n) => n.id));
    if (ids.has(service)) return service;
    const base = service.replace(/-(migrate|init)$/, "");
    return ids.has(base) ? base : service;
  }

  private onLogLine(line: string): void {
    const parsed = parseComposeLine(line);
    if (!parsed) return;
    this.lastLogAt = Math.max(this.lastLogAt, parsed.entry.at);
    this.store.ingestLog({ ...parsed.entry, node: this.nodeFor(parsed.service) });
  }

  /**
   * Record this process as the owner of the project's live data (.covise/live.json) and serve
   * it read-only on 127.0.0.1. Call after pointing the stack's collector at this session.
   */
  async claim(by: LiveOwner["by"]): Promise<void> {
    if (!this.receiver) throw new Error("live session not started");
    this.api ??= await startLiveApi({
      snapshot: () => this.store.snapshot(),
      summaries: () => this.store.summaries(),
      trace: (id) => this.store.trace(id),
    });
    writeOwner(this.options.root, {
      pid: process.pid,
      by,
      api: { port: this.api.port, token: this.api.token },
      receiver: { port: this.receiver.port, token: this.options.token },
      at: Date.now(),
    });
  }

  /** No longer the owner (the stack stopped, or this process is leaving). */
  release(): void {
    clearOwner(this.options.root);
  }

  /** Look at a past moment, or null to follow live. */
  setViewAt(at: number | null): void {
    this.viewAt = at;
    this.publish();
  }

  trace(traceId: string): TraceSpan[] | undefined {
    return this.store.trace(traceId);
  }

  snapshot(): LiveSnapshot {
    return this.viewAt === null ? this.store.snapshot() : this.store.snapshot(this.viewAt, false);
  }

  private publish(): void {
    this.store.tick();
    this.options.onUpdate?.({
      snapshot: this.snapshot(),
      traces: this.store.drainTraces(),
      logs: this.store.drainLogs(),
      events: this.store.drainEvents(),
    });
  }

  private stopFollowing(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.logs?.stop();
    this.events?.stop();
    this.logs = undefined;
    this.events = undefined;
  }

  /** The stack stopped: keep history for review, stop following. */
  pause(): void {
    this.stopFollowing();
    this.store.running = false;
    this.publish();
  }

  /**
   * Stop everything. keepOwnerFile leaves .covise/live.json behind for a process that exits while
   * the stack keeps running: its successor listens on the same address, so the collector need
   * not be recreated. Readers ignore the file while its pid is dead.
   */
  async close(options: { keepOwnerFile?: boolean } = {}): Promise<void> {
    this.stopFollowing();
    if (!options.keepOwnerFile) this.release();
    await this.api?.close();
    this.api = undefined;
    await this.receiver?.close();
    this.receiver = undefined;
  }
}
