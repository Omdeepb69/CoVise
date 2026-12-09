import { Document, isMap, isScalar, isSeq, parseDocument, type YAMLMap } from "yaml";
import { emptySystem, NODE_ID, systemSchema, type Position, type SystemModel } from "./model.js";

export type ParseResult =
  | { ok: true; model: SystemModel }
  | { ok: false; error: string; line?: number };

export function parseSystem(text: string): ParseResult {
  if (text.trim() === "") return { ok: true, model: emptySystem() };
  const doc = parseDocument(text, { prettyErrors: true });
  const first = doc.errors[0];
  if (first) return { ok: false, error: first.message, line: first.linePos?.[0]?.line };
  const parsed = systemSchema.safeParse(doc.toJS() ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return { ok: false, error: `${issue.path.join(".") || "document"}: ${issue.message}` };
  }
  return { ok: true, model: parsed.data };
}

export type Op =
  | { op: "addNode"; id: string; type: string; position: Position; config?: Record<string, unknown> }
  | { op: "removeNode"; id: string }
  | { op: "renameNode"; from: string; to: string }
  | { op: "setNodeConfig"; id: string; key: string; value: unknown }
  | { op: "setNodeNotes"; id: string; notes: string }
  | { op: "moveNodes"; positions: Record<string, Position> }
  | { op: "addEdge"; from: string; to: string; protocol?: string; config?: Record<string, unknown> }
  | { op: "removeEdge"; index: number }
  | { op: "setEdgeConfig"; index: number; key: string; value: unknown }
  | { op: "setSystemName"; name: string };

export class OpError extends Error {}

function ensureBlockMap(doc: Document, key: string): YAMLMap {
  const existing = doc.get(key, true);
  if (isMap(existing)) {
    if (existing.items.length === 0) existing.flow = false;
    return existing;
  }
  const created = doc.createNode({}) as YAMLMap;
  created.flow = false;
  doc.set(key, created);
  return created;
}

function edgeCount(doc: Document): number {
  const edges = doc.get("edges", true);
  return isSeq(edges) ? edges.items.length : 0;
}

function round(p: Position): Position {
  return { x: Math.round(p.x), y: Math.round(p.y) };
}

function setFlowPosition(doc: Document, id: string, position: Position): void {
  const layout = ensureBlockMap(doc, "layout");
  const node = doc.createNode(round(position)) as YAMLMap;
  node.flow = true;
  layout.set(id, node);
}

function setOrDelete(doc: Document, path: (string | number)[], value: unknown): void {
  if (value === undefined || value === null) {
    doc.deleteIn(path);
    const parentPath = path.slice(0, -1);
    const parent = doc.getIn(parentPath, true);
    if (isMap(parent) && parent.items.length === 0) doc.deleteIn(parentPath);
    return;
  }
  doc.setIn(path, value);
  const parent = doc.getIn(path.slice(0, -1), true);
  if (isMap(parent)) parent.flow = false;
}

