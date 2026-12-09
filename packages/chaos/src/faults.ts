import type { FaultKind, FaultLive, NormalizedSystem } from "@covise/core";

export class ChaosError extends Error {}

/** What to break, as a person or an agent asks for it. */
export interface FaultRequest {
  kind: FaultKind;
  /** crash, stop, pause: the block. */
  block?: string;
  /** latency, loss: the connection's ends. */
  from?: string;
  to?: string;
  /** latency: added delay, and its random spread. */
  ms?: number;
  jitterMs?: number;
  /** loss: share of packets dropped, 1 to 100. */
  percent?: number;
  /** How long it lasts before it reverts by itself. */
  seconds?: number;
}

/** A fault in effect, as recorded in .covise/chaos.json. */
export interface Fault extends FaultLive {
  ms?: number;
  jitterMs?: number;
  percent?: number;
  /** Containers it was applied to: the block's, or the caller's for a connection. */
  containers: string[];
  /** Network faults: the helper containers that hold and then remove them. */
  helpers?: string[];
  /** Process that injected it. */
  by: number;
}

export const CHAOS_LIMITS = {
  defaultSeconds: 60,
  /** A crashed replica comes back sooner: that is what a restart policy does. */
  defaultCrashSeconds: 10,
  minSeconds: 5,
  maxSeconds: 600,
  maxDelayMs: 5000,
} as const;

export const FAULT_KINDS: readonly FaultKind[] = ["crash", "stop", "pause", "latency", "loss"];

const BLOCK_KINDS = new Set<FaultKind>(["crash", "stop", "pause"]);

export function isNetworkFault(kind: FaultKind): boolean {
  return !BLOCK_KINDS.has(kind);
}

/** One fault at a time per block, and per calling block for network faults (they share its interface). */
export function faultKey(f: { kind: FaultKind; node?: string; from?: string }): string {
  return isNetworkFault(f.kind) ? `net:${f.from}` : `block:${f.node}`;
}

function int(value: unknown, name: string, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new ChaosError(`${name} must be between ${min} and ${max}.`);
  return Math.round(n);
}

export interface ValidFault {
  kind: FaultKind;
  node?: string;
  from?: string;
  to?: string;
  ms?: number;
  jitterMs?: number;
  percent?: number;
  seconds: number;
  summary: string;
}

/** Checks a request against the diagram and the faults already in effect. Throws ChaosError with the reason. */
export function validateFault(system: NormalizedSystem, req: FaultRequest, active: readonly Fault[] = []): ValidFault {
  if (!FAULT_KINDS.includes(req.kind)) throw new ChaosError(`Unknown fault "${String(req.kind)}". Use one of: ${FAULT_KINDS.join(", ")}.`);
  const node = (id: string | undefined, role: string) => {
    if (!id) throw new ChaosError(`Name the ${role}.`);
    const n = system.nodes.find((x) => x.id === id);
    if (!n) throw new ChaosError(`There is no block "${id}" on the diagram.`);
    return n;
  };
  const seconds = int(req.seconds ?? (req.kind === "crash" ? CHAOS_LIMITS.defaultCrashSeconds : CHAOS_LIMITS.defaultSeconds), "seconds", CHAOS_LIMITS.minSeconds, CHAOS_LIMITS.maxSeconds);
  let out: ValidFault;
  if (!isNetworkFault(req.kind)) {
    const n = node(req.block, "block");
    if (n.type === "external-api" && n.config.mode === "real") throw new ChaosError(`${n.id} is a real third party: it is someone else's system and does not run here. Switch it to mock mode to break it.`);
    const what = req.kind === "crash" ? "one replica crashed, back after the fault" : req.kind === "stop" ? "stopped" : "paused (takes connections, answers nothing)";
    out = { kind: req.kind, node: n.id, seconds, summary: `${n.id}: ${what}` };
  } else {
    const from = node(req.from, "calling block (from)");
    const to = node(req.to, "called block (to)");
    if (!system.edges.some((e) => e.from === from.id && e.to === to.id)) throw new ChaosError(`There is no connection from ${from.id} to ${to.id} on the diagram.`);
    if (from.type === "external-api") throw new ChaosError(`${from.id} is a third party: faults go on connections from your own blocks.`);
    if (to.type === "external-api" && to.config.mode === "real") throw new ChaosError(`${to.id} is a real third party: slowing the connection would mean tampering with traffic to someone else's system. Switch it to mock mode.`);
    if (req.kind === "latency") {
      const ms = int(req.ms, "ms", 1, CHAOS_LIMITS.maxDelayMs);
      const jitterMs = req.jitterMs === undefined ? 0 : int(req.jitterMs, "jitter_ms", 0, ms);
      out = { kind: "latency", from: from.id, to: to.id, ms, jitterMs, seconds, summary: `${from.id} → ${to.id}: +${ms} ms latency${jitterMs ? ` (±${jitterMs} ms)` : ""}` };
    } else {
      const percent = int(req.percent, "percent", 1, 100);
      out = { kind: "loss", from: from.id, to: to.id, percent, seconds, summary: `${from.id} → ${to.id}: ${percent}% of packets lost` };
    }
  }
  const clash = active.find((f) => faultKey(f) === faultKey(out));
  if (clash) {
    throw new ChaosError(
      isNetworkFault(out.kind)
        ? `${out.from} already has a network fault (${clash.summary}). Clear it first: one per calling block at a time.`
        : `${out.node} already has a fault (${clash.summary}). Clear it first.`,
    );
  }
  return out;
}

