import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { ContainerRow, DockerEvent } from "../store.js";
import { secretPlaceholders } from "./compose.js";

function label(labels: string | Record<string, string> | undefined, key: string): string | undefined {
  if (!labels) return undefined;
  if (typeof labels === "object") return labels[key] || undefined;
  // `docker compose ps --format json` joins labels with commas; values can contain commas too.
  const m = new RegExp(`(?:^|,)${key.replace(/\./g, "\\.")}=([^,]*)`).exec(labels);
  return m?.[1] || undefined;
}

/** One line of `docker compose ps -a --format json`. */
export function parsePsLine(line: string): ContainerRow | undefined {
  if (!line.trim()) return undefined;
  try {
    const j = JSON.parse(line) as Record<string, unknown>;
    const labels = j.Labels as string | undefined;
    return {
      service: String(j.Service ?? ""),
      name: String(j.Name ?? ""),
      node: label(labels, "dev.covise.node"),
      role: label(labels, "dev.covise.role"),
      state: String(j.State ?? ""),
      health: String(j.Health ?? ""),
      exitCode: Number(j.ExitCode ?? 0),
    };
  } catch {
    return undefined;
  }
}

/** One line of `docker events --format '{{json .}}'`. */
export function parseDockerEvent(line: string): DockerEvent | undefined {
  try {
    const j = JSON.parse(line) as { Action?: string; Actor?: { Attributes?: Record<string, string> }; timeNano?: number; time?: number };
    const a = j.Actor?.Attributes ?? {};
    if (!j.Action) return undefined;
    return {
      action: j.Action,
      name: a.name ?? "",
      service: a["com.docker.compose.service"] ?? "",
      node: a["dev.covise.node"],
      role: a["dev.covise.role"],
      exitCode: a.exitCode !== undefined ? Number(a.exitCode) : undefined,
      at: j.timeNano ? Math.floor(j.timeNano / 1e6) : (j.time ?? 0) * 1000,
    };
  } catch {
    return undefined;
  }
}

/**
 * Compose refuses to read a file whose required secrets (${KEY:?...}) are unset, even for ps,
 * config or logs, which never use them. Fill only the unset ones with placeholders: this
 * process may lack a key the process that started the stack had (an MCP server gets a minimal
 * environment).
 */
const readEnv = (cwd: string): NodeJS.ProcessEnv => ({ ...secretPlaceholders(cwd), ...process.env });

function run(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("docker", args, { cwd, env: env ?? readEnv(cwd) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (e) => resolve({ code: -1, stdout, stderr: e.message }));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

export async function composeProject(root: string): Promise<string | undefined> {
  const { code, stdout } = await run(["compose", "config", "--format", "json"], root);
  if (code !== 0) return undefined;
  try {
    return (JSON.parse(stdout) as { name?: string }).name;
  } catch {
    return undefined;
  }
}

export async function listContainers(root: string): Promise<ContainerRow[]> {
  const { code, stdout } = await run(["compose", "ps", "-a", "--format", "json"], root);
  if (code !== 0) return [];
  // Older Compose versions print one JSON array instead of one object per line.
  const text = stdout.trim();
  if (text.startsWith("[")) {
    try {
      return (JSON.parse(text) as unknown[]).map((o) => parsePsLine(JSON.stringify(o))).filter((r): r is ContainerRow => !!r);
    } catch {
      return [];
    }
  }
  return text
    .split("\n")
    .map(parsePsLine)
    .filter((r): r is ContainerRow => !!r);
}

/** A long-running docker command whose stdout is read line by line, restarted if it exits early. */
export class LineFollower {
  private child?: ChildProcess;
  private stopped = false;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly args: () => string[],
    private readonly cwd: string,
    private readonly onLine: (line: string) => void,
  ) {}

  start(): void {
    if (this.stopped || this.child) return;
    const child = spawn("docker", this.args(), { cwd: this.cwd, env: readEnv(this.cwd) });
    this.child = child;
    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => this.onLine(line));
    child.stderr?.resume();
    child.on("error", () => undefined);
    child.on("close", () => {
      this.child = undefined;
      if (!this.stopped) this.timer = setTimeout(() => this.start(), 2000);
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.child?.kill();
    this.child = undefined;
  }
}
