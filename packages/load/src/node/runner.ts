import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LiveSnapshot } from "@covise/core";
import { compose, secretPlaceholders } from "@covise/live";
import type { StepResult } from "../controller.js";
import type { Scenario } from "../scenario.js";
import { k6Script, type StepPlan } from "../script.js";
import { parseSummary } from "../summary.js";
import { loadToken, withLogin } from "./login.js";

/** The k6 image the generator runs in. Pinned: summaries are parsed by field name. */
/** k6 v2.4.0. */
export const K6_IMAGE = "grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e";
export const LOAD_LABEL = "dev.covise.load";

export class LoadError extends Error {}
/** The generator was removed while it ran: stopped from elsewhere (another tool's stop), or killed. */
export class LoadStopped extends LoadError {}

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

/** CPU (percent of one core, summed over replicas) and memory per block, from `docker stats`. */
export type Resources = Record<string, { cpu: number; memoryMb: number; containers: number }>;

/** Parses `docker stats --format json` lines, given container id → block. */
export function parseStats(lines: string, nodes: Map<string, string>): Resources {
  const out: Resources = {};
  for (const line of lines.split("\n")) {
    if (!line.trim()) continue;
    let j: Record<string, string>;
    try {
      j = JSON.parse(line) as Record<string, string>;
    } catch {
      continue;
    }
    const id = String(j.ID ?? j.Container ?? "");
    const node = [...nodes].find(([full]) => full.startsWith(id) || id.startsWith(full))?.[1];
    if (!node) continue;
    const cpu = Number.parseFloat(String(j.CPUPerc ?? "0").replace("%", "")) || 0;
    const mem = /^([\d.]+)\s*([KMG]i?B|B)/.exec(String(j.MemUsage ?? ""));
    const unit = mem?.[2] ?? "MiB";
    const factor = unit.startsWith("G") ? 1024 : unit.startsWith("K") ? 1 / 1024 : unit === "B" ? 1 / 1024 / 1024 : 1;
    const entry = (out[node] ??= { cpu: 0, memoryMb: 0, containers: 0 });
    entry.cpu += cpu;
    entry.memoryMb += mem ? Number.parseFloat(mem[1]!) * factor : 0;
    entry.containers++;
  }
  for (const r of Object.values(out)) {
    // One decimal: at a light calibration load a block may use 2.5% of a core.
    r.cpu = Math.round(r.cpu * 10) / 10;
    r.memoryMb = Math.round(r.memoryMb);
  }
  return out;
}

/** Queue depth and consumer lag per channel, for spotting a backlog that grows during a step. */
function backlogs(snapshot: LiveSnapshot | undefined): Map<string, number> {
  const out = new Map<string, number>();
  for (const [node, n] of Object.entries(snapshot?.nodes ?? {})) {
    for (const q of n.queues ?? []) out.set(`${node}/${q.name}`, q.ready);
    for (const l of n.lag ?? []) out.set(`${node}/${l.topic} (${l.group})`, l.lag);
  }
  return out;
}

/** Channels whose backlog grew clearly between two snapshots. */
export function growing(before: LiveSnapshot | undefined, after: LiveSnapshot | undefined): string[] {
  const a = backlogs(before);
  const b = backlogs(after);
  return [...b].filter(([k, v]) => v - (a.get(k) ?? 0) > 50 && v > (a.get(k) ?? 0) * 1.5).map(([k]) => k);
}

/**
 * The median of several samples, per block: one docker stats reading is noisy at low load, and a
 * single spike (a garbage collection, a telemetry export) would drag a mean far off.
 */
export function averageResources(samples: Resources[]): Resources | undefined {
  if (!samples.length) return undefined;
  const median = (values: number[]) => {
    const v = [...values].sort((a, b) => a - b);
    const mid = Math.floor(v.length / 2);
    return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
  };
  const out: Resources = {};
  for (const id of new Set(samples.flatMap((sample) => Object.keys(sample)))) {
    const seen = samples.map((sample) => sample[id]).filter((r): r is Resources[string] => !!r);
    out[id] = {
      cpu: Math.round(median(seen.map((r) => r.cpu)) * 10) / 10,
      memoryMb: Math.round(median(seen.map((r) => r.memoryMb))),
      containers: Math.max(...seen.map((r) => r.containers)),
    };
  }
  return out;
}