/** The netem arguments: delay only on what the caller sends, so a request and its answer gain it once. */
export function netemArgs(f: Pick<ValidFault, "kind" | "ms" | "jitterMs" | "percent">): string {
  if (f.kind === "latency") return `delay ${f.ms}ms${f.jitterMs ? ` ${f.jitterMs}ms distribution normal` : ""}`;
  if (f.kind === "loss") return `loss ${f.percent}%`;
  throw new ChaosError(`${f.kind} is not a network fault.`);
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * The script a helper container runs in the caller's network namespace: send packets for the target's
 * addresses through netem, hold for the fault's length, then remove it. It reverts by itself even if
 * whoever injected it is gone.
 */
export function netemScript(args: string, targetIps: readonly string[], seconds: number): string {
  if (!targetIps.length) throw new ChaosError("The called block has no running containers.");
  for (const ip of targetIps) if (!IPV4.test(ip)) throw new ChaosError(`Not an IPv4 address: ${ip}`);
  const filters = targetIps.map((ip) => `tc filter add dev "$DEV" protocol ip parent 1:0 prio 1 u32 match ip dst ${ip}/32 flowid 1:4 || fail "filter ${ip}"`);
  return [
    `DEV=$(ip route get ${targetIps[0]} | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p')`,
    `[ -n "$DEV" ] || { echo "covise-failed: no route to ${targetIps[0]}"; exit 1; }`,
    `fail() { tc qdisc del dev "$DEV" root 2>/dev/null; echo "covise-failed: $1"; exit 1; }`,
    // Band 4 (1:4) gets only the filtered packets; the priomap sends everything else to bands 1-3 as usual.
    `tc qdisc add dev "$DEV" root handle 1: prio bands 4 priomap 1 2 2 2 1 2 0 0 1 1 1 1 1 1 1 1 || fail "the interface already has a traffic rule"`,
    `tc qdisc add dev "$DEV" parent 1:4 handle 40: netem ${args} || fail netem`,
    ...filters,
    `echo "covise-applied $DEV"`,
    `sleep ${Math.round(seconds)}`,
    `tc qdisc del dev "$DEV" root`,
  ].join("\n");
}

/** Removes a fault's rule from the caller's interface early; only Covise's own (prio handle 1:). */
export const NETEM_CLEAR = `for d in $(ls /sys/class/net); do tc qdisc show dev "$d" | grep -q "qdisc prio 1: root" && tc qdisc del dev "$d" root; done; true`;
