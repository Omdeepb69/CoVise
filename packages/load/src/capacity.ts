import { channelOf, edgeKey, isMessagingEdge, type LiveSnapshot, type NormalizedSystem } from "@covise/core";
import type { Scenario } from "./scenario.js";

/** Where a number in a formula comes from. */
export type Source = "config" | "measured" | "assumed";

export interface Input {
  name: string;
  value: number;
  unit?: string;
  source: Source;
}

/** One thing that caps how many requests per second the system takes in. */
export interface Limit {
  kind: "rate-limit" | "pool" | "cpu" | "drain";
  /** The block it is about. */
  block: string;
  /** The connection, for pools and queues: "api → db". */
  connection?: string;
  /** Requests per second at the entry (the load target) this allows. */
  capacity: number;
  /** Requests per second through this thing per request per second at the entry. */
  share: number;
  /** How it was worked out, in words: "2 connections ÷ 0.105 s held per request". */
  formula: string;
  inputs: Input[];
  /** Async paths do not slow requests down: past their capacity a queue grows instead. */
  async?: boolean;
}

/** CPU per block, in percent of one core, summed over its containers (docker stats). */
export type CpuUse = Record<string, { cpu: number; containers: number }>;

/**
 * Container CPU measured while a known rate of the scenario ran, and with nothing running:
 * real CPU per request, including the framework, telemetry and logging that spans do not show.
 */
export interface CpuSample {
  /** Requests per second achieved at the entry while busy was sampled. */
  rate: number;
  busy: CpuUse;
  idle?: CpuUse;
  /** CPU cores of the machine (or Docker's VM): every container shares them. */
  hostCores?: number;
}

export interface Estimate {
  target: string;
  /**
   * The lowest limit: the rate the design should hold. Async limits count too: past them a
   * backlog grows, and a benchmark does not call that sustained. undefined when nothing could be modelled.
   */
  capacity?: number;
  binding?: Limit;
  limits: Limit[];
  /** At the expected rate, if one was given: how loaded each limit would be. */
  expected?: { rate: number; load: { limit: Limit; utilization: number }[] };
  /** What the estimate leaves out, so a gap between prediction and measurement can be explained. */
  notModelled: string[];
}

const PY_HTTP = new Set(["fastapi-service", "saga", "read-model"]);

const round = (n: number, digits = 0) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};
const ms = (n: number) => `${round(n, 1)} ms`;

/**
 * Predicts the request rate a design holds, from its configuration and the time each route took
 * at low load (snapshot.routes, measured while little else ran). Each limit is a formula over
 * labelled inputs, so a person can check it; what cannot be known is listed, not guessed.
 *
 * - A gateway's per-client rate limit caps all load from one client.
 * - A database connection is held for the whole request (measured: SQLAlchemy keeps it until the
 *   session closes at the end of the request), so a pool allows connections ÷ request time.
 * - A Python process uses at most one core: processes ÷ CPU per request. CPU per request is the
 *   container CPU measured at a known rate (minus idle) when a sample is given, else the route time
 *   not spent waiting on calls, which leaves out framework and telemetry overhead.
 * - A queue drains at consumers ÷ handling time, and no faster than its consumers' CPU allows;
 *   past that, a backlog grows.
 * - All containers share the machine's cores.
 */
