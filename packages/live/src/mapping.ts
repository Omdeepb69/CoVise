import { channelOf as edgeChannel, isMessaging, isMessagingEdge, type NormalizedEdge, type NormalizedSystem, type Protocol } from "@covise/core";
import type { Span } from "./otlp.js";

/** One direction of traffic between two blocks, as the diagram stores it (client to server). */
export interface Flow {
  from: string;
  to: string;
  protocol: Protocol;
  mode?: "publish" | "consume";
  channel?: string;
}

export function flowKey(f: Flow): string {
  return `${f.from}>${f.to}|${f.protocol}|${f.mode ?? ""}|${f.channel ?? ""}`;
}

/** The block a client span talks to. Hostnames in Compose are block ids. */
export function peerOf(span: Span): string | undefined {
  const a = span.attributes;
  const direct = a["covise.peer"] ?? a["server.address"] ?? a["net.peer.name"];
  if (direct !== undefined && direct !== "") return String(direct).split(":")[0];
  const url = a["url.full"] ?? a["http.url"];
  if (url && span.kind === "client") {
    try {
      return new URL(String(url)).hostname;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function protocolOf(span: Span): Protocol | undefined {
  return protocolOfAttributes(span.attributes);
}

export function protocolOfAttributes(a: Span["attributes"]): Protocol | undefined {
  const messaging = a["messaging.system"];
  if (messaging === "kafka") return "kafka";
  if (messaging === "rabbitmq") return "amqp";
  if (messaging === "nats") return "nats";
  const db = a["db.system.name"] ?? a["db.system"];
  if (db === "redis") return "redis";
  if (db === "postgresql" || db === "mysql") return "sql";
  if (db === "mongodb") return "mongo";
  if (db === "elasticsearch") return "search";
  if (db === "cassandra") return "cql";
  if (db === "qdrant") return "vector";
  if (a["rpc.service"] === "S3") return "s3";
  if (a["http.request.method"] !== undefined || a["http.method"] !== undefined) return "http";
  return undefined;
}

/**
 * Housekeeping spans that are not requests: opening a pooled connection is
 * part of a request's trace, but counting it would double the edge's rate.
 */
export function isHousekeeping(span: Span): boolean {
  return span.name === "connect" && protocolOf(span) === "sql";
}

/** Flow for a span that calls out of its node: client, producer or consumer spans. */
export function outboundFlow(span: Span): Flow | undefined {
  if (span.kind !== "client" && span.kind !== "producer" && span.kind !== "consumer") return undefined;
  const peer = peerOf(span);
  const protocol = protocolOf(span);
  if (!peer || !protocol || peer === span.node) return undefined;
  if (isMessaging(protocol)) {
    const channel = String(span.attributes["messaging.destination.name"] ?? "") || undefined;
    return { from: span.node, to: peer, protocol, mode: span.kind === "consumer" ? "consume" : "publish", channel };
  }
  return { from: span.node, to: peer, protocol };
}

function channelOf(edge: NormalizedEdge): { mode?: string; channel?: string } {
  return isMessagingEdge(edge) ? { mode: edge.config.mode, channel: edgeChannel(edge) } : {};
}

/** The edge on the diagram that carries this flow, if one does. */
export function matchEdge(system: NormalizedSystem, flow: Flow): NormalizedEdge | undefined {
  const candidates = system.edges.filter((e) => e.from === flow.from && e.to === flow.to && e.protocol === flow.protocol);
  if (!isMessaging(flow.protocol)) return candidates[0];
  return (
    candidates.find((e) => {
      const c = channelOf(e);
      return c.mode === flow.mode && (!flow.channel || c.channel === flow.channel);
    }) ?? undefined
  );
}
