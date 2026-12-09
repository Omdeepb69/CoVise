import type { NormalizedEdge, NormalizedNode, NormalizedSystem } from "@covise/core";
import { pyIdent } from "../naming.js";

export interface Channel {
  kind: "amqp" | "kafka";
  broker: string;
  name: string;
  fn: string;
  edges: NormalizedEdge[];
  partitions: number;
  prefetch: number;
  maxRetries: number;
  peers: string[];
  /** Publish through the transactional outbox instead of sending directly. */
  outbox: boolean;
  /** Stable name of the channel inside the outbox table. */
  key: string;
}

function collect(system: NormalizedSystem, node: NormalizedNode, mode: "publish" | "consume", prefix: string): Channel[] {
  const map = new Map<string, Channel>();
  for (const edge of system.edges) {
    if (edge.from !== node.id) continue;
    if (edge.protocol !== "amqp" && edge.protocol !== "kafka") continue;
    if (edge.config.mode !== mode) continue;
    const name = edge.protocol === "amqp" ? edge.config.queue : edge.config.topic;
    const key = `${edge.protocol}:${edge.to}:${name}`;
    const existing = map.get(key);
    if (existing) {
      existing.edges.push(edge);
      existing.outbox ||= mode === "publish" && edge.config.delivery === "outbox";
      continue;
    }
    const opposite = mode === "publish" ? "consume" : "publish";
    const peers = system.edges
      .filter(
        (e) =>
          e.to === edge.to &&
          e.protocol === edge.protocol &&
          (e.protocol === "amqp" || e.protocol === "kafka") &&
          e.config.mode === opposite &&
          (e.protocol === "amqp" ? e.config.queue : e.config.topic) === name,
      )
      .map((e) => e.from);
    map.set(key, {
      kind: edge.protocol,
      broker: edge.to,
      name,
      fn: `${prefix}_${pyIdent(name)}`,
      edges: [edge],
      partitions: edge.protocol === "kafka" ? edge.config.partitions : 1,
      prefetch: edge.protocol === "amqp" ? edge.config.prefetch : 1,
      maxRetries: edge.config.maxRetries,
      peers: [...new Set(peers)].sort(),
      outbox: mode === "publish" && edge.config.delivery === "outbox",
      key,
    });
  }
  const channels = [...map.values()].sort((a, b) => a.fn.localeCompare(b.fn) || a.broker.localeCompare(b.broker));
  const counts = new Map<string, number>();
  for (const c of channels) counts.set(c.fn, (counts.get(c.fn) ?? 0) + 1);
  for (const c of channels) {
    if ((counts.get(c.fn) ?? 0) > 1) c.fn = `${prefix}_${pyIdent(c.broker)}_${pyIdent(c.name)}`;
  }
  return channels;
}

export function publishChannels(system: NormalizedSystem, node: NormalizedNode): Channel[] {
  return collect(system, node, "publish", "publish").map((c) =>
    c.kind === "kafka" ? { ...c, fn: c.fn.replace(/^publish_/, "send_") } : c,
  );
}

export function consumeChannels(system: NormalizedSystem, node: NormalizedNode): Channel[] {
  return collect(system, node, "consume", "handle");
}