export function estimateCapacity(system: NormalizedSystem, scenario: Scenario, snapshot: LiveSnapshot, expectedRate?: number, cpu?: CpuSample): Estimate {
  const limits: Limit[] = [];
  const notModelled = new Set<string>();
  const node = (id: string) => system.nodes.find((n) => n.id === id);
  const total = scenario.requests.reduce((a, r) => a + r.weight, 0) || 1;
  const target = node(scenario.target);
  const hostCores = cpu?.hostCores;
  /** Percent of one core a block used for the load, above what it uses idle. */
  const used = (id: string): number | undefined => {
    const busy = cpu?.busy[id];
    if (!cpu || !busy || cpu.rate <= 0) return undefined;
    const value = busy.cpu - (cpu.idle?.[id]?.cpu ?? 0);
    // Below 1% of a core the sample is mostly noise.
    return value >= 1 ? value : undefined;
  };
  const cpuInputs = (id: string, pct: number): Input[] => [
    { name: `${id} CPU while ${round(cpu!.rate, 1)} req/s ran`, value: round(cpu!.busy[id]!.cpu, 1), unit: "% of a core", source: "measured" },
    { name: `${id} CPU idle`, value: round(cpu!.idle?.[id]?.cpu ?? 0, 1), unit: "% of a core", source: cpu!.idle ? "measured" : "assumed" },
    { name: `${id} CPU for the load`, value: round(pct, 1), unit: "% of a core", source: "measured" },
  ];
  const cores = (processes: number) => (hostCores ? Math.min(processes, hostCores) : processes);

  if (target?.type === "nginx") {
    if (target.config.rateLimitEnabled) {
      const rps = Number(target.config.rateLimitRps);
      limits.push({
        kind: "rate-limit",
        block: target.id,
        capacity: rps,
        share: 1,
        formula: `${target.id} lets one client send ${rps} requests per second, and all of this load comes from one client`,
        inputs: [{ name: "rateLimitRps", value: rps, unit: "req/s", source: "config" }],
      });
    }
    notModelled.add(`${target.id}'s own CPU (nginx forwards tens of thousands of requests per second per core)`);
    for (const e of system.edges.filter((x) => x.from === target.id && x.protocol === "ws")) {
      notModelled.add(`WebSockets to ${e.to}: a load test of HTTP requests does not open sockets, and their cost is open connections and fan-out, not requests per second`);
    }
  }

  // Per service: the routes the mix sends to it, their share and measured time.
  const byService = new Map<string, { share: number; route: string; ms: number; reaches: string[] }[]>();
  for (const r of scenario.requests) {
    if (!r.served) {
      notModelled.add(`${r.name}: no route in the code serves it, so its cost is unknown`);
      continue;
    }
    const stats = snapshot.routes?.[r.served.service]?.[r.served.route];
    if (!stats?.count) {
      notModelled.add(`${r.name}: no measured time for ${r.served.service}'s ${r.served.route} yet (send some traffic first)`);
      continue;
    }
    const list = byService.get(r.served.service) ?? [];
    list.push({ share: r.weight / total, route: r.served.route, ms: stats.p50, reaches: r.served.reaches });
    byService.set(r.served.service, list);
  }

  for (const [id, routes] of byService) {
    const svc = node(id);
    if (!svc) continue;
    const replicas = Number(svc.config.replicas ?? 1);
    const processes = Number(svc.config.processes ?? 1);
    const share = routes.reduce((a, r) => a + r.share, 0);
    const sizing: Input[] = [
      { name: `${id} replicas`, value: replicas, source: "config" },
      { name: `${id} processes per replica`, value: processes, source: "config" },
    ];

    // Database pools: a connection is held for the whole request.
    for (const e of system.edges) {
      if (e.from !== id || e.protocol !== "sql") continue;
      const using = routes.filter((r) => r.reaches.includes(e.to));
      if (!using.length) continue;
      const pool = Number((e.config as { poolSize?: number }).poolSize ?? 5);
      const connections = replicas * processes * pool * 2;
      const heldMs = using.reduce((a, r) => a + r.share * r.ms, 0);
      const usingShare = using.reduce((a, r) => a + r.share, 0);
      limits.push({
        kind: "pool",
        block: e.to,
        connection: `${id} → ${e.to}`,
        capacity: connections / (heldMs / 1000),
        share: usingShare,
        formula: `${connections} connections (${replicas} × ${processes} × pool ${pool} + overflow ${pool}) ÷ ${ms(heldMs / usingShare)} each request holds one, for ${round(usingShare * 100)}% of requests`,
        inputs: [
          ...sizing,
          { name: `${id} → ${e.to} poolSize`, value: pool, source: "config" },
          { name: "max_overflow (generated: equal to poolSize)", value: pool, source: "config" },
          ...using.map((r): Input => ({ name: `${r.route} p50`, value: round(r.ms, 1), unit: "ms", source: "measured" })),
          { name: "connection held for the whole request", value: 1, source: "measured" },
        ],
      });
      const pooler = node(e.to);
      if (pooler?.type === "pgbouncer") {
        notModelled.add(`${e.to}'s shared pool of ${Number(pooler.config.poolSize ?? 20)} database connections (${pooler.config.poolMode === "session" ? "held while a client stays connected" : "held only while a transaction runs"}): past it, clients wait in PgBouncer's queue`);
      }
      notModelled.add(`${e.to}'s own CPU and disk (assumed to keep up with the queries it gets)`);
    }

    // CPU: measured per request when a sample is given, else the time not spent waiting on calls.
    const measuredPct = used(id);
    const usable = cores(replicas * processes);
    if (measuredPct !== undefined) {
      // CPU seconds per request that reaches this service.
      const perRequest = measuredPct / 100 / (cpu!.rate * share);
      limits.push({
        kind: "cpu",
        block: id,
        capacity: usable / perRequest / share,
        share,
        formula: `${usable} cores (${replicas} × ${processes} processes${usable < replicas * processes ? `, capped at the machine's ${hostCores}` : ""}) ÷ ${ms(perRequest * 1000)} of CPU per request (measured: ${round(measuredPct)}% of a core at ${round(cpu!.rate * share, 1)} req/s)`,
        inputs: [...sizing, ...cpuInputs(id, measuredPct), { name: "a Python process uses at most one core", value: 1, source: "assumed" }],
      });
    } else {
      let cpuMs = 0;
      const selfInputs: Input[] = [];
      for (const r of routes) {
        let waiting = 0;
        for (const e of system.edges) {
          if (e.from !== id || !r.reaches.includes(e.to)) continue;
          const s = snapshot.edges[edgeKey(e.index)];
          if (s?.count) waiting += s.p50;
        }
        const self = Math.max(r.ms - waiting, 0.5);
        cpuMs += r.share * self;
        selfInputs.push({ name: `${r.route}: own time (p50 ${ms(r.ms)} minus calls ${ms(waiting)})`, value: round(self, 1), unit: "ms", source: "measured" });
      }
      limits.push({
        kind: "cpu",
        block: id,
        capacity: usable / (cpuMs / 1000),
        share,
        formula: `${usable} processes (${replicas} × ${processes}) ÷ ${ms(cpuMs / share)} of their own time per request`,
        inputs: [...sizing, ...selfInputs, { name: "a process works on one request at a time; waiting on calls costs it nothing", value: 1, source: "assumed" }],
      });
      notModelled.add(`${id}'s framework, telemetry and logging CPU (no container CPU was measured, so its CPU limit is too high)`);
    }

    // Calls to other services of ours: their time is in this route's, their own limits are not.
    for (const e of system.edges) {
      if (e.from !== id || e.protocol !== "http" || !PY_HTTP.has(node(e.to)?.type ?? "")) continue;
      if (!routes.some((r) => r.reaches.includes(e.to))) continue;
      notModelled.add(`${e.to}'s own limits, behind ${id} → ${e.to}: the estimate covers the services the requests enter, not services they call in turn (their time is counted in ${id}'s)`);
    }

    // Messages: produced per request, drained by consumers.
    for (const e of system.edges) {
      if (e.from !== id || !isMessagingEdge(e)) continue;
      const producing = routes.filter((r) => r.reaches.includes(e.to)).reduce((a, r) => a + r.share, 0);
      if (!producing) continue;
      const topic = channelOf(e);
      for (const c of system.edges) {
        if (c.to !== e.to || c.from === id || !isMessagingEdge(c) || c.config.mode !== "consume") continue;
        if (channelOf(c) !== topic) continue;
        const consumer = node(c.from);
        const handled = snapshot.nodes[c.from]?.inbound;
        if (!consumer || !handled?.count) {
          notModelled.add(`how fast ${c.from} handles ${topic} (no measured handling time yet)`);
          continue;
        }
        const replicasC = Number(consumer.config.replicas ?? 1);
        let parallel: number;
        let how: string;
        const inputs: Input[] = [{ name: `${c.from} replicas`, value: replicasC, source: "config" }];
        if (c.protocol === "amqp") {
          const prefetch = Number((c.config as { prefetch?: number }).prefetch ?? 10);
          parallel = replicasC * prefetch;
          how = `${parallel} messages at once (${replicasC} × prefetch ${prefetch})`;
          inputs.push({ name: `${c.from} prefetch`, value: prefetch, source: "config" });
        } else if (c.protocol === "nats") {
          // JetStream caps unacknowledged messages per durable consumer, which its replicas share.
          const pending = c.config.prefetch;
          parallel = Math.min(replicasC * pending, pending);
          how = `${parallel} messages at once (max ack pending ${pending}, shared by ${replicasC} replicas)`;
          inputs.push({ name: `${c.from} max ack pending`, value: pending, source: "config" });
        } else {
          const partitions = Number((e.config as { partitions?: number }).partitions ?? 1);
          parallel = Math.min(replicasC, partitions);
          how = `${parallel} at once (one per partition: ${replicasC} replicas, ${partitions} partitions)`;
          inputs.push({ name: `${topic} partitions`, value: partitions, source: "config" });
        }
        inputs.push({ name: `${c.from} handling p50`, value: round(handled.p50, 1), unit: "ms", source: "measured" });
        inputs.push({ name: "one message per request that writes to it", value: 1, source: "assumed" });
        limits.push({
          kind: "drain",
          block: c.from,
          connection: `${id} → ${e.to} → ${c.from}`,
          capacity: parallel / (handled.p50 / 1000) / producing,
          share: producing,
          formula: `${how} ÷ ${ms(handled.p50)} per message, for the ${round(producing * 100)}% of requests that send one`,
          inputs,
          async: true,
        });
        // Concurrency is not cores: a worker is one Python process, however many messages it holds.
        const consumerPct = used(c.from);
        if (consumerPct !== undefined) {
          const processesC = Number(consumer.config.processes ?? 1);
          const usableC = cores(replicasC * processesC);
          const perMessage = consumerPct / 100 / (cpu!.rate * producing);
          limits.push({
            kind: "cpu",
            block: c.from,
            connection: `${id} → ${e.to} → ${c.from}`,
            capacity: usableC / perMessage / producing,
            share: producing,
            formula: `${usableC} cores (${replicasC} × ${processesC} process) ÷ ${ms(perMessage * 1000)} of CPU per message, for the ${round(producing * 100)}% of requests that send one`,
            inputs: [
              { name: `${c.from} replicas`, value: replicasC, source: "config" },
              ...cpuInputs(c.from, consumerPct),
              { name: "a Python process uses at most one core", value: 1, source: "assumed" },
            ],
            async: true,
          });
        } else notModelled.add(`${c.from}'s CPU (one Python process, whatever its prefetch): not measured, so its queue may back up sooner than the drain limit says`);
      }
    }
  }

  for (const n of system.nodes) {
    if (n.type === "redis") notModelled.add(`${n.id} (Redis answers about 100,000 simple commands per second: rarely the limit here)`);
    if (n.type === "external-api") notModelled.add(`${n.id}'s capacity and rate limits (a third party)`);
  }

  // Every container, the load generator included, shares the machine's cores.
  if (cpu && hostCores) {
    const all = Object.entries(cpu.busy).map(([id, b]) => [id, Math.max(b.cpu - (cpu.idle?.[id]?.cpu ?? 0), 0)] as const);
    const total = all.reduce((a, [, v]) => a + v, 0);
    if (total >= 1) {
      const perRequest = total / 100 / cpu.rate;
      limits.push({
        kind: "cpu",
        block: "this machine",
        capacity: hostCores / perRequest,
        share: 1,
        formula: `${hostCores} cores ÷ ${ms(perRequest * 1000)} of CPU per request across every container (measured: ${round(total)}% of a core at ${round(cpu.rate, 1)} req/s)`,
        inputs: [
          { name: "machine cores", value: hostCores, source: "measured" },
          ...all.filter(([, v]) => v >= 0.5).sort((a, b) => b[1] - a[1]).map(([id, v]): Input => ({ name: `${id} CPU for the load`, value: round(v, 1), unit: "% of a core", source: "measured" })),
          { name: "nothing else on the machine needs its CPU", value: 1, source: "assumed" },
        ],
      });
    }
  }

  // A backlog that keeps growing fails a benchmark step, so async limits bind too.
  const binding = limits.reduce<Limit | undefined>((a, l) => (!a || l.capacity < a.capacity ? l : a), undefined);
  const out: Estimate = { target: scenario.target, limits, notModelled: [...notModelled], ...(binding ? { capacity: round(binding.capacity), binding } : {}) };
  if (expectedRate !== undefined) {
    out.expected = { rate: expectedRate, load: limits.map((limit) => ({ limit, utilization: expectedRate / limit.capacity })).sort((a, b) => b.utilization - a.utilization) };
  }
  return out;
}

