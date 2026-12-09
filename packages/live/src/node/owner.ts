import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import type { LiveSnapshot, TraceSpan, TraceSummary } from "@covise/core";

/**
 * Who holds the live data of a running project, so other processes can read it.
 *
 * The collector in a running stack sends telemetry to exactly one receiver: the one whose
 * address was in its environment when it was (re)created. The process that points it at
 * itself (the VS Code extension, or the Covise MCP server) writes this file; everyone else
 * reads live data through the owner's read-only API. Last writer wins, like the collector.
 */
export const OWNER_FILE = ".covise/live.json";

export interface LiveOwner {
  pid: number;
  by: "vscode" | "mcp";
  /** Read-only HTTP API on 127.0.0.1. */
  api: { port: number; token: string };
  /** Where the collector sends, so a restarted owner can listen there again. */
  receiver: { port: number; token: string };
  at: number;
}

export function readOwner(root: string): LiveOwner | undefined {
  try {
    const o = JSON.parse(readFileSync(join(root, OWNER_FILE), "utf8")) as LiveOwner;
    return typeof o.pid === "number" && o.api && o.receiver ? o : undefined;
  } catch {
    return undefined;
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function writeOwner(root: string, owner: LiveOwner): void {
  const dir = join(root, ".covise");
  mkdirSync(dir, { recursive: true });
  // The token is a local secret: keep the file out of version control, in old projects too.
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "live.json\n");
  const target = join(root, OWNER_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(owner, null, 2), { mode: 0o600 });
  renameSync(tmp, target);
}

/** Remove the file if this process still owns it. */
export function clearOwner(root: string, pid = process.pid): void {
  if (readOwner(root)?.pid === pid) rmSync(join(root, OWNER_FILE), { force: true });
}

/** What the API serves; a LiveSession provides it. */
export interface LiveSource {
  snapshot(): LiveSnapshot;
  summaries(): TraceSummary[];
  trace(traceId: string): TraceSpan[] | undefined;
}

export interface LiveApi {
  port: number;
  token: string;
  close(): Promise<void>;
}

function authorized(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const got = Buffer.from(header ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/**
 * Serve live data read-only on 127.0.0.1, with a bearer token. Never on the OTLP receiver's
 * address: on Linux that is the Docker bridge, which every container can reach.
 */
export function startLiveApi(source: LiveSource, token = randomBytes(24).toString("hex")): Promise<LiveApi> {
  const server = http.createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "GET") return reply(405, { error: "read only" });
    if (!authorized(req.headers.authorization, token)) return reply(401, { error: "unauthorized" });
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/ping") return reply(200, { ok: true });
    if (url.pathname === "/snapshot") return reply(200, source.snapshot());
    if (url.pathname === "/traces") return reply(200, source.summaries());
    const m = /^\/traces\/([0-9a-f]{1,64})$/.exec(url.pathname);
    if (m) return reply(200, source.trace(m[1]!) ?? null);
    return reply(404, { error: "not found" });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ port, token, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

/** Reads another process's live data through its API. */
export class LiveApiClient implements Omit<LiveSource, "snapshot" | "summaries" | "trace"> {
  constructor(
    private readonly owner: LiveOwner,
    private readonly timeoutMs = 5000,
  ) {}

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(`http://127.0.0.1:${this.owner.api.port}${path}`, {
      headers: { authorization: `Bearer ${this.owner.api.token}` },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`live API answered ${res.status}`);
    return (await res.json()) as T;
  }

  /** Resolves if the owner answers with this token. */
  async ping(): Promise<void> {
    await this.get("/ping");
  }

  snapshot(): Promise<LiveSnapshot> {
    return this.get("/snapshot");
  }

  summaries(): Promise<TraceSummary[]> {
    return this.get("/traces");
  }

  async trace(traceId: string): Promise<TraceSpan[] | undefined> {
    return (await this.get<TraceSpan[] | null>(`/traces/${traceId}`)) ?? undefined;
  }
}
