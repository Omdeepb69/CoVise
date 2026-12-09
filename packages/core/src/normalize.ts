import type { z } from "zod";
import type { BlockManifest, BlockRegistry } from "./block.js";
import { NODE_ID, type RawEdge, type SystemModel } from "./model.js";
import { EDGE_CONFIG, PROTOCOLS, isMessaging, type EdgeConfigMap, type MessagingProtocol, type Protocol } from "./protocols.js";

export type Severity = "error" | "warning" | "info";

export type DiagnosticTarget = { kind: "node"; id: string } | { kind: "edge"; index: number } | { kind: "system" };

export interface Diagnostic {
  code: string;
  severity: Severity;
  message: string;
  target: DiagnosticTarget;
  explain?: string;
}

export interface NormalizedNode {
  id: string;
  type: string;
  label: string;
  manifest: BlockManifest;
  config: Record<string, unknown>;
}

export type NormalizedEdge = {
  [P in Protocol]: {
    index: number;
    from: string;
    to: string;
    protocol: P;
    config: EdgeConfigMap[P];
  };
}[Protocol];

export interface NormalizedSystem {
  name: string;
  nodes: NormalizedNode[];
  edges: NormalizedEdge[];
  diagnostics: Diagnostic[];
}

export function edgeKey(index: number): string {
  return `e${index}`;
}

function issuesToText(error: z.ZodError): string {
  return error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");
}

export function candidateProtocols(source: BlockManifest, target: BlockManifest): Protocol[] {
  // A public gateway forwarding straight to a third party would make your system an open proxy.
  if (source.entrypoint && target.category === "external") return [];
  return source.calls.filter((p) => target.serves.includes(p));
}

export function normalize(system: SystemModel, registry: BlockRegistry): NormalizedSystem {
  const diagnostics: Diagnostic[] = [];
  const nodes: NormalizedNode[] = [];
  const byId = new Map<string, NormalizedNode>();

  for (const [id, raw] of Object.entries(system.nodes)) {
    if (!NODE_ID.test(id)) {
      diagnostics.push({
        code: "invalid-id",
        severity: "error",
        message: `"${id}" is not a valid name. Use lowercase letters, digits and '-', starting with a letter.`,
        target: { kind: "node", id },
      });
      continue;
    }
    const manifest = registry.get(raw.type);
    if (!manifest) {
      diagnostics.push({
        code: "unknown-type",
        severity: "error",
        message: `${id}: unknown block type "${raw.type}".`,
        target: { kind: "node", id },
      });
      continue;
    }
    const parsed = manifest.config.safeParse(raw.config ?? {});
    if (!parsed.success) {
      diagnostics.push({
        code: "invalid-config",
        severity: "error",
        message: `${id}: ${issuesToText(parsed.error)}`,
        target: { kind: "node", id },
      });
    }
    const node: NormalizedNode = {
      id,
      type: raw.type,
      label: raw.label ?? id,
      manifest,
      config: parsed.success ? (parsed.data as Record<string, unknown>) : (manifest.config.parse({}) as Record<string, unknown>),
    };
    nodes.push(node);
    byId.set(id, node);
  }

  const edges: NormalizedEdge[] = [];
  system.edges.forEach((raw: RawEdge, index) => {
    const target: DiagnosticTarget = { kind: "edge", index };
    const from = byId.get(raw.from);
    const to = byId.get(raw.to);
    if (!system.nodes[raw.from] || !system.nodes[raw.to]) {
      diagnostics.push({
        code: "dangling-edge",
        severity: "error",
        message: `Connection ${raw.from} → ${raw.to} references a block that does not exist.`,
        target,
      });
      return;
    }
    if (!from || !to) return;
    if (raw.from === raw.to) {
      diagnostics.push({ code: "self-edge", severity: "error", message: `${raw.from} cannot connect to itself.`, target });
      return;
    }
    const candidates = candidateProtocols(from.manifest, to.manifest);
    let protocol: Protocol | undefined;
    if (raw.protocol !== undefined) {
      if (!(PROTOCOLS as readonly string[]).includes(raw.protocol) || !candidates.includes(raw.protocol as Protocol)) {
        diagnostics.push({
          code: "incompatible-edge",
          severity: "error",
          message: `${from.manifest.label} cannot talk to ${to.manifest.label} over "${raw.protocol}".`,
          target,
        });
        return;
      }
      protocol = raw.protocol as Protocol;
    } else {
      protocol = candidates[0];
    }
    if (!protocol) {
      diagnostics.push({
        code: "incompatible-edge",
        severity: "error",
        message: `${from.manifest.label} (${raw.from}) has no way to call ${to.manifest.label} (${raw.to}).`,
        target,
        explain: `${from.manifest.label} speaks ${from.manifest.calls.join(", ") || "nothing outbound"}; ${to.manifest.label} serves ${to.manifest.serves.join(", ") || "nothing"}.`,
      });
      return;
    }
    const schema = EDGE_CONFIG[protocol];
    const parsed = schema.safeParse(raw.config ?? {});
    if (!parsed.success) {
      diagnostics.push({
        code: "invalid-config",
        severity: "error",
        message: `${raw.from} → ${raw.to}: ${issuesToText(parsed.error)}`,
        target,
      });
    }
    const config = parsed.success ? parsed.data : schema.parse({});
    edges.push({ index, from: raw.from, to: raw.to, protocol, config } as NormalizedEdge);
  });

  return { name: system.name, nodes, edges, diagnostics };
}

