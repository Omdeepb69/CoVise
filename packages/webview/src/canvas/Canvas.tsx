import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  Background,
  BackgroundVariant,
  ConnectionLineType,
  MarkerType,
  MiniMap,
  ReactFlow,
  useReactFlow,
  type Connection,
  type EdgeChangeset,
  type NodeChangeset,
  type OnBeforeDelete,
} from "@xyflow/react";
import { registry } from "@covise/blocks";
import { isMessaging, resolveConnection, suggestChannel, uniqueId, type Op } from "@covise/core";
import { useStore, worstSeverity } from "../store";
import { BlockNode, type BlockFlowNode } from "./BlockNode";
import { ConnectionEdge, GhostEdge, type ConnectionFlowEdge, type GhostFlowEdge } from "./ConnectionEdge";
import { useLive } from "../live/liveStore";
import { getBridge } from "../bridge";
import { isLive } from "../live/summary";
import { autoLayout, freeSpot, NODE_HEIGHT, NODE_WIDTH, visualEnds } from "./layout";
import { EmptyCanvas } from "./EmptyCanvas";

export const BLOCK_DRAG_TYPE = "application/x-covise-block";

const nodeTypes = { block: BlockNode };
const edgeTypes = { connection: ConnectionEdge, ghost: GhostEdge };
type AnyEdge = ConnectionFlowEdge | GhostFlowEdge;
const CATEGORY_HUE: Record<string, string> = {
  edge: "var(--hue-edge)",
  frontend: "var(--hue-frontend)",
  compute: "var(--hue-compute)",
  database: "var(--hue-database)",
  cache: "var(--hue-cache)",
  messaging: "var(--hue-messaging)",
  storage: "var(--hue-storage)",
  external: "var(--hue-external)",
};

export function edgeConfigFor(
  protocol: string,
  mode: "publish" | "consume" | undefined,
  channel: string | undefined,
): Record<string, unknown> | undefined {
  if (protocol === "amqp") return { mode, queue: channel };
  if (protocol === "kafka") return { mode, topic: channel };
  if (protocol === "nats") return { mode, subject: channel };
  return undefined;
}

