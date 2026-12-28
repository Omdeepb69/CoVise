import { channelOf, isMessagingEdge, type NormalizedEdge, type NormalizedSystem, type Severity } from "@covise/core";
import type { PyService, PySymbol } from "@covise/codegen";
import type { CallFact, Facts, RouteFact, ServiceFacts } from "./facts.js";

export interface EdgeRef {
  index: number;
  from: string;
  to: string;
  protocol: string;
  /** Queue or topic. */
  channel?: string;
}

/** A finding about the code, against the design. Positions are relative to the project root. */
export interface CodeFinding {
  code: string;
  severity: Severity;
  message: string;
  explain?: string;
  node: string;
  edge?: EdgeRef;
  at?: { file: string; line: number; function?: string };
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const CODE_PROTOCOLS = new Set(["http", "sql", "redis", "s3", "mongo", "search", "cql", "vector"]);
const ALWAYS_SERVED = [
  { method: "GET", path: "/healthz" },
  { method: "GET", path: "/readyz" },
];

export function edgeRef(e: NormalizedEdge): EdgeRef {
  const channel = channelOf(e);
  return { index: e.index, from: e.from, to: e.to, protocol: e.protocol, ...(channel ? { channel } : {}) };
}

/** The symbol a qualified name refers to: itself or one of its attributes (resources.llm.get). */
export function lookup(symbols: PySymbol[], name: string): PySymbol | undefined {
  let best: PySymbol | undefined;
  for (const s of symbols) {
    if ((name === s.name || name.startsWith(`${s.name}.`)) && (!best || s.name.length > best.name.length)) best = s;
  }
  return best;
}

/** A name only the generator provides, so using one that is gone breaks the code. */
function generatedName(name: string): string | undefined {
  let m = /^gen\.deps\.([A-Z]\w*(?:Client|Session|Redis|Bucket|Db))(?:\.|$)/.exec(name);
  if (m) return m[1];
  m = /^gen\.messaging\.((?:publish|send)_\w+)(?:\.|$)/.exec(name);
  if (m) return m[1];
  m = /^gen\.resources\.resources\.([a-z]\w*)(?:\.|$)/.exec(name);
  if (m && !["start", "stop", "check"].includes(m[1]!)) return `resources.${m[1]}`;
  return undefined;
}

const segments = (p: string) => p.split("?")[0]!.split("/").filter(Boolean);

/** Whether a call (literal path, f-string fields as {}) reaches a route (path parameters as {name}). */
export function routeMatches(route: { method: string; path: string }, call: { method: string | null; path: string }): boolean {
  if (call.method && route.method !== call.method) return false;
  const want = segments(call.path);
  const have = segments(route.path);
  return have.length === want.length && have.every((seg, i) => /^\{.*\}$/.test(seg) || want[i]!.includes("{}") || seg === want[i]);
}

function serves(routes: { method: string; path: string }[], call: CallFact): boolean {
  return routes.some((r) => routeMatches(r, { method: call.method, path: call.path! }));
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url.replace(/\{\}/g, "x")).hostname || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Drift between the code in services/<block>/app and system.yaml. Conservative: a finding
 * only for what the facts show for certain. Code Covise does not analyze (the Next.js app,
 * the gateway) never produces findings.
 */
export function codeFindings(system: NormalizedSystem, services: PyService[], facts: Facts): CodeFinding[] {
  const out: CodeFinding[] = [];
  const ids = new Set(system.nodes.map((n) => n.id));
  const routesOf = (id: string): { method: string; path: string }[] | undefined => {
    const f = facts.services[id];
    if (!f || f.files.some((x) => !x.ok)) return undefined;
    if (f.includes?.length || f.routes.some((r: RouteFact) => r.path === null)) return undefined;
    return [...ALWAYS_SERVED, ...f.routes.map((r) => ({ method: r.method, path: `${r.prefix}${r.path}` }))];
  };

  for (const service of services) {
    const f: ServiceFacts | undefined = facts.services[service.id];
    // No app/ code (not generated yet): nothing to judge.
    if (!f || !f.files.length) continue;
    const at = (file: string, line: number, fn?: string | null) => ({ file: `${service.dir}/${file}`, line, ...(fn ? { function: fn } : {}) });
    const broken = f.files.filter((x) => !x.ok);
    for (const file of broken) {
      out.push({
        code: "code-parse-error",
        severity: "info",
        message: `${service.dir}/${file.path} does not parse (${file.error}), so it was not analyzed.`,
        node: service.id,
        at: at(file.path, file.line ?? 1),
      });
    }

    const used = new Set<number>();
    const unknown = new Set<string>();
    const authOn = String(system.nodes.find((n) => n.id === service.id)?.config.auth ?? "none") !== "none";
    for (const u of [...f.uses.map((x) => ({ ...x, name: x.name })), ...f.calls.map((c) => ({ ...c, name: c.via }))]) {
      // The login names exist only while the block checks tokens: they stand for no connection.
      const auth = /^gen\.deps\.(CurrentUser|OptionalUser|User|require_role)(?:\.|$)/.exec(u.name);
      if (auth) {
        if (!authOn && !unknown.has(`${auth[1]}@${u.file}`)) {
          unknown.add(`${auth[1]}@${u.file}`);
          out.push({
            code: "code-unknown-name",
            severity: "error",
            message: `${service.id} uses ${auth[1]}, but its Authentication is none: the next generate removes it and this code breaks.`,
            explain: `Set Authentication on ${service.id} to jwt-secret or jwt-jwks, or stop using ${auth[1]}.`,
            node: service.id,
            at: at(u.file, u.line, u.function),
          });
        }
        continue;
      }
      const symbol = lookup(service.symbols, u.name);
      if (symbol) {
        for (const e of symbol.edges) used.add(e);
        continue;
      }
      const name = generatedName(u.name);
      if (!name || unknown.has(`${name}@${u.file}`)) continue;
      unknown.add(`${name}@${u.file}`);
      out.push({
        code: "code-unknown-name",
        severity: "error",
        message: `${service.id} uses ${name}, which system.yaml no longer provides: the next generate removes it and this code breaks.`,
        explain: "Generated names stand for connections on the diagram. Add the connection back, or change the code to stop using it.",
        node: service.id,
        at: at(u.file, u.line, u.function),
      });
    }

    // Handlers the generated worker calls.
    if (service.kind === "worker" && !broken.some((b) => b.path === "app/handlers.py")) {
      for (const h of service.symbols.filter((s) => s.kind === "handler")) {
        const fn = h.name.replace(/^app\.handlers\./, "");
        const found = f.functions.find((x) => x.module === "app.handlers" && x.name === fn);
        const edge = system.edges.find((e) => e.index === h.edges[0]);
        if (!found) {
          out.push({
            code: "code-missing-handler",
            severity: "error",
            message: `${service.id} consumes ${h.channel} but app/handlers.py has no ${fn}: the worker fails at startup.`,
            explain: "Generate adds a stub for each new consume connection. Add the function back, or remove the connection.",
            node: service.id,
            ...(edge ? { edge: edgeRef(edge) } : {}),
          });
        } else if (found.stub) {
          out.push({
            code: "code-stub-handler",
            severity: "info",
            message: `${fn} in ${service.id} still only logs each message from ${h.channel}.`,
            node: service.id,
            ...(edge ? { edge: edgeRef(edge) } : {}),
            at: at(found.file, found.line, fn),
          });
        }
      }
    }

    // Connections the code should use but does not. Not judged while a file does not parse.
    if (!broken.length && service.kind !== "projection") {
      const expected = system.edges.filter(
        (e) =>
          e.from === service.id &&
          (service.kind === "saga"
            ? e.protocol === "http"
            : CODE_PROTOCOLS.has(e.protocol) || (isMessagingEdge(e) && e.config.mode === "publish")),
      );
      for (const e of expected) {
        if (used.has(e.index)) continue;
        out.push({
          code: "code-unused-connection",
          // A fresh worker's handlers are stubs that use nothing yet: not a warning there.
          severity: service.kind === "worker" ? "info" : "warning",
          message: `${service.id} is connected to ${e.to}${edgeRef(e).channel ? ` (${edgeRef(e).channel})` : ""} on the diagram, but no code in ${service.dir}/app uses it.`,
          explain: "Remove the connection if it is gone for good, or use the generated client for it. The diagram should say what the code does.",
          node: service.id,
          edge: edgeRef(e),
        });
      }
    }

    // Write routes open to anyone on a service that checks tokens. Not judged when routers are
    // mounted from elsewhere: include_router(..., dependencies=[...]) may guard them.
    const node = system.nodes.find((n) => n.id === service.id);
    if (node && String(node.config.auth ?? "none") !== "none" && !broken.length && !f.includes?.length) {
      for (const r of f.routes) {
        if (!WRITE_METHODS.has(r.method) || r.auth !== false || r.public) continue;
        const path = r.path === null ? "" : ` ${r.prefix}${r.path}`;
        out.push({
          code: "code-open-write-route",
          severity: "warning",
          message: `${r.method}${path} in ${service.id} changes data but accepts requests without a login.`,
          explain: `${service.id} checks tokens, but only routes that ask for the user do. Add a user: CurrentUser parameter (from gen.deps), or put "# covise: public" above the route if anyone may call it, like /login.`,
          node: service.id,
          at: at(r.file, r.line, r.function),
        });
      }
    }

    // Calls to another service's routes, checked against what that service's code serves.
    for (const call of f.calls) {
      const symbol = lookup(service.symbols, call.via);
      if (!symbol || symbol.protocol !== "http" || !call.path || /^https?:/.test(call.path)) continue;
      const target = system.nodes.find((n) => n.id === symbol.target);
      if (target?.type !== "fastapi-service") continue;
      const routes = routesOf(target.id);
      if (!routes || serves(routes, call)) continue;
      const edge = system.edges.find((e) => e.index === symbol.edges[0]);
      out.push({
        code: "code-unknown-route",
        severity: "warning",
        message: `${service.id} calls ${call.method ?? ""} ${call.path} on ${target.id}, which no route in ${target.id}'s code serves.`.replace("  ", " "),
        explain: `The call will get 404 or 405. Add the route to services/${target.id}/app, or fix the path.`,
        node: service.id,
        ...(edge ? { edge: edgeRef(edge) } : {}),
        at: at(call.file, call.line, call.function),
      });
    }

    // Clients and drivers the code creates itself, around the diagram.
    for (const raw of f.raw) {
      const where = at(raw.file, raw.line, raw.function);
      const host = raw.protocol === "http" && raw.url ? hostOf(raw.url) : undefined;
      if (host && ids.has(host)) {
        const edge = system.edges.find((e) => e.from === service.id && e.to === host);
        out.push(
          edge
            ? {
                code: "code-bypass",
                severity: "warning",
                message: `${service.id} calls ${host} with its own ${raw.kind} instead of the generated client.`,
                explain: `The generated client (gen.deps / gen.resources) adds timeouts, retries, the circuit breaker, tracing and the request id. Calls around it are invisible in the live view.`,
                node: service.id,
                edge: edgeRef(edge),
                at: where,
              }
            : {
                code: "code-undeclared-call",
                severity: "warning",
                message: `${service.id} calls ${host}, but they are not connected on the diagram.`,
                explain: `Connect ${service.id} to ${host} so the dependency is visible, configured and generated.`,
                node: service.id,
                at: where,
              },
        );
      } else if (host && host !== "localhost" && host !== "127.0.0.1") {
        out.push({
          code: "code-undeclared-call",
          severity: "warning",
          message: `${service.id} calls ${host}, which is not on the diagram.`,
          explain: "Add it as a third-party API block and connect it: Covise then mocks it locally, keeps its key in .env, and shows its latency and failures.",
          node: service.id,
          at: where,
        });
      } else {
        out.push({
          code: "code-raw-client",
          severity: "warning",
          message: `${service.id} opens its own ${raw.protocol === "http" ? "HTTP client" : `${raw.protocol} connection`} (${raw.kind}) instead of using a connection on the diagram.`,
          explain: "Covise cannot tell what it talks to, and its traffic is missing from the live view. Connect the target on the diagram and use the generated client.",
          node: service.id,
          at: where,
        });
      }
    }
  }
  return out;
}
