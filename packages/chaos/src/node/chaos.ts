import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CHAOS_FILE, type NormalizedSystem } from "@covise/core";
import { compose, secretPlaceholders } from "@covise/live";
import { ChaosError, faultKey, isNetworkFault, NETEM_CLEAR, netemArgs, netemScript, validateFault, type Fault, type FaultRequest } from "../faults.js";

/** The helper image with `tc`, built here on first use from an image Covise stacks already use. */
export const NETEM_IMAGE = "covise-netem:1";
export const NETEM_BASE = "nginx:1.29-alpine";
export const CHAOS_LABEL = "dev.covise.chaos";

interface Exec {
  code: number;
  stdout: string;
  stderr: string;
}

function docker(args: string[], timeoutMs = 30_000): Promise<Exec> {
  return new Promise((done) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      done({ code: -1, stdout, stderr: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: code ?? -1, stdout, stderr });
    });
  });
}

const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function readChaosState(root: string): Fault[] {
  try {
    const raw = JSON.parse(readFileSync(join(root, CHAOS_FILE), "utf8")) as { faults?: Fault[] };
    return Array.isArray(raw.faults) ? raw.faults : [];
  } catch {
    return [];
  }
}

function writeChaosState(root: string, faults: Fault[]): void {
  const target = join(root, CHAOS_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ faults }, null, 2));
  renameSync(tmp, target);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const STALE_LOCK_MS = 10_000;

/**
 * Changes the record under an exclusive lock: VS Code and MCP servers may change it at the same
 * moment, and a lost write would leave a fault nobody reverts. A lock whose holder died, or that is
 * older than 10 s, is taken over.
 */
