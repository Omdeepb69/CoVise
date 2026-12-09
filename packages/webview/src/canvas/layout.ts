import { graphlib, layout } from "@dagrejs/dagre";
import { isConsumeEdge, type NormalizedSystem, type Position } from "@covise/core";

export const NODE_WIDTH = 216;
export const NODE_HEIGHT = 76;

export function visualEnds(edge: NormalizedSystem["edges"][number]): { source: string; target: string } {
  return isConsumeEdge(edge) ? { source: edge.to, target: edge.from } : { source: edge.from, target: edge.to };
}

export function autoLayout(system: NormalizedSystem): Record<string, Position> {
  const g = new graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 40, ranksep: 170, marginx: 0, marginy: 0 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const node of system.nodes) g.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  for (const edge of system.edges) {
    const { source, target } = visualEnds(edge);
    g.setEdge(source, target);
  }
  layout(g);
  const positions: Record<string, Position> = {};
  for (const node of system.nodes) {
    const placed = g.node(node.id) as { x: number; y: number } | undefined;
    if (placed) positions[node.id] = { x: Math.round(placed.x - NODE_WIDTH / 2), y: Math.round(placed.y - NODE_HEIGHT / 2) };
  }
  return positions;
}

export function freeSpot(taken: Position[], near: Position): Position {
  const overlaps = (p: Position) => taken.some((t) => Math.abs(t.x - p.x) < NODE_WIDTH + 16 && Math.abs(t.y - p.y) < NODE_HEIGHT + 16);
  let candidate = { x: Math.round(near.x), y: Math.round(near.y) };
  for (let i = 0; i < 40 && overlaps(candidate); i++) candidate = { x: candidate.x, y: candidate.y + NODE_HEIGHT + 24 };
  return candidate;
}
