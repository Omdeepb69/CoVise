import { memo } from "react";
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type Edge, type EdgeProps } from "@xyflow/react";
import { formatMs, PROTOCOL_INFO, type NormalizedEdge, type Severity } from "@covise/core";
import { Icon, ProtocolGlyph, SeverityIcon } from "../components/Icon";
import { replayEdgeState, useLive } from "../live/liveStore";
import { dotsFor, edgeMetrics, errorLevel, faultBadge, faultLeft, isLive, strokeFor } from "../live/summary";
import { useStore } from "../store";

export type ConnectionEdgeData = {
  edge: NormalizedEdge;
  severity?: Severity;
};

export type ConnectionFlowEdge = Edge<ConnectionEdgeData, "connection">;

export function edgeCaption(edge: NormalizedEdge, fromIsGateway: boolean): { title: string; detail?: string } {
  switch (edge.protocol) {
    case "http":
      return fromIsGateway ? { title: edge.config.path, detail: edge.config.stripPrefix ? "strip" : undefined } : { title: "HTTP" };
    case "amqp":
      return { title: edge.config.queue, detail: edge.config.mode };
    case "kafka":
      return { title: edge.config.topic, detail: edge.config.mode };
    case "nats":
      return { title: edge.config.subject, detail: edge.config.mode };
    case "s3":
      return { title: edge.config.bucket };
    case "sql":
      return { title: "SQL", detail: `pool ${edge.config.poolSize}` };
    case "redis":
      return { title: "Redis" };
    case "mongo":
      return { title: "MongoDB", detail: `pool ${edge.config.poolSize}` };
    case "ws":
      return { title: edge.config.path, detail: "WebSocket" };
    case "search":
      return { title: "Search" };
    case "cql":
      return { title: "CQL", detail: edge.config.consistency };
    case "vector":
      return { title: "Vector" };
  }
}

const FLOW_SECONDS = 1.6;

function ConnectionEdgeView({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected, markerEnd }: EdgeProps<ConnectionFlowEdge>) {
  const select = useStore((s) => s.select);
  const gateway = useStore((s) => (data ? s.model.nodes[data.edge.from]?.type === "nginx" : false));
  const stats = useLive((s) => (isLive(s.snapshot) ? s.snapshot.edges[id] : undefined));
  const replay = useLive((s) => replayEdgeState(s.replay, id));
  const replayStep = useLive((s) => s.replay?.step ?? -1);
  const fault = useLive((s) => (isLive(s.snapshot) ? s.snapshot.faults?.find((f) => f.edge === id) : undefined));
  const at = useLive((s) => s.snapshot?.at ?? 0);
  if (!data) return null;
  const { edge, severity } = data;
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, curvature: 0.3 });
  const info = PROTOCOL_INFO[edge.protocol];
  const caption = edgeCaption(edge, gateway);
  const level = stats?.count ? errorLevel(stats) : undefined;
  const dots = stats ? dotsFor(stats.rate) : 0;
  const metrics = stats ? edgeMetrics(stats) : undefined;
  const width = stats ? strokeFor(stats.rate) : undefined;

  // The name starts with exactly what is visible: the title, then metrics when live, else the detail.
  // The fault badge is visible text too: it follows the rest, as on screen.
  const badge = fault ? ` ${faultBadge(fault)}` : "";
  const described = [
    stats ? `${caption.title} ${metrics}${badge}` : `${caption.title}${caption.detail ? ` ${caption.detail}` : ""}${badge}`,
    stats && caption.detail ? caption.detail : undefined,
    `${info.label} from ${edge.from} to ${edge.to}`,
    severity ? `has ${severity}` : undefined,
    fault ? `fault injected on purpose, ${faultLeft(fault, at)}` : undefined,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        className={`connection connection-${info.style}`}
        data-selected={selected || undefined}
        data-severity={stats ? undefined : severity}
        data-live={stats ? (stats.count ? "busy" : "idle") : undefined}
        data-level={level}
        data-replay={replay}
        style={width ? { strokeWidth: width } : undefined}
        interactionWidth={18}
      />
      {dots > 0 && (
        <g className="flow" data-level={level} aria-hidden="true">
          {Array.from({ length: dots }, (_, i) => (
            <circle
              key={i}
              className="flow-dot"
              r={2.6}
              style={{ offsetPath: `path("${path}")`, animationDelay: `${(-FLOW_SECONDS * i) / dots}s`, animationDuration: `${FLOW_SECONDS}s` }}
            />
          ))}
        </g>
      )}
      {(replay === "active" || replay === "error") && (
        <circle key={replayStep} className="replay-dot" data-error={replay === "error" || undefined} r={4.5} style={{ offsetPath: `path("${path}")` }} aria-hidden="true" />
      )}
      <EdgeLabelRenderer>
        <button
          type="button"
          className="edge-label nodrag nopan"
          data-selected={selected || undefined}
          data-protocol={edge.protocol}
          data-level={level}
          data-replay={replay}
          data-fault={fault?.kind}
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          onClick={(event) => {
            event.stopPropagation();
            select({ kind: "edge", index: edge.index });
          }}
          aria-label={described}
          title={stats?.count ? `p50 ${formatMs(stats.p50)}, p99 ${formatMs(stats.p99)}, ${stats.errors} of ${stats.count} failed` : undefined}
        >
          {severity && !stats ? <SeverityIcon severity={severity} size={11} /> : <ProtocolGlyph protocol={edge.protocol} size={7} />}
          <span className="edge-label-title">{caption.title}</span>
          {stats ? (
            <>
              {" "}
              <span className="edge-label-metrics">{metrics}</span>
            </>
          ) : (
            caption.detail && (
              <>
                {" "}
                <span className="edge-label-detail">{caption.detail}</span>
              </>
            )
          )}
          {fault && " "}
          {fault && (
            <span className="edge-fault" title={`Injected on purpose: ${fault.summary}. ${faultLeft(fault, at)}; it reverts by itself.`}>
              <Icon name="fault" size={9} />
              {faultBadge(fault)}
            </span>
          )}
        </button>
      </EdgeLabelRenderer>
    </>
  );
}

export const ConnectionEdge = memo(ConnectionEdgeView);

export type GhostEdgeData = { protocol: string; rate: number };
export type GhostFlowEdge = Edge<GhostEdgeData, "ghost">;

/** Traffic the system sends over a connection that is not on the diagram. */
function GhostEdgeView({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, source, target }: EdgeProps<GhostFlowEdge>) {
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, curvature: 0.45 });
  return (
    <>
      <BaseEdge path={path} className="connection-ghost" />
      <EdgeLabelRenderer>
        <span
          className="edge-label edge-label-ghost nodrag nopan"
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          title={`${source} calls ${target} over ${data?.protocol ?? "a protocol"} at ${data ? data.rate.toFixed(1) : 0}/s, but this connection is not on the diagram. Draw it, or remove the call from the code.`}
        >
          Not on diagram
          <span className="visually-hidden">
            : {source} calls {target} over {data?.protocol}
          </span>
        </span>
      </EdgeLabelRenderer>
    </>
  );
}

export const GhostEdge = memo(GhostEdgeView);
