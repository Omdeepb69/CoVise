import { parse } from "yaml";
import type { NormalizedSystem } from "@covise/core";
import type { PyService } from "@covise/codegen";
import { lookup, routeMatches, type Facts } from "@covise/analysis";

/** One kind of request in the mix. */
export interface LoadRequest {
  /** METHOD /path, as reports show it. */
  name: string;
  method: string;
  /** Path on the target, starting with /. */
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  weight: number;
  /** The service and route that serve it, and the blocks its code reaches: for the capacity estimate. */
  served?: Served;
}

export interface Served {
  service: string;
  /** "GET /items/{item_id}", as the service reports it in its traces. */
  route: string;
  /** Blocks the route's function uses or calls (database, cache, other services, third parties). */
  reaches: string[];
}

export interface Scenario {
  /** The block the load is sent to: a gateway, or a Python service directly on the internal network. */
  target: string;
  /** Base URL inside the stack's network. */
  baseUrl: string;
  requests: LoadRequest[];
  /** Requests left out of a derived mix, and why. */
  skipped: { name: string; reason: string }[];
  /** Where the mix came from. */
  source: "derived" | "load.yaml";
}

export class ScenarioError extends Error {}

export const SCENARIO_FILE = "load.yaml";
const PYTHON_HTTP = new Set(["fastapi-service", "read-model", "saga"]);

/** Where load can be sent: gateways and Python HTTP services. Internal ports are Covise's own. */
export function targetUrl(system: NormalizedSystem, target: string): string {
  const node = system.nodes.find((n) => n.id === target);
  if (!node) throw new ScenarioError(`There is no block named ${target}.`);
  if (node.type === "nginx") return `http://${target}:80`;
  if (PYTHON_HTTP.has(node.type)) return `http://${target}:8000`;
  throw new ScenarioError(`Load can be sent to a gateway or a Python service, not to ${target} (${node.type}).`);
}

/** The default target: the only gateway, else the only Python HTTP service. */
export function defaultTarget(system: NormalizedSystem): string {
  const gateways = system.nodes.filter((n) => n.type === "nginx");
  if (gateways.length === 1) return gateways[0]!.id;
  const services = system.nodes.filter((n) => PYTHON_HTTP.has(n.type));
  if (!gateways.length && services.length === 1) return services[0]!.id;
  throw new ScenarioError(
    `Say which block to send load to: ${[...gateways, ...services].map((n) => n.id).join(", ") || "there is no gateway or Python service"}.`,
  );
}

interface Exposed {
  service: string;
  method: string;
  /** Path as the target receives it. */
  path: string;
  /** Path the service's code declares. */
  route: string;
  function: string;
}

/** Every route of every Python service, as reachable through the target. */
function exposedRoutes(system: NormalizedSystem, facts: Facts, target: string): Exposed[] {
  const node = system.nodes.find((n) => n.id === target)!;
  const out: Exposed[] = [];
  const add = (service: string, map: (route: string) => string | undefined) => {
    for (const r of facts.services[service]?.routes ?? []) {
      if (r.path === null) continue;
      const route = `${r.prefix}${r.path}`;
      const path = map(route);
      if (path) out.push({ service, method: r.method, path, route, function: r.function ?? "" });
    }
  };
  if (node.type !== "nginx") {
    add(target, (route) => route);
    return out;
  }
  for (const e of system.edges) {
    if (e.from !== target || e.protocol !== "http") continue;
    const prefix = e.config.path.replace(/\/+$/, "");
    add(e.to, (route) => {
      if (e.config.stripPrefix && e.config.path !== "/") return `${prefix}${route}`;
      // Without stripping, the service receives the full path: only routes under the prefix are reachable.
      return !prefix || route === prefix || route.startsWith(`${prefix}/`) ? route : undefined;
    });
  }
  return out;
}

/** Every block a route's function uses or calls, found through the generated names it goes through. */
function reaches(system: NormalizedSystem, services: PyService[], facts: Facts, e: Exposed): string[] {
  const service = services.find((s) => s.id === e.service);
  const f = facts.services[e.service];
  if (!service || !f) return [];
  const found = new Set<string>();
  for (const u of [...f.uses, ...f.calls.map((c) => ({ ...c, name: c.via }))]) {
    if (u.function !== e.function) continue;
    const symbol = lookup(service.symbols, u.name);
    if (symbol && system.nodes.some((n) => n.id === symbol.target)) found.add(symbol.target);
  }
  return [...found].sort();
}

function served(system: NormalizedSystem, services: PyService[], facts: Facts, e: Exposed): Served {
  return { service: e.service, route: `${e.method} ${e.route}`, reaches: reaches(system, services, facts, e) };
}

/** Third-party blocks a route's function calls, by mode. */
function thirdParties(system: NormalizedSystem, services: PyService[], facts: Facts, e: Exposed): { id: string; real: boolean }[] {
  const service = services.find((s) => s.id === e.service);
  const f = facts.services[e.service];
  if (!service || !f) return [];
  const found = new Map<string, boolean>();
  for (const u of [...f.uses, ...f.calls.map((c) => ({ ...c, name: c.via }))]) {
    if (u.function !== e.function) continue;
    const symbol = lookup(service.symbols, u.name);
    const node = symbol && system.nodes.find((n) => n.id === symbol.target);
    if (node?.type === "external-api") found.set(node.id, node.config.mode === "real");
  }
  return [...found].map(([id, real]) => ({ id, real }));
}