export function Canvas() {
  const model = useStore((s) => s.model);
  const system = useStore((s) => s.system);
  const diagnostics = useStore((s) => s.diagnostics);
  const selection = useStore((s) => s.selection);
  const select = useStore((s) => s.select);
  const dispatch = useStore((s) => s.dispatch);
  const focusRequest = useStore((s) => s.focusRequest);
  const flow = useReactFlow<BlockFlowNode, ConnectionFlowEdge | GhostFlowEdge>();
  const wrapper = useRef<HTMLDivElement>(null);
  const fittedFor = useRef<string | null>(null);

  const fallback = useMemo(() => {
    const missing = system.nodes.some((n) => !model.layout[n.id]);
    return missing ? autoLayout(system) : {};
  }, [system, model.layout]);

  const derivedNodes = useMemo<BlockFlowNode[]>(
    () =>
      system.nodes.map((node) => {
        const issues = diagnostics.filter((d) => d.target.kind === "node" && d.target.id === node.id);
        return {
          id: node.id,
          type: "block",
          position: model.layout[node.id] ?? fallback[node.id] ?? { x: 0, y: 0 },
          data: { manifest: node.manifest, config: node.config, severity: worstSeverity(issues), issueCount: issues.length },
          width: NODE_WIDTH,
          height: NODE_HEIGHT,
          ariaLabel: `${node.id}, ${node.manifest.label}`,
        };
      }),
    [system, diagnostics, model.layout, fallback],
  );

  const [nodes, setNodes] = useState<BlockFlowNode[]>(derivedNodes);
  useEffect(() => setNodes(derivedNodes), [derivedNodes]);

  const edges = useMemo<ConnectionFlowEdge[]>(
    () =>
      system.edges.map((edge) => {
        const issues = diagnostics.filter((d) => d.target.kind === "edge" && d.target.index === edge.index);
        const ends = visualEnds(edge);
        return {
          id: `e${edge.index}`,
          type: "connection",
          ...ends,
          data: { edge, severity: worstSeverity(issues) },
          selected: selection?.kind === "edge" && selection.index === edge.index,
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
          ariaLabel: `Connection from ${edge.from} to ${edge.to}`,
        };
      }),
    [system, diagnostics, selection],
  );

  const ghostKey = useLive((s) =>
    isLive(s.snapshot)
      ? s.snapshot.undeclared
          .filter((u) => model.nodes[u.from] && model.nodes[u.to])
          .map((u) => `${u.from}\t${u.to}\t${u.protocol}\t${u.stats.rate.toFixed(1)}`)
          .join("\n")
      : "",
  );
  const allEdges = useMemo<(ConnectionFlowEdge | GhostFlowEdge)[]>(() => {
    if (!ghostKey) return edges;
    const ghosts: GhostFlowEdge[] = ghostKey.split("\n").map((line) => {
      const [from, to, protocol, rate] = line.split("\t") as [string, string, string, string];
      return {
        id: `ghost:${from}>${to}:${protocol}`,
        type: "ghost",
        source: from,
        target: to,
        data: { protocol, rate: Number(rate) },
        selectable: false,
        deletable: false,
        focusable: false,
      };
    });
    return [...edges, ...ghosts];
  }, [edges, ghostKey]);

  const displayNodes = useMemo(
    () => nodes.map((n) => ({ ...n, selected: selection?.kind === "node" && selection.id === n.id })),
    [nodes, selection],
  );

  useEffect(() => {
    const key = `${system.name}:${system.nodes.length > 0}`;
    if (system.nodes.length && fittedFor.current !== key) {
      fittedFor.current = key;
      requestAnimationFrame(() => flow.fitView({ padding: 0.08, maxZoom: 1 }));
    }
  }, [system, flow]);

  // The activity panel takes the lower part of the stage. When it opens, refit only if a
  // block would end up hidden behind it, so the user's own zoom and pan are kept otherwise.
  const panelOpen = useLive((s) => s.panelOpen && s.snapshot !== null);
  useEffect(() => {
    if (!panelOpen || !system.nodes.length) return;
    const t = window.setTimeout(() => {
      const rect = wrapper.current?.getBoundingClientRect();
      if (!rect) return;
      const hidden = flow.getNodes().some((n) => {
        const bottom = flow.flowToScreenPosition({ x: n.position.x, y: n.position.y + (n.measured?.height ?? 0) });
        const top = flow.flowToScreenPosition(n.position);
        return bottom.y > rect.bottom || top.y < rect.top;
      });
      if (hidden) void flow.fitView({ padding: 0.08, maxZoom: 1, duration: 240 });
    }, 30);
    return () => window.clearTimeout(t);
  }, [panelOpen]);

  useEffect(() => {
    if (!focusRequest || !selection) return;
    if (selection.kind === "node") {
      void flow.fitView({ nodes: [{ id: selection.id }], padding: 1.2, maxZoom: 1.1, duration: 280 });
      return;
    }
    const edge = system.edges.find((e) => e.index === selection.index);
    if (edge) void flow.fitView({ nodes: [{ id: edge.from }, { id: edge.to }], padding: 0.5, maxZoom: 1.1, duration: 280 });
  }, [focusRequest]);

  const onNodesChange = useCallback(
    (changes: NodeChangeset<BlockFlowNode>) => {
      const picked = changes.getByType("select").find((c) => c.selected);
      if (picked) select({ kind: "node", id: picked.id });
      setNodes((current) => changes.applyTo(current));
    },
    [select],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChangeset<AnyEdge>) => {
      const picked = changes.getByType("select").find((c) => c.selected);
      const index = picked ? Number(picked.id.slice(1)) : NaN;
      if (Number.isInteger(index)) select({ kind: "edge", index });
    },
    [select],
  );

  const onNodeDragStop = useCallback(
    (_: unknown, __: BlockFlowNode, dragged: BlockFlowNode[]) => {
      const positions = Object.fromEntries(dragged.map((n) => [n.id, n.position]));
      dispatch([{ op: "moveNodes", positions }], "Move");
    },
    [dispatch],
  );

  const resolve = useCallback(
    (connection: Connection | AnyEdge) => {
      const source = system.nodes.find((n) => n.id === connection.source);
      const target = system.nodes.find((n) => n.id === connection.target);
      if (!source || !target || source.id === target.id) return undefined;
      const resolved = resolveConnection(source.manifest, target.manifest);
      if (!resolved) return undefined;
      const from = resolved.from === "source" ? source.id : target.id;
      const to = resolved.from === "source" ? target.id : source.id;
      return { ...resolved, fromId: from, toId: to };
    },
    [system],
  );

  const isValidConnection = useCallback((connection: Connection | AnyEdge) => resolve(connection) !== undefined, [resolve]);

  const onConnect = useCallback(
    (connection: Connection) => {
      const r = resolve(connection);
      if (!r) return;
      const channel =
        isMessaging(r.protocol) ? suggestChannel(system, r.toId, r.protocol, r.mode ?? "publish") : undefined;
      if (r.protocol === "http" || r.protocol === "sql" || r.protocol === "redis" || r.protocol === "s3") {
        const duplicate = system.edges.some((e) => e.from === r.fromId && e.to === r.toId && e.protocol === r.protocol);
        if (duplicate) {
          useStore.getState().pushToast("info", `${r.fromId} is already connected to ${r.toId}.`);
          return;
        }
      }
      dispatch([{ op: "addEdge", from: r.fromId, to: r.toId, config: edgeConfigFor(r.protocol, r.mode, channel) }], "Connect");
      select({ kind: "edge", index: model.edges.length });
    },
    [resolve, dispatch, select, system, model.edges.length],
  );

  const onBeforeDelete = useCallback<OnBeforeDelete<BlockFlowNode, AnyEdge>>(
    async ({ nodes: removedNodes, edges: removedEdges }) => {
      const ops: Op[] = [];
      const removedIds = new Set(removedNodes.map((n) => n.id));
      const edgeIndexes = removedEdges
        .map((e) => (e.type === "connection" ? (e as ConnectionFlowEdge).data?.edge : undefined))
        .filter((e): e is NonNullable<typeof e> => !!e && !removedIds.has(e.from) && !removedIds.has(e.to))
        .map((e) => e.index)
        .sort((a, b) => b - a);
      for (const index of edgeIndexes) ops.push({ op: "removeEdge", index });
      for (const id of removedIds) ops.push({ op: "removeNode", id });
      if (ops.length) {
        dispatch(ops, "Delete");
        select(null);
      }
      return false;
    },
    [dispatch, select],
  );

  const addBlock = useCallback(
    (type: string, at: { x: number; y: number }) => {
      const manifest = registry.get(type);
      if (!manifest) return;
      const id = uniqueId(manifest.defaultId, Object.keys(model.nodes));
      const taken = nodes.map((n) => n.position);
      const position = freeSpot(taken, { x: at.x - NODE_WIDTH / 2, y: at.y - NODE_HEIGHT / 2 });
      dispatch([{ op: "addNode", id, type, position }], `Add ${manifest.label}`);
      select({ kind: "node", id });
    },
    [model.nodes, nodes, dispatch, select],
  );

  useEffect(() => {
    const onAdd = (event: Event) => {
      const type = (event as CustomEvent<string>).detail;
      const rect = wrapper.current?.getBoundingClientRect();
      if (!rect) return;
      addBlock(type, flow.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }));
    };
    window.addEventListener("covise:add-block", onAdd);
    return () => window.removeEventListener("covise:add-block", onAdd);
  }, [addBlock, flow]);

  const onDragOver = useCallback((event: DragEvent) => {
    if (!event.dataTransfer.types.includes(BLOCK_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const onDrop = useCallback(
    (event: DragEvent) => {
      const type = event.dataTransfer.getData(BLOCK_DRAG_TYPE);
      if (!type) return;
      event.preventDefault();
      addBlock(type, flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
    },
    [addBlock, flow],
  );

  return (
    <div className="canvas" ref={wrapper} onDragOver={onDragOver} onDrop={onDrop}>
      <ReactFlow<BlockFlowNode, ConnectionFlowEdge | GhostFlowEdge>
        nodes={displayNodes}
        edges={allEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeDragStop={onNodeDragStop}
        onNodeClick={(_, node) => select({ kind: "node", id: node.id })}
        onEdgeClick={(_, edge) => edge.type === "connection" && edge.data && select({ kind: "edge", index: (edge as ConnectionFlowEdge).data!.edge.index })}
        onNodeDoubleClick={(_, node) => getBridge().post({ type: "openCode", target: { kind: "node", id: node.id } })}
        onEdgeDoubleClick={(_, edge) =>
          edge.type === "connection" && edge.data && getBridge().post({ type: "openCode", target: { kind: "edge", index: (edge as ConnectionFlowEdge).data!.edge.index } })
        }
        onPaneClick={() => select(null)}
        zoomOnDoubleClick={false}
        onConnect={onConnect}
        isValidConnection={isValidConnection}
        onBeforeDelete={onBeforeDelete}
        connectionLineType={ConnectionLineType.Bezier}
        connectionRadius={28}
        deleteKeyCode={["Delete", "Backspace"]}
        multiSelectionKeyCode={null}
        selectionKeyCode={null}
        minZoom={0.2}
        maxZoom={1.75}
        snapToGrid
        snapGrid={[8, 8]}
        proOptions={{ hideAttribution: true }}
        ariaLabelConfig={{ "node.a11yDescription.default": "Press Enter to select, arrow keys to move, Delete to remove." }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--canvas-dot)" />
        {system.nodes.length > 3 && (
          <MiniMap
            pannable
            zoomable
            ariaLabel="Overview map"
            nodeColor={(n) => CATEGORY_HUE[(n.data as { manifest?: { category?: string } }).manifest?.category ?? ""] ?? "var(--text-muted)"}
            nodeBorderRadius={6}
            style={{ width: 168, height: 108 }}
            maskColor="color-mix(in oklch, var(--bg) 70%, transparent)"
          />
        )}
      </ReactFlow>
      {system.nodes.length === 0 && <EmptyCanvas />}
    </div>
  );
}