export interface StepOptions {
  plan: StepPlan;
  /** The live view, when Covise follows the stack: used to see backlogs grow. */
  snapshot?: () => Promise<LiveSnapshot | undefined>;
  cpus?: number;
  memoryMb?: number;
}

export interface MeasuredStep extends StepResult {
  /** Per block, the median of samples across the measured part. Includes "load generator". */
  resources?: Resources;
}

/**
 * Runs load steps against one project's running stack: k6 in a container on the stack's own
 * network, labelled with the project so it can always be found and stopped.
 */
export class LoadRunner {
  readonly name: string;
  private cancelled = false;

  constructor(readonly root: string) {
    this.name = `covise-load-${createHash("sha256").update(resolve(root)).digest("hex").slice(0, 10)}`;
  }

  private env(): Record<string, string> {
    return { ...secretPlaceholders(this.root), ...(process.env as Record<string, string>) };
  }

  /** Container ids of the stack, with the block each one runs. */
  async containers(): Promise<Map<string, string>> {
    const ps = await compose(this.root, ["ps", "-q"], { env: this.env() });
    const ids = ps.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    const out = new Map<string, string>();
    if (!ids.length) return out;
    const inspect = await docker(["inspect", "--format", '{{.Id}} {{index .Config.Labels "dev.covise.node"}}', ...ids]);
    for (const line of inspect.stdout.split("\n")) {
      const [id, node] = line.trim().split(" ");
      if (id && node && !line.includes("<no value>")) out.set(id, node);
    }
    return out;
  }

  /** The network the target's container is on: the generator joins it, so nothing goes through host ports. */
  async network(target: string): Promise<string> {
    const containers = await this.containers();
    const id = [...containers].find(([, node]) => node === target)?.[0];
    if (!id) throw new LoadError(`${target} is not running. Run the system first.`);
    const inspect = await docker(["inspect", "--format", "{{json .NetworkSettings.Networks}}", id]);
    let networks: Record<string, unknown> = {};
    try {
      networks = JSON.parse(inspect.stdout) as Record<string, unknown>;
    } catch {
      /* handled below */
    }
    const name = Object.keys(networks)[0];
    if (!name) throw new LoadError(`Could not find the network ${target} is on.`);
    return name;
  }

  async imageAvailable(): Promise<boolean> {
    return (await docker(["image", "inspect", K6_IMAGE])).code === 0;
  }

  async stats(containers: Map<string, string>): Promise<Resources> {
    const ids = [...containers.keys()];
    const r = await docker(["stats", "--no-stream", "--format", "{{json .}}", ...ids.map((i) => i.slice(0, 12)), this.name]);
    const named = new Map(containers);
    // The generator is not part of the stack: show it under its own name.
    const self = await docker(["inspect", "--format", "{{.Id}}", this.name]);
    if (self.code === 0) named.set(self.stdout.trim(), "load generator");
    return parseStats(r.stdout, named);
  }

  /** CPU per block with no load running: subtracted, so only the load's share is counted. */
  async idle(): Promise<Resources | undefined> {
    const containers = await this.containers();
    const samples = [await this.stats(containers), await this.stats(containers), await this.stats(containers)];
    return averageResources(samples);
  }

  /** CPU cores Docker's containers share: the machine's, or Docker Desktop's VM. */
  async cores(): Promise<number | undefined> {
    const r = await docker(["info", "--format", "{{.NCPU}}"]);
    const n = Number.parseInt(r.stdout.trim(), 10);
    return r.code === 0 && n > 0 ? n : undefined;
  }