/**
 * The default mix: every GET route without path parameters that the target reaches, equally
 * weighted. Routes that call a third-party API are left out: a mock's latency and failures would
 * dominate the result, and a real one is someone else's system, billed per call.
 */
export function deriveScenario(system: NormalizedSystem, services: PyService[], facts: Facts, target = defaultTarget(system)): Scenario {
  const baseUrl = targetUrl(system, target);
  const requests: LoadRequest[] = [];
  const skipped: Scenario["skipped"] = [];
  const seen = new Set<string>();
  for (const e of exposedRoutes(system, facts, target)) {
    const name = `${e.method} ${e.path}`;
    if (seen.has(name)) continue;
    seen.add(name);
    if (e.method !== "GET") {
      skipped.push({ name, reason: "not a GET: it changes data or needs a body. Add it to load.yaml if you want it in the mix." });
      continue;
    }
    if (e.path.includes("{")) {
      skipped.push({ name, reason: "has path parameters. Add it to load.yaml with real values." });
      continue;
    }
    const third = thirdParties(system, services, facts, e);
    if (third.length) {
      skipped.push({ name, reason: `calls ${third.map((t) => `${t.id}${t.real ? " (the real API)" : " (a mock)"}`).join(", ")}, a third party.` });
      continue;
    }
    requests.push({ name, method: "GET", path: e.path, weight: 1, served: served(system, services, facts, e) });
  }
  if (!requests.length) {
    throw new ScenarioError(
      `Found no request to send to ${target}: no GET route without parameters is reachable through it. Describe the requests in ${SCENARIO_FILE}.`,
    );
  }
  return { target, baseUrl, requests, skipped, source: "derived" };
}

interface FileRequest {
  method?: string;
  path?: string;
  body?: unknown;
  headers?: Record<string, string>;
  weight?: number;
}

/**
 * load.yaml next to system.yaml:
 *
 *   target: gateway
 *   requests:
 *     - GET /api/items
 *     - { method: POST, path: /api/items, body: { name: load }, weight: 2 }
 *
 * Requests whose route calls a third party in real mode are refused unless
 * allowRealThirdParties: true, so a load test never hammers a provider by accident.
 */
export function parseScenarioFile(text: string, system: NormalizedSystem, services: PyService[], facts: Facts): Scenario {
  let doc: { target?: string; requests?: (string | FileRequest)[]; allowRealThirdParties?: boolean };
  try {
    doc = (parse(text) ?? {}) as typeof doc;
  } catch (e) {
    throw new ScenarioError(`${SCENARIO_FILE}: ${(e as Error).message}`);
  }
  const target = doc.target ?? defaultTarget(system);
  const baseUrl = targetUrl(system, target);
  if (!Array.isArray(doc.requests) || !doc.requests.length) throw new ScenarioError(`${SCENARIO_FILE}: list the requests under requests:.`);
  const routes = exposedRoutes(system, facts, target);
  const requests = doc.requests.map((r, i): LoadRequest => {
    const where = `${SCENARIO_FILE}, request ${i + 1}`;
    let method: string;
    let path: string;
    let rest: FileRequest = {};
    if (typeof r === "string") {
      const m = /^\s*([A-Za-z]+)\s+(\S+)\s*$/.exec(r);
      if (!m) throw new ScenarioError(`${where}: write it as "GET /path".`);
      method = m[1]!;
      path = m[2]!;
    } else {
      method = r.method ?? "GET";
      path = r.path ?? "";
      rest = r;
    }
    method = method.toUpperCase();
    if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) throw new ScenarioError(`${where}: unknown method ${method}.`);
    if (!path.startsWith("/") || /^\/\//.test(path)) throw new ScenarioError(`${where}: the path must start with / (the target is ${target}; other hosts are not allowed).`);
    const weight = rest.weight ?? 1;
    if (!(weight > 0)) throw new ScenarioError(`${where}: weight must be above 0.`);
    const route = routes.find((x) => routeMatches({ method: x.method, path: x.path }, { method, path }));
    if (route && !doc.allowRealThirdParties) {
      const real = thirdParties(system, services, facts, route).filter((t) => t.real);
      if (real.length) {
        throw new ScenarioError(
          `${where}: ${method} ${path} calls ${real.map((t) => t.id).join(", ")}, a real third-party API. Load would go to them too. Set allowRealThirdParties: true to do it anyway.`,
        );
      }
    }
    return { name: `${method} ${path}`, method, path, weight, ...(route ? { served: served(system, services, facts, route) } : {}), ...(rest.body !== undefined ? { body: rest.body } : {}), ...(rest.headers ? { headers: rest.headers } : {}) };
  });
  return { target, baseUrl, requests, skipped: [], source: "load.yaml" };
}