export function outgoing(system: NormalizedSystem, id: string): NormalizedEdge[] {
  return system.edges.filter((e) => e.from === id);
}

export function incoming(system: NormalizedSystem, id: string): NormalizedEdge[] {
  return system.edges.filter((e) => e.to === id);
}

export function nodeById(system: NormalizedSystem, id: string): NormalizedNode {
  const node = system.nodes.find((n) => n.id === id);
  if (!node) throw new Error(`Unknown node ${id}`);
  return node;
}

export interface ResolvedConnection {
  from: "source" | "target";
  protocol: Protocol;
  mode?: "publish" | "consume";
}

const isBroker = (m: BlockManifest) => m.serves.some(isMessaging);

/** An edge to a broker: a publisher or a consumer of a queue, topic or subject. */
export type MessagingEdge = Extract<NormalizedEdge, { protocol: MessagingProtocol }>;
export const isMessagingEdge = (edge: NormalizedEdge): edge is MessagingEdge => isMessaging(edge.protocol);

/** The queue, topic or subject a messaging edge carries. */
export function channelOf(edge: NormalizedEdge): string | undefined {
  switch (edge.protocol) {
    case "amqp":
      return edge.config.queue;
    case "kafka":
      return edge.config.topic;
    case "nats":
      return edge.config.subject;
    default:
      return undefined;
  }
}

/** What the broker calls a channel: queue, topic or subject. */
export const channelWord = (protocol: MessagingProtocol) => (protocol === "amqp" ? "queue" : protocol === "kafka" ? "topic" : "subject");

/** Whether a publish edge writes through the transactional outbox (RabbitMQ and Kafka only). */
export const viaOutbox = (edge: NormalizedEdge) => isMessagingEdge(edge) && edge.config.mode === "publish" && "delivery" in edge.config && edge.config.delivery === "outbox";

export function resolveConnection(source: BlockManifest, target: BlockManifest): ResolvedConnection | undefined {
  if (isBroker(source) && !isBroker(target)) {
    const protocol = candidateProtocols(target, source)[0];
    return protocol ? { from: "target", protocol, mode: "consume" } : undefined;
  }
  const protocol = candidateProtocols(source, target)[0];
  if (!protocol) return undefined;
  if (isMessaging(protocol)) {
    return { from: "source", protocol, mode: source.serves.length === 0 ? "consume" : "publish" };
  }
  return { from: "source", protocol };
}

export function isConsumeEdge(edge: NormalizedEdge): boolean {
  return isMessagingEdge(edge) && edge.config.mode === "consume";
}

export function suggestChannel(system: NormalizedSystem, broker: string, protocol: MessagingProtocol, mode: "publish" | "consume"): string {
  const onBroker = system.edges.filter((e) => e.to === broker && e.protocol === protocol);
  const opposite = mode === "publish" ? "consume" : "publish";
  const same = new Set(onBroker.filter((e) => "mode" in e.config && e.config.mode === mode).map(channelOf));
  const waiting = onBroker.filter((e) => "mode" in e.config && e.config.mode === opposite).map(channelOf).find((c) => !same.has(c));
  if (waiting) return waiting;
  const used = new Set(onBroker.map(channelOf));
  const base = protocol === "amqp" ? "tasks" : protocol === "kafka" ? "events" : "jobs";
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`;
}