  /** One step: warm-up, then the measured part, at a fixed arrival rate. */
  async step(scenario: Scenario, o: StepOptions): Promise<MeasuredStep> {
    if (this.cancelled) throw new LoadError("Load test stopped.");
    if (!(await this.imageAvailable())) throw new LoadError(`The load generator image ${K6_IMAGE} is not on this machine. Run: docker pull ${K6_IMAGE}`);
    const network = await this.network(scenario.target);
    const containers = await this.containers();
    const dir = mkdtempSync(join(tmpdir(), "covise-load-"));
    // k6 runs as its own user in the container: it must be able to write the summary.
    chmodSync(dir, 0o777);
    // Services that check tokens get one, so the test measures the work and not 401s.
    writeFileSync(join(dir, "script.js"), k6Script(withLogin(scenario, loadToken(this.root)), o.plan));
    // Steps of one run follow each other: a generator running now was started by someone else.
    if (await loadRunning(this.root)) {
      rmSync(dir, { recursive: true, force: true });
      throw new LoadError("A load test is already running for this system, started by another tool (VS Code or an AI agent). Stop it first.");
    }
    // An exited one may linger for a moment after --rm.
    await docker(["rm", "-f", this.name]);
    const args = [
      "run",
      "--rm",
      "--pull",
      "never",
      "--name",
      this.name,
      "--label",
      `${LOAD_LABEL}=${this.name}`,
      "--network",
      network,
      "--cpus",
      String(o.cpus ?? 2),
      "--memory",
      `${o.memoryMb ?? 512}m`,
      "-e",
      "K6_NO_USAGE_REPORT=true",
      "-v",
      `${dir}:/work`,
      K6_IMAGE,
      "run",
      "--quiet",
      "--no-color",
      "--no-usage-report",
      "/work/script.js",
    ];
    const total = o.plan.warmupSeconds + o.plan.measureSeconds;
    let before: LiveSnapshot | undefined;
    // Three CPU samples spread over the measured part (each docker stats call takes about 2 s); the median counts.
    const samples: Resources[] = [];
    const sampleAt = [0.25, 0.5, 0.75].map((f) => (o.plan.warmupSeconds + o.plan.measureSeconds * f) * 1000);
    const timers = [
      setTimeout(() => void o.snapshot?.().then((s) => (before = s)), o.plan.warmupSeconds * 1000 + 1000),
      ...sampleAt.map((at) => setTimeout(() => void this.stats(containers).then((r) => samples.push(r)), at)),
    ];
    try {
      const run = await docker(args, (total + o.plan.timeoutSeconds + 60) * 1000);
      if (this.cancelled) throw new LoadError("Load test stopped.");
      let summary: unknown;
      try {
        summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
      } catch {
        if (run.code === 137) throw new LoadStopped("The load generator was stopped from outside (another tool's stop) or killed, for example for running out of memory.");
        throw new LoadError(`The load generator failed (exit ${run.code}): ${(run.stderr || run.stdout).trim().split("\n").slice(-3).join(" ")}`);
      }
      const result: MeasuredStep = { ...parseSummary(summary, o.plan.rate, o.plan.measureSeconds), maxInFlight: o.plan.maxInFlight };
      const grew = growing(before, await o.snapshot?.());
      if (grew.length) result.backlogGrowing = grew;
      // Wait briefly for stats samples still in flight.
      for (let i = 0; i < 30 && samples.length < sampleAt.length; i++) await new Promise((r) => setTimeout(r, 100));
      const resources = averageResources(samples);
      if (resources) {
        result.resources = resources;
        const generator = resources["load generator"];
        if (generator) result.generatorSaturated = generator.cpu >= (o.cpus ?? 2) * 100 * 0.85;
      }
      return result;
    } finally {
      for (const t of timers) clearTimeout(t);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Stop any load this project is generating. Safe to call any time. */
  async cancel(): Promise<void> {
    this.cancelled = true;
    await stopLoad(this.root);
  }

  /** Allow steps again after a cancel. */
  reset(): void {
    this.cancelled = false;
  }
}

/** Remove this project's generator container, if one runs. */
/** Ids of this project's generator containers (by label: whoever started them). */
async function generatorIds(root: string, running: boolean): Promise<string[]> {
  const name = new LoadRunner(root).name;
  const found = await docker(["ps", ...(running ? [] : ["-a"]), "-q", "--filter", `label=${LOAD_LABEL}=${name}`, ...(running ? ["--filter", "status=running"] : [])]);
  return found.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** Whether load is being sent to this project now, by any tool. */
export async function loadRunning(root: string): Promise<boolean> {
  return (await generatorIds(root, true)).length > 0;
}

/** Remove this project's generator, whoever started it. True if one was running. */
export async function stopLoad(root: string): Promise<boolean> {
  const ids = await generatorIds(root, false);
  if (ids.length) await docker(["rm", "-f", ...ids]);
  return ids.length > 0;
}