/** Whether a measured sustained rate agrees with the prediction: within 30%. */
export function agrees(predicted: number, measured: number): boolean {
  return Math.abs(predicted - measured) <= 0.3 * Math.max(predicted, measured);
}

const KIND: Record<Limit["kind"], string> = { "rate-limit": "rate limit", pool: "connection pool", cpu: "CPU", drain: "queue drain" };

export function formatEstimate(e: Estimate): string {
  const lines: string[] = [];
  if (e.binding) {
    const where = e.binding.kind === "cpu" && e.binding.async ? e.binding.block : (e.binding.connection ?? e.binding.block);
    lines.push(
      `Predicted from the design: about ${e.capacity} requests per second to ${e.target}, limited by ${where}'s ${KIND[e.binding.kind]}${e.binding.async ? `: past it the backlog of ${e.binding.connection} grows` : ""}.`,
    );
  } else lines.push(`Could not predict a capacity for ${e.target}: nothing on its path could be modelled.`);
  if (e.expected) {
    lines.push("", `At ${e.expected.rate} requests per second:`);
    for (const { limit, utilization } of e.expected.load) {
      const pct = round(utilization * 100);
      const verdict = utilization > 1 ? (limit.async ? "OVER: the queue grows without end" : "OVER: requests queue up and fail") : utilization > 0.8 ? "close to its limit" : "fine";
      lines.push(`  ${(limit.connection ?? limit.block).padEnd(24)} ${KIND[limit.kind].padEnd(16)} ${String(pct).padStart(5)}% of ${round(limit.capacity)} req/s  ${verdict}`);
    }
  }
  lines.push("", "Limits:");
  for (const l of [...e.limits].sort((a, b) => a.capacity - b.capacity)) {
    lines.push(`  ${round(l.capacity)} req/s  ${l.connection ?? l.block} ${KIND[l.kind]}${l.async ? " (async: past it a backlog grows)" : ""}: ${l.formula}`);
    for (const i of l.inputs) lines.push(`      ${i.source.padEnd(8)} ${i.name}${i.value !== 1 || i.unit ? ` = ${i.value}${i.unit ? ` ${i.unit}` : ""}` : ""}`);
  }
  if (e.notModelled.length) {
    lines.push("", "Not modelled:");
    for (const n of e.notModelled) lines.push(`  ${n}`);
  }
  return lines.join("\n");
}
