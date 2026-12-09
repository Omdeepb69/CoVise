import { edgeKey, type LiveSnapshot, type LiveStats, type NormalizedSystem } from "@covise/core";
import type { PyService } from "@covise/codegen";
import { edgeRef, lookup, routeMatches, type EdgeRef } from "./drift.js";
import type { Facts } from "./facts.js";

/** One CodeLens: above a function, what it implements on the diagram, and how that is doing live. */
export interface Lens {
  /** The top-level function it sits above. */
  function: string;
  /** Where the function was at the last analysis (1-based), to pick among same-named functions. */
  line: number;
  title: string;
  tooltip: string;
  /** What a click focuses on the diagram. */
  target: { kind: "edge"; index: number } | { kind: "node"; id: string };
}

const fmt = (n: number, unit: string) => `${n < 10 ? n.toFixed(1) : Math.round(n)}${unit}`;
const ms = (n: number) => (n >= 1000 ? fmt(n / 1000, " s") : fmt(n, " ms"));

/** Live numbers, or nothing when the system is not running or this is not the live moment. */
function live(snapshot: LiveSnapshot | undefined, stats: LiveStats | undefined, unit: "req" | "msg"): string | undefined {
  if (!snapshot || !snapshot.live || snapshot.telemetry === "off" || snapshot.telemetry === "waiting") return undefined;
  if (!stats || !stats.count) return "idle";
  const parts = [`${fmt(stats.rate, ` ${unit}/s`)}`, `p95 ${ms(stats.p95)}`];
  if (stats.errors) parts.push(`${(stats.errorRate * 100).toFixed(stats.errorRate < 0.1 ? 1 : 0)}% errors`);
  if (stats.rejected) parts.push(`${stats.rejected} refused by the breaker`);
  return parts.join(" · ");
}

const channelOf = (e: EdgeRef) => (e.channel ? ` (${e.channel})` : "");

/**
 * The lenses for one Python file of one block: above each route, the connections that bring
 * traffic to it and the route's own live numbers; above each function that calls out, the
 * connections it uses and their live numbers (the whole connection's, not this call's).
 */
