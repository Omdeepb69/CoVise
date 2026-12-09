import { locate, type NormalizedSystem } from "@covise/core";
import { pythonSymbols, type PySymbol } from "./python/symbols.js";

/** A block or a connection on the diagram. */
export type CodeSelection = { kind: "node"; id: string } | { kind: "edge"; index: number };

export interface CodeLocation {
  /** Relative to the project root, with forward slashes. */
  path: string;
  /** 0-based line to reveal. */
  line: number;
  /** Shown to the person when the place opened is not their own code using the selection. */
  note?: string;
}

/** Reads a project file (relative path), or undefined when it does not exist. */
export type ReadProjectFile = (path: string) => string | undefined;
/** Lists the file names in a project folder (relative path), or [] when it does not exist. */
export type ListProjectDir = (path: string) => string[];

/** The file a code block opens to, in order of preference. */
const MAIN_FILES = ["app/routes.py", "app/handlers.py", "app/sagas.py", "app/projection.py", "app/page.tsx", "gen/main.py"];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The first line that uses one of the names, skipping imports, comments and docstrings, so the
 * place found is where the code does something with it.
 */
export function firstUse(text: string, names: string[]): number | undefined {
  if (!names.length) return undefined;
  const pattern = new RegExp(`(?<![\\w.])(?:${names.map(escape).join("|")})(?![\\w])`);
  let inDoc = false;
  let inImport = false;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (inImport) {
      // from x import (\n  A,\n  B,\n): the names inside are imports too.
      if (line.includes(")")) inImport = false;
      continue;
    }
    const quotes = (line.match(/"""|'''/g) ?? []).length;
    if (quotes || inDoc) {
      if (quotes % 2 === 1) inDoc = !inDoc;
      continue;
    }
    const code = line.trimStart();
    if (/^(from\s|import\s)/.test(code)) {
      inImport = line.includes("(") && !line.includes(")");
      continue;
    }
    if (/^(#|\/\/)/.test(code)) continue;
    if (pattern.test(line)) return i;
  }
  return undefined;
}

/** The first line matching a pattern, or undefined. */
function lineOf(text: string, pattern: RegExp): number | undefined {
  const i = text.split("\n").findIndex((l) => pattern.test(l));
  return i < 0 ? undefined : i;
}

/** The short name the user's code writes for a generated name. */
function written(symbol: PySymbol): string {
  const parts = symbol.name.split(".");
  // gen.resources.resources.db_sessions is used as resources.db_sessions.
  return symbol.kind === "resource" ? parts.slice(-2).join(".") : parts.at(-1)!;
}

function nodeLocation(system: NormalizedSystem, id: string, read: ReadProjectFile): CodeLocation | undefined {
  const node = system.nodes.find((n) => n.id === id);
  if (!node) return undefined;
  for (const file of MAIN_FILES) {
    const path = `services/${id}/${file}`;
    if (read(path) !== undefined) return { path, line: 0 };
  }
  if (node.type === "nginx") {
    const path = `infra/${id}/nginx.conf`;
    const text = read(path);
    if (text !== undefined) return { path, line: lineOf(text, /^\s*server\s*\{/) ?? 0 };
  }
  const compose = read("docker-compose.yml");
  if (compose === undefined) return undefined;
  const line = lineOf(compose, new RegExp(`^  ${escape(id)}:\\s*$`));
  if (line !== undefined) return { path: "docker-compose.yml", line };
  // No container (a real third-party API): its settings live in the design itself.
  const design = read("system.yaml");
  const range = design === undefined ? undefined : locate(design, { kind: "node", id });
  if (design === undefined || !range) return undefined;
  return { path: "system.yaml", line: design.slice(0, range.start).split("\n").length - 1, note: `${id} runs outside this system: it has no container or code here, only these settings.` };
}

function edgeLocation(system: NormalizedSystem, index: number, read: ReadProjectFile, list: ListProjectDir): CodeLocation | undefined {
  const edge = system.edges.find((e) => e.index === index);
  if (!edge) return undefined;
  const from = system.nodes.find((n) => n.id === edge.from);
  if (!from) return undefined;

  if (from.type === "nginx") {
    const path = `infra/${from.id}/nginx.conf`;
    const text = read(path);
    if (text !== undefined) {
      // A WebSocket route: its location block, where the upgrade and idle timeout are.
      const prefix = edge.protocol === "ws" ? edge.config.path.replace(/\/+$/, "") : undefined;
      const location = prefix === undefined ? undefined : lineOf(text, new RegExp(`^\\s*location\\s+${escape(prefix || "")}/\\s*\\{`));
      return { path, line: location ?? lineOf(text, new RegExp(`^\\s*upstream\\s+up_${escape(edge.to)}\\s*\\{`)) ?? 0 };
    }
  }

  const service = pythonSymbols(system).find((s) => s.id === from.id);
  const consume = (edge.config as { mode?: string }).mode === "consume";
  // A consume connection is about the handler, not the client the block also gets for that broker.
  const symbols = service?.symbols.filter((s) => s.edges.includes(index) && (!consume || s.kind === "handler")) ?? [];
  if (service && symbols.length) {
    // The user's own code first: the main file, then the rest of app/.
    const app = `${service.dir}/app`;
    const own = list(app)
      .filter((f) => f.endsWith(".py") && f !== "__init__.py")
      .sort((a, b) => Number(MAIN_FILES.includes(`app/${b}`)) - Number(MAIN_FILES.includes(`app/${a}`)) || a.localeCompare(b));
    // A key prefix is a setting, not a use of the connection.
    const names = [...new Set(symbols.filter((s) => !s.name.endsWith("_key_prefix")).map(written))];
    for (const file of own) {
      const path = `${app}/${file}`;
      const line = firstUse(read(path) ?? "", names);
      if (line !== undefined) return { path, line };
    }
    // Not used yet: the generated name to use for it.
    const order = ["handler", "dependency", "publisher", "resource"] as const;
    const symbol = [...symbols].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))[0]!;
    const short = symbol.name.split(".").at(-1)!;
    const files = { handler: "app/handlers.py", dependency: "gen/deps.py", publisher: "gen/messaging.py", resource: "gen/resources.py" };
    const path = `${service.dir}/${symbol.name.startsWith("gen.realtime.") ? "gen/realtime.py" : files[symbol.kind]}`;
    const text = read(path);
    if (text !== undefined) {
      const line = lineOf(text, new RegExp(`^(\\s*(async\\s+)?def\\s+${escape(short)}\\b|${escape(short)}\\s*[:=]|\\s+${escape(short)}\\s*[:=])`)) ?? 0;
      return { path, line, note: `Your code does not use ${edge.from} → ${edge.to} yet. Use ${written(symbol)}, defined here.` };
    }
  }

  // A consumer that is not a worker handles messages in its own main file.
  if (consume) {
    for (const file of ["app/projection.py", "app/sagas.py", "app/handlers.py"]) {
      const path = `services/${from.id}/${file}`;
      if (read(path) !== undefined) return { path, line: 0 };
    }
  }

  // Next.js calls services through its generated server or browser client.
  for (const file of ["gen/server.ts", "gen/browser.ts"]) {
    const path = `services/${from.id}/${file}`;
    const text = read(path);
    const line = text === undefined ? undefined : firstUse(text, [edge.to]) ?? lineOf(text, new RegExp(escape(edge.to)));
    if (line !== undefined) return { path, line };
  }

  return nodeLocation(system, from.id, read);
}

/**
 * Where the code for a block or a connection is: a code block's main file, a gateway's or a
 * data store's generated configuration, or the line where a service uses a connection.
 * Pure: the project's files are read through the callbacks, so it runs anywhere.
 */
export function locateCode(system: NormalizedSystem, selection: CodeSelection, read: ReadProjectFile, list: ListProjectDir): CodeLocation | undefined {
  return selection.kind === "node" ? nodeLocation(system, selection.id, read) : edgeLocation(system, selection.index, read, list);
}