export function applyOps(text: string, ops: Op[]): string {
  const doc = text.trim() === "" ? new Document(emptySystem()) : parseDocument(text);
  if (doc.errors.length) throw new OpError("The file has YAML errors. Fix them in the text editor first.");
  if (!doc.has("version")) doc.set("version", 1);

  for (const op of ops) {
    switch (op.op) {
      case "addNode": {
        if (!NODE_ID.test(op.id)) throw new OpError(`"${op.id}" is not a valid name.`);
        const nodes = ensureBlockMap(doc, "nodes");
        if (nodes.has(op.id)) throw new OpError(`A block named "${op.id}" already exists.`);
        const value: Record<string, unknown> = { type: op.type };
        if (op.config && Object.keys(op.config).length) value.config = op.config;
        nodes.set(op.id, doc.createNode(value));
        setFlowPosition(doc, op.id, op.position);
        break;
      }
      case "removeNode": {
        doc.deleteIn(["nodes", op.id]);
        doc.deleteIn(["layout", op.id]);
        const edges = doc.get("edges", true);
        if (isSeq(edges)) {
          edges.items = edges.items.filter((item) => {
            if (!isMap(item)) return true;
            return item.get("from") !== op.id && item.get("to") !== op.id;
          });
        }
        break;
      }
      case "renameNode": {
        if (op.from === op.to) break;
        if (!NODE_ID.test(op.to)) throw new OpError(`"${op.to}" is not a valid name.`);
        const nodes = doc.get("nodes", true);
        if (!isMap(nodes)) throw new OpError(`No block named "${op.from}".`);
        if (nodes.has(op.to)) throw new OpError(`A block named "${op.to}" already exists.`);
        const pair = nodes.items.find((p) => (isScalar(p.key) ? p.key.value : p.key) === op.from);
        if (!pair) throw new OpError(`No block named "${op.from}".`);
        pair.key = doc.createNode(op.to);
        const layout = doc.get("layout", true);
        if (isMap(layout)) {
          const lp = layout.items.find((p) => (isScalar(p.key) ? p.key.value : p.key) === op.from);
          if (lp) lp.key = doc.createNode(op.to);
        }
        const edges = doc.get("edges", true);
        if (isSeq(edges)) {
          for (const item of edges.items) {
            if (!isMap(item)) continue;
            if (item.get("from") === op.from) item.set("from", op.to);
            if (item.get("to") === op.from) item.set("to", op.to);
          }
        }
        break;
      }
      case "setNodeConfig": {
        if (!doc.hasIn(["nodes", op.id])) throw new OpError(`No block named "${op.id}".`);
        setOrDelete(doc, ["nodes", op.id, "config", op.key], op.value);
        break;
      }
      case "setNodeNotes": {
        if (!doc.hasIn(["nodes", op.id])) throw new OpError(`No block named "${op.id}".`);
        setOrDelete(doc, ["nodes", op.id, "notes"], op.notes.trim() === "" ? undefined : op.notes);
        break;
      }
      case "moveNodes": {
        for (const [id, position] of Object.entries(op.positions)) setFlowPosition(doc, id, position);
        break;
      }
      case "addEdge": {
        let edges = doc.get("edges", true);
        if (!isSeq(edges)) {
          edges = doc.createNode([]);
          doc.set("edges", edges);
        }
        if (!isSeq(edges)) break;
        edges.flow = false;
        const value: Record<string, unknown> = { from: op.from, to: op.to };
        if (op.protocol) value.protocol = op.protocol;
        if (op.config && Object.keys(op.config).length) value.config = op.config;
        edges.items.push(doc.createNode(value));
        break;
      }
      case "removeEdge": {
        if (op.index < 0 || op.index >= edgeCount(doc)) throw new OpError("That connection no longer exists.");
        doc.deleteIn(["edges", op.index]);
        break;
      }
      case "setEdgeConfig": {
        if (op.index < 0 || op.index >= edgeCount(doc)) throw new OpError("That connection no longer exists.");
        setOrDelete(doc, ["edges", op.index, "config", op.key], op.value);
        break;
      }
      case "setSystemName": {
        doc.set("name", op.name);
        break;
      }
    }
  }
  return doc.toString({ lineWidth: 0 });
}

export function uniqueId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const clean = base.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^[^a-z]+/, "") || "node";
  if (!used.has(clean)) return clean;
  for (let i = 2; ; i++) {
    const candidate = `${clean}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
}

export interface TextRange {
  start: number;
  end: number;
}

export function locate(text: string, target: { kind: "node"; id: string } | { kind: "edge"; index: number } | { kind: "system" }): TextRange | undefined {
  const doc = parseDocument(text);
  if (target.kind === "system") {
    const pair = isMap(doc.contents) ? doc.contents.items.find((p) => isScalar(p.key) && p.key.value === "name") : undefined;
    const range = pair && isScalar(pair.key) ? pair.key.range : undefined;
    return range ? { start: range[0], end: range[1] } : { start: 0, end: 0 };
  }
  if (target.kind === "node") {
    const nodes = doc.get("nodes", true);
    if (!isMap(nodes)) return undefined;
    const pair = nodes.items.find((p) => isScalar(p.key) && p.key.value === target.id);
    const range = pair && isScalar(pair.key) ? pair.key.range : undefined;
    return range ? { start: range[0], end: range[1] } : undefined;
  }
  const edges = doc.get("edges", true);
  if (!isSeq(edges)) return undefined;
  const item = edges.items[target.index];
  const range = item && (isMap(item) || isScalar(item)) ? item.range : undefined;
  return range ? { start: range[0], end: range[1] } : undefined;
}