export function lensesFor(
  system: NormalizedSystem,
  services: PyService[],
  facts: Facts,
  serviceId: string,
  file: string,
  snapshot?: LiveSnapshot,
  /**
   * The design as it is now, when it differs from the one the analysis ran against (system.yaml
   * edited and not saved yet). Live numbers and click targets are keyed by its edge indexes.
   */
  current: NormalizedSystem = system,
): Lens[] {
  const service = services.find((s) => s.id === serviceId);
  const f = facts.services[serviceId];
  if (!service || !f) return [];
  const out: Lens[] = [];
  const lineOf = (fn: string, fallback: number) => f.functions.find((x) => x.file === file && x.name === fn)?.line ?? fallback;
  // The same connection in the current design: by its ends, protocol and queue or topic.
  const now = (index: number): number | undefined => {
    if (current === system) return index;
    const e = system.edges.find((x) => x.index === index);
    if (!e) return undefined;
    const ref = edgeRef(e);
    return current.edges.find((x) => {
      const r = edgeRef(x);
      return r.from === ref.from && r.to === ref.to && r.protocol === ref.protocol && r.channel === ref.channel;
    })?.index;
  };
  const edgeLive = (index: number, unit: "req" | "msg") => {
    const i = now(index);
    return i === undefined ? undefined : live(snapshot, snapshot?.edges[edgeKey(i)], unit);
  };
  const edgeTarget = (index: number): Lens["target"] => {
    const i = now(index);
    return i === undefined ? { kind: "node", id: serviceId } : { kind: "edge", index: i };
  };

  // Routes: who sends traffic here, and the route's own numbers.
  const inbound = system.edges.filter((e) => e.to === serviceId && e.protocol === "http");
  for (const r of f.routes.filter((x) => x.file === file && x.path !== null)) {
    const path = `${r.prefix}${r.path}`;
    // Blocks whose code is analyzed call the routes their code names; others (the gateway, a
    // Next.js app) may call any route.
    const callers = new Set(inbound.filter((e) => !facts.services[e.from]).map((e) => e.from));
    for (const other of services) {
      const of = facts.services[other.id];
      for (const c of of?.calls ?? []) {
        const s = lookup(other.symbols, c.via);
        if (s?.target === serviceId && c.path && routeMatches({ method: r.method, path }, { method: c.method, path: c.path })) callers.add(other.id);
      }
    }
    const numbers = live(snapshot, snapshot?.routes?.[serviceId]?.[`${r.method} ${path}`], "req");
    const from = [...callers].sort();
    out.push({
      function: r.function ?? "",
      line: lineOf(r.function ?? "", r.line),
      title: [`${r.method} ${path}`, from.length ? `← ${from.join(", ")}` : undefined, numbers].filter(Boolean).join(" · "),
      tooltip: from.length
        ? `Served by ${serviceId}; called by ${from.join(", ")}.${numbers ? ` Live numbers for this route over the last ${snapshot!.windowSec}s.` : ""} Click to show it on the diagram.`
        : `Served by ${serviceId}. No connection on the diagram, and no analyzed code, calls it.`,
      target: inbound.length === 1 ? edgeTarget(inbound[0]!.index) : { kind: "node", id: serviceId },
    });
  }

  // Outbound: every connection a function uses, through generated names.
  const byFunction = new Map<string, { line: number; edges: Map<number, "req" | "msg"> }>();
  for (const u of [...f.uses.map((x) => ({ ...x, name: x.name })), ...f.calls.map((c) => ({ ...c, name: c.via }))]) {
    if (u.file !== file || !u.function) continue;
    const symbol = lookup(service.symbols, u.name);
    if (!symbol || symbol.kind === "handler") continue;
    const entry = byFunction.get(u.function) ?? { line: lineOf(u.function, u.line), edges: new Map() };
    for (const index of symbol.edges) {
      const edge = system.edges.find((e) => e.index === index);
      // A dependency on a broker also stands for consume edges: only the publish ones are this code's.
      if (!edge || ((edge.protocol === "amqp" || edge.protocol === "kafka") && edge.config.mode !== "publish")) continue;
      if (symbol.kind === "publisher" || edge.protocol === "http" || symbol.channel === undefined) {
        entry.edges.set(index, edge.protocol === "amqp" || edge.protocol === "kafka" ? "msg" : "req");
      }
    }
    if (entry.edges.size) byFunction.set(u.function, entry);
  }
  for (const [fn, { line, edges }] of byFunction) {
    for (const [index, unit] of [...edges].sort((a, b) => a[0] - b[0])) {
      const e = edgeRef(system.edges.find((x) => x.index === index)!);
      const numbers = edgeLive(index, unit);
      out.push({
        function: fn,
        line,
        title: [`→ ${e.to}${channelOf(e)}`, numbers ? `${e.from}→${e.to} ${numbers}` : undefined].filter(Boolean).join(" · "),
        tooltip: `Uses the connection ${e.from} → ${e.to}${channelOf(e)} (${e.protocol}).${numbers ? " The live numbers are the whole connection's, from every caller in this block." : ""} Click to show it on the diagram.`,
        target: edgeTarget(index),
      });
    }
  }

  // Inbound messages: worker handlers and the read model's apply.
  const consumed = (fn: string) => {
    if (service.kind === "worker" && file === "app/handlers.py") {
      const h = service.symbols.find((s) => s.kind === "handler" && s.name === `app.handlers.${fn}`);
      return h ? h.edges : [];
    }
    if (service.kind === "projection" && file === "app/projection.py" && fn === "apply") {
      return system.edges.filter((e) => e.from === serviceId && e.protocol === "kafka" && e.config.mode === "consume").map((e) => e.index);
    }
    return [];
  };
  for (const fn of f.functions.filter((x) => x.file === file)) {
    for (const index of consumed(fn.name)) {
      const edge = system.edges.find((e) => e.index === index);
      if (!edge) continue;
      const e = edgeRef(edge);
      const parts = [`← ${e.to}${channelOf(e)}`];
      const numbers = edgeLive(index, "msg");
      if (numbers) parts.push(numbers);
      if (numbers && e.channel) {
        const q = snapshot?.nodes[e.to]?.queues?.find((x) => x.name === e.channel);
        if (q) parts.push(`${q.ready} waiting${q.dead ? ` · ${q.dead} dead-lettered` : ""}`);
        const lag = snapshot?.nodes[serviceId]?.lag?.find((x) => x.topic === e.channel) ?? snapshot?.nodes[e.to]?.lag?.find((x) => x.topic === e.channel && x.group.includes(serviceId));
        if (lag) parts.push(`lag ${lag.lag}${lag.dead ? ` · ${lag.dead} dead-lettered` : ""}`);
      }
      out.push({
        function: fn.name,
        line: fn.line,
        title: parts.join(" · "),
        tooltip: `Called for each message ${serviceId} consumes from ${e.to}${channelOf(e)}. Click to show the connection on the diagram.`,
        target: edgeTarget(index),
      });
    }
  }
  return out;
}

/**
 * Where a lens goes in the current text, which may have changed since the analysis: the line of
 * the first decorator above `def <name>(`, nearest to where it was. undefined when it is gone.
 */
export function lensLine(lines: string[], fn: string, was: number): number | undefined {
  const def = new RegExp(`^\\s*(async\\s+)?def\\s+${fn}\\s*[(\\[]`);
  let best: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    if (def.test(lines[i]!) && (best === undefined || Math.abs(i + 1 - was) < Math.abs(best + 1 - was))) best = i;
  }
  if (best === undefined) return undefined;
  // Walk up over the decorators, including multi-line ones: lines indented deeper than the def,
  // or closing brackets, belong to a decorator above.
  const indent = /^\s*/.exec(lines[best]!)![0].length;
  let line = best;
  for (let i = best - 1; i >= 0; i--) {
    const text = lines[i]!;
    if (!text.trim()) break;
    const own = /^\s*/.exec(text)![0].length;
    if (own === indent && text.trim().startsWith("@")) line = i;
    else if (own > indent || (own === indent && /^[)\]}]/.test(text.trim()))) continue;
    else break;
  }
  return line;
}
