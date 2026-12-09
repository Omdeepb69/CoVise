import { memo } from "react";
import { Handle, Position, useConnection, type Node, type NodeProps } from "@xyflow/react";
import { registry } from "@covise/blocks";
import { PROTOCOL_INFO, resolveConnection, type BlockManifest, type Severity } from "@covise/core";
import { Icon, ProtocolGlyph, SeverityIcon, type IconName } from "../components/Icon";
import { replayNodeState, useLive } from "../live/liveStore";
import { faultBadge, faultLeft, HEALTH_LABEL, isLive, nodeMetrics } from "../live/summary";

export type BlockNodeData = {
  manifest: BlockManifest;
  config: Record<string, unknown>;
  severity?: Severity;
  issueCount: number;
};

export type BlockFlowNode = Node<BlockNodeData, "block">;

const SEVERITY_LABEL: Record<Severity, string> = { error: "errors", warning: "warnings", info: "notes" };

function BlockNodeView({ id, data, selected }: NodeProps<BlockFlowNode>) {
  const { manifest, config, severity, issueCount } = data;
  const connectingFrom = useConnection((c) => (c.inProgress ? c.fromNode.id : null));
  const sourceManifest = useConnection((c) => {
    if (!c.inProgress) return undefined;
    const data = c.fromNode.data as Partial<BlockNodeData> | undefined;
    return data?.manifest;
  });
  const connecting = connectingFrom !== null && connectingFrom !== id;
  const accepts = connecting && sourceManifest ? resolveConnection(sourceManifest, manifest) : undefined;
  const replicas = typeof config.replicas === "number" ? config.replicas : undefined;
  const live = useLive((s) => (isLive(s.snapshot) ? s.snapshot.nodes[id] : undefined));
  const replay = useLive((s) => replayNodeState(s.replay, id));
  const fault = useLive((s) => (isLive(s.snapshot) ? s.snapshot.faults?.find((f) => f.node === id) : undefined));
  const at = useLive((s) => s.snapshot?.at ?? 0);
  const metrics = live ? nodeMetrics(manifest.type, live) : [];
  const isBroker = manifest.serves.some((p) => p === "amqp" || p === "kafka");
  const consumes = manifest.calls.some((p) => p === "amqp" || p === "kafka");
  const canStart = manifest.calls.length > 0 || isBroker;
  const canEnd = manifest.serves.length > 0 || consumes;

  return (
    <div
      className="block-node"
      data-category={manifest.category}
      data-selected={selected || undefined}
      data-connecting={connecting ? (accepts ? "valid" : "invalid") : undefined}
      data-health={live?.health}
      data-replay={replay}
      data-fault={fault?.kind}
    >
      <Handle
        type="target"
        position={Position.Left}
        className={accepts ? "handle handle-target handle-catch" : "handle handle-target"}
        data-usable={canEnd || undefined}
        isConnectableStart={false}
        isConnectableEnd={canEnd}
      />
      <div className="block-node-head">
        <span className="block-node-icon">
          <Icon name={manifest.icon as IconName} size={16} />
        </span>
        <span className="block-node-titles">
          <span className="block-node-id">{id}</span>
          <span className="block-node-type">{manifest.label}</span>
        </span>
        {live && (
          <span className="health" data-health={live.health} title={
              live.replicas.desired === 0
                ? `${HEALTH_LABEL[live.health]}: judged by how calls to it are going`
                : `${HEALTH_LABEL[live.health]}: ${live.replicas.healthy} of ${live.replicas.desired} healthy${live.restarts ? `, ${live.restarts} restart${live.restarts === 1 ? "" : "s"}` : ""}`
            }>
            <span className="health-dot" aria-hidden="true" />
            <span className="visually-hidden">{HEALTH_LABEL[live.health]}</span>
          </span>
        )}
        {severity && !live && (
          <span className="block-node-issue" title={`${issueCount} ${SEVERITY_LABEL[severity]}`}>
            <SeverityIcon severity={severity} size={14} />
            <span className="visually-hidden">
              {issueCount} {SEVERITY_LABEL[severity]}
            </span>
          </span>
        )}
      </div>
      {live ? (
        <div className="block-node-meta block-node-live">
          {metrics.length ? (
            metrics.map((m) => (
              <span key={m.label} className="metric" data-level={m.level}>
                <span className="metric-value">{m.value}</span>
                <span className="metric-label">{m.label}</span>
              </span>
            ))
          ) : (
            <span className="metric metric-quiet">{HEALTH_LABEL[live.health]}</span>
          )}
          {(live.replicas.desired > 1 || live.replicas.healthy < live.replicas.desired) && (
            <span className="chip chip-replicas" data-level={live.replicas.healthy < live.replicas.desired ? "warn" : undefined} title="Healthy replicas">
              {live.replicas.healthy}/{live.replicas.desired}
            </span>
          )}
          {fault && (
            <span className="chip chip-fault" data-level="fault" title={`Injected on purpose: ${fault.summary}. ${faultLeft(fault, at)}; it reverts by itself.`}>
              <Icon name="fault" size={10} />
              {faultBadge(fault)}
            </span>
          )}
          {live.restarts > 0 && (
            <span className="chip" data-level="warn" title={`${live.restarts} restart${live.restarts === 1 ? "" : "s"} this session`}>
              <Icon name="restart" size={10} />
              {live.restarts}
            </span>
          )}
        </div>
      ) : (
      <div className="block-node-meta">
        {manifest.serves.map((p) => (
          <span key={p} className="chip chip-protocol" title={`Serves ${PROTOCOL_INFO[p].label}`}>
            <ProtocolGlyph protocol={p} />
            {PROTOCOL_INFO[p].label}
          </span>
        ))}
        {replicas !== undefined && (
          <span className="chip" title={`${replicas} replica${replicas === 1 ? "" : "s"}`}>
            ×{replicas}
          </span>
        )}
        {accepts && (
          <span className="chip chip-accept">
            {accepts.mode === "consume" ? "consume" : accepts.mode === "publish" ? "publish" : "call"} · {PROTOCOL_INFO[accepts.protocol].label}
          </span>
        )}
      </div>
      )}
      <Handle
        type="source"
        position={Position.Right}
        className="handle handle-source"
        data-usable={canStart || undefined}
        isConnectableStart={canStart}
        isConnectableEnd={false}
      />
    </div>
  );
}

export const BlockNode = memo(BlockNodeView);

export function blockManifest(type: string): BlockManifest | undefined {
  return registry.get(type);
}