export function updateChaosState<T>(root: string, change: (faults: Fault[]) => { faults: Fault[]; result: T }): T {
  mkdirSync(join(root, ".covise"), { recursive: true });
  const lock = join(root, `${CHAOS_FILE}.lock`);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const fd = openSync(lock, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try {
        const holder = Number(readFileSync(lock, "utf8"));
        stale = (holder > 0 && !alive(holder)) || Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS;
      } catch {
        continue; // released meanwhile
      }
      if (stale) {
        try {
          unlinkSync(lock);
        } catch {
          // someone else took it over first
        }
        continue;
      }
      if (Date.now() > deadline) throw new ChaosError(`The fault record is locked by another tool (${lock}).`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    const { faults, result } = change(readChaosState(root));
    writeChaosState(root, faults);
    return result;
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Injects faults into a running stack and takes them back: on time, on request, or when the stack stops. */
export class ChaosRunner {
  readonly root: string;
  /** Helper containers' label value: this project, whoever injected the fault. */
  readonly name: string;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private watcher?: ReturnType<typeof setInterval>;
  private reconciling?: Promise<Fault[]>;

  constructor(root: string) {
    this.root = resolve(root);
    this.name = `covise-chaos-${createHash("sha256").update(this.root).digest("hex").slice(0, 10)}`;
  }

  private env(): Record<string, string> {
    return { ...secretPlaceholders(this.root), ...(process.env as Record<string, string>) };
  }

  /** The block's containers, running only or all of them (stopped ones too). */
  async containersOf(node: string, all = false): Promise<string[]> {
    const ps = await compose(this.root, ["ps", ...(all ? ["-a"] : []), "-q"], { env: this.env() });
    const ids = lines(ps.stdout);
    if (!ids.length) return [];
    const inspect = await docker(["inspect", "--format", '{{.Id}} {{index .Config.Labels "dev.covise.node"}} {{index .Config.Labels "dev.covise.role"}}', ...ids]);
    return lines(inspect.stdout)
      .map((l) => l.split(" "))
      .filter(([, n, role]) => n === node && (!role || role === "<no"))
      .map(([id]) => id!);
  }

  private async ips(ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    const inspect = await docker(["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", ...ids]);
    return [...new Set(inspect.stdout.split(/\s+/).filter(Boolean))];
  }

  /** Builds the helper image if it is not here, from NETEM_BASE with Alpine's iproute2-tc. Never pulls an image. */
  async ensureImage(): Promise<void> {
    if ((await docker(["image", "inspect", NETEM_IMAGE])).code === 0) return;
    if ((await docker(["image", "inspect", NETEM_BASE])).code !== 0) {
      throw new ChaosError(`Network faults need the ${NETEM_BASE} image to build their helper from, and it is not on this machine. Run: docker pull ${NETEM_BASE}`);
    }
    const dir = mkdtempSync(join(tmpdir(), "covise-netem-"));
    try {
      writeFileSync(join(dir, "Dockerfile"), `FROM ${NETEM_BASE}\nRUN apk add --no-cache iproute2-tc\nLABEL ${CHAOS_LABEL}.image=netem\nENTRYPOINT ["/bin/sh", "-c"]\n`);
      const built = await docker(["build", "--pull=false", "-t", NETEM_IMAGE, dir], 300_000);
      if (built.code !== 0) throw new ChaosError(`Could not build the network-fault helper image: ${lines(built.stderr).slice(-3).join(" ")}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Faults in effect, after reverting the ones whose time is up. */
  async list(): Promise<Fault[]> {
    await this.reconcile();
    return readChaosState(this.root);
  }

  async inject(system: NormalizedSystem, req: FaultRequest): Promise<Fault> {
    const active = await this.list();
    const v = validateFault(system, req, active);
    const id = randomBytes(4).toString("hex");
    const now = Date.now();
    let containers: string[];
    let helpers: string[] | undefined;
    if (!isNetworkFault(v.kind)) {
      const running = await this.containersOf(v.node!);
      if (!running.length) throw new ChaosError(`${v.node} is not running. Run the system first.`);
      containers = v.kind === "crash" ? [running[0]!] : running;
      const verb = v.kind === "crash" ? ["kill"] : v.kind === "stop" ? ["stop", "-t", "5"] : ["pause"];
      const r = await docker([...verb, ...containers], 60_000);
      if (r.code !== 0) throw new ChaosError(`docker ${verb[0]} failed: ${r.stderr.trim()}`);
    } else {
      const callers = await this.containersOf(v.from!);
      if (!callers.length) throw new ChaosError(`${v.from} is not running. Run the system first.`);
      const targets = await this.ips(await this.containersOf(v.to!));
      if (!targets.length) throw new ChaosError(`${v.to} is not running. Run the system first.`);
      await this.ensureImage();
      const script = netemScript(netemArgs(v), targets, v.seconds);
      containers = callers;
      helpers = [];
      try {
        for (const [i, caller] of callers.entries()) {
          const name = `${this.name}-${id}-${i}`;
          helpers.push(name);
          const run = await docker(["run", "-d", "--rm", "--pull", "never", "--name", name, "--label", `${CHAOS_LABEL}=${this.name}`, "--network", `container:${caller}`, "--cap-add", "NET_ADMIN", NETEM_IMAGE, script]);
          if (run.code !== 0) throw new ChaosError(`Could not start the network-fault helper: ${run.stderr.trim()}`);
          await this.applied(name);
        }
      } catch (e) {
        await this.revertNetwork(containers, helpers);
        throw e;
      }
    }
    const fault: Fault = { id, kind: v.kind, summary: v.summary, startedAt: now, expiresAt: now + v.seconds * 1000, containers, by: process.pid, ...pick(v), ...(helpers ? { helpers } : {}) };
    // Recorded under the lock, checked again: another tool may have faulted the same block meanwhile.
    const clash = updateChaosState(this.root, (faults) => {
      const other = faults.find((f) => faultKey(f) === faultKey(fault));
      return other ? { faults, result: other } : { faults: [...faults, fault], result: undefined };
    });
    if (clash) {
      await this.revert(fault);
      throw new ChaosError(`${clash.summary} was injected by another tool at the same moment. Clear it first.`);
    }
    this.schedule(fault.expiresAt);
    return fault;
  }

  /** Waits until a helper says its rule is in place. */
  private async applied(name: string): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const logs = await docker(["logs", name]);
      const out = logs.stdout + logs.stderr;
      if (out.includes("covise-applied")) return;
      const failed = /covise-failed: (.*)/.exec(out);
      if (failed) throw new ChaosError(`The network fault could not be applied: ${failed[1]}`);
      if (logs.code !== 0) throw new ChaosError(`The network-fault helper stopped before applying the fault.`);
      await wait(100);
    }
    throw new ChaosError("The network-fault helper did not apply the fault within 10 seconds.");
  }

  private schedule(at: number): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      void this.reconcile();
    }, Math.max(0, at - Date.now()) + 250);
    t.unref?.();
    this.timers.add(t);
  }

  private async revertNetwork(callers: string[], helpers: string[] = []): Promise<void> {
    if (helpers.length) await docker(["rm", "-f", ...helpers]);
    for (const caller of callers) {
      // The caller may have stopped or restarted: a new network namespace has no rule to remove.
      if ((await docker(["inspect", "-f", "{{.State.Running}}", caller])).stdout.trim() !== "true") continue;
      await docker(["run", "--rm", "--pull", "never", "--label", `${CHAOS_LABEL}=${this.name}`, "--network", `container:${caller}`, "--cap-add", "NET_ADMIN", NETEM_IMAGE, NETEM_CLEAR]);
    }
  }

  /** Takes a fault back. Safe to repeat, and on containers that are gone. */
  async revert(f: Fault): Promise<void> {
    if (f.kind === "crash" || f.kind === "stop") await docker(["start", ...f.containers], 60_000);
    else if (f.kind === "pause") {
      for (const c of f.containers) await docker(["unpause", c]);
    } else await this.revertNetwork(f.containers, f.helpers);
  }

  /**
   * Reverts faults whose time is up, whoever injected them, every couple of seconds while this
   * tool runs: a pause injected by a tool that was killed must not outlast its time.
   */
  watch(everyMs = 2000): void {
    if (this.watcher) return;
    this.watcher = setInterval(() => {
      if (readChaosState(this.root).some((f) => f.expiresAt <= Date.now())) void this.reconcile().catch(() => undefined);
    }, everyMs);
    this.watcher.unref?.();
  }

  /** Reverts faults whose time is up. Any tool can do it for any fault. */
  reconcile(now = Date.now()): Promise<Fault[]> {
    // One at a time in this process: a timer and the watcher may both fire.
    this.reconciling ??= this.reconcileNow(now).finally(() => (this.reconciling = undefined));
    return this.reconciling;
  }

  private async reconcileNow(now: number): Promise<Fault[]> {
    const expired = readChaosState(this.root).filter((f) => f.expiresAt <= now);
    // Each one leaves the record as soon as it is reverted: others may read it meanwhile.
    for (const f of expired) {
      await this.revert(f);
      updateChaosState(this.root, (faults) => ({ faults: faults.filter((x) => x.id !== f.id), result: undefined }));
    }
    return expired;
  }

  /** Reverts one fault, or all of them. Returns what was cleared. */
  async clear(id?: string): Promise<Fault[]> {
    const chosen = readChaosState(this.root).filter((f) => !id || f.id === id);
    if (id && !chosen.length) throw new ChaosError(`No fault ${id} is in effect.`);
    for (const f of chosen) await this.revert(f);
    const ids = new Set(chosen.map((f) => f.id));
    if (chosen.length) updateChaosState(this.root, (faults) => ({ faults: faults.filter((f) => !ids.has(f.id)), result: undefined }));
    // Helpers no fault records (a write lost in a crash) go too.
    if (!id) {
      const stray = lines((await docker(["ps", "-aq", "--filter", `label=${CHAOS_LABEL}=${this.name}`])).stdout);
      if (stray.length) await docker(["rm", "-f", ...stray]);
    }
    return chosen;
  }

  /** Reverts the faults this process injected, without reconciling others': for a quick exit. */
  async releaseOwn(pid = process.pid): Promise<void> {
    const own = readChaosState(this.root).filter((f) => f.by === pid);
    for (const f of own) await this.revert(f).catch(() => undefined);
    if (own.length) {
      const ids = new Set(own.map((f) => f.id));
      updateChaosState(this.root, (faults) => ({ faults: faults.filter((f) => !ids.has(f.id)), result: undefined }));
    }
  }

  dispose(): void {
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = undefined;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}

function pick(v: { node?: string; from?: string; to?: string; ms?: number; jitterMs?: number; percent?: number }) {
  const out: Partial<Fault> = {};
  if (v.node) out.node = v.node;
  if (v.from) Object.assign(out, { from: v.from, to: v.to });
  if (v.ms !== undefined) out.ms = v.ms;
  if (v.jitterMs) out.jitterMs = v.jitterMs;
  if (v.percent !== undefined) out.percent = v.percent;
  return out;
}

/** Reverts every fault on the project: before the stack stops, so nothing stays paused or slowed. */
export async function clearChaos(root: string): Promise<Fault[]> {
  return new ChaosRunner(root).clear();
}
