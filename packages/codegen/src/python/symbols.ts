import type { NormalizedSystem, Protocol } from "@covise/core";
import { pascal } from "../naming.js";
import { pythonContext } from "./index.js";
import { bucketAttr, type PythonKind } from "./shared.js";

/** Python block types and the kind of code Covise generates for them. */
export const PYTHON_KINDS: Record<string, PythonKind> = {
  "fastapi-service": "service",
  "websocket-service": "service",
  worker: "worker",
  saga: "saga",
  "read-model": "projection",
};

/** A name the generated code gives the user's code, and the connection behind it. */
export interface PySymbol {
  /** Fully qualified, as Python resolves it: gen.deps.LlmClient, gen.resources.resources.llm. */
  name: string;
  target: string;
  protocol: Protocol;
  /** Diagram connections this name stands for. */
  edges: number[];
  /** The queue or topic, for publishers and handlers. */
  channel?: string;
  kind: "dependency" | "resource" | "publisher" | "handler";
}

export interface PyService {
  id: string;
  kind: PythonKind;
  dir: string;
  symbols: PySymbol[];
}

/**
 * Every generated name per Python block, built with the same helpers the generators use, so
 * code analysis can map the user's code back onto the diagram.
 */
export function pythonSymbols(system: NormalizedSystem): PyService[] {
  const out: PyService[] = [];
  for (const node of system.nodes) {
    const kind = PYTHON_KINDS[node.type];
    if (!kind) continue;
    const ctx = pythonContext(system, node, kind);
    const symbols: PySymbol[] = [];
    // gen/deps.py exists for the blocks that serve routes from app/ code.
    const deps = kind === "service" || kind === "projection";
    const add = (name: string, s: Omit<PySymbol, "name">) => symbols.push({ name, ...s });
    for (const dep of ctx.deps) {
      const base = { target: dep.target.id, protocol: dep.protocol, edges: dep.edges.map((e) => e.index) };
      const resource = (attr: string) => add(`gen.resources.resources.${attr}`, { ...base, kind: "resource" });
      switch (dep.protocol) {
        case "sql":
          if (deps) add(`gen.deps.${dep.pascal}Session`, { ...base, kind: "dependency" });
          resource(`${dep.ident}_sessions`);
          resource(`${dep.ident}_engine`);
          break;
        case "search":
          if (deps) add(`gen.deps.${dep.pascal}Elastic`, { ...base, kind: "dependency" });
          resource(dep.ident);
          break;
        case "cql":
          if (deps) add(`gen.deps.${dep.pascal}Cql`, { ...base, kind: "dependency" });
          resource(dep.ident);
          break;
        case "vector":
          if (deps) add(`gen.deps.${dep.pascal}Qdrant`, { ...base, kind: "dependency" });
          resource(dep.ident);
          break;
        case "mongo":
          if (deps) add(`gen.deps.${dep.pascal}Db`, { ...base, kind: "dependency" });
          resource(dep.ident);
          resource(`${dep.ident}_client`);
          break;
        case "redis":
          // A WebSocket service reaches Redis through hub.publish: pub/sub on this connection.
          if (node.type === "websocket-service" && dep === ctx.deps.find((d) => d.protocol === "redis")) {
            add("gen.realtime.hub.publish", { ...base, kind: "resource" });
          }
          if (deps) add(`gen.deps.${dep.pascal}Redis`, { ...base, kind: "dependency" });
          resource(dep.ident);
          resource(`${dep.ident}_key_prefix`);
          break;
        case "http":
          if (deps) add(`gen.deps.${dep.pascal}Client`, { ...base, kind: "dependency" });
          resource(dep.ident);
          break;
        case "s3":
          resource(dep.ident);
          for (const edge of dep.edges) {
            if (edge.protocol !== "s3") continue;
            const one = { ...base, edges: [edge.index] };
            if (deps) add(`gen.deps.${pascal(edge.config.bucket)}Bucket`, { ...one, kind: "dependency" });
            add(`gen.resources.resources.${bucketAttr(dep, edge.config.bucket)}`, { ...one, kind: "resource" });
          }
          break;
        case "amqp":
          resource(dep.ident);
          resource(`${dep.ident}_channel`);
          break;
        case "nats":
          resource(dep.ident);
          resource(`${dep.ident}_js`);
          break;
        case "kafka":
          resource(`${dep.ident}_producer`);
          break;
      }
    }
    for (const c of ctx.publishes) {
      add(`gen.messaging.${c.fn}`, { target: c.broker, protocol: c.kind, edges: c.edges.map((e) => e.index), channel: c.name, kind: "publisher" });
    }
    if (kind === "worker") {
      for (const c of ctx.consumes) {
        add(`app.handlers.${c.fn}`, { target: c.broker, protocol: c.kind, edges: c.edges.map((e) => e.index), channel: c.name, kind: "handler" });
      }
    }
    // Names can repeat (two edges to one broker): keep one entry per name and merge their edges.
    const merged = new Map<string, PySymbol>();
    for (const s of symbols) {
      const seen = merged.get(s.name);
      if (seen) seen.edges = [...new Set([...seen.edges, ...s.edges])];
      else merged.set(s.name, s);
    }
    out.push({ id: node.id, kind, dir: ctx.dir, symbols: [...merged.values()] });
  }
  return out;
}
