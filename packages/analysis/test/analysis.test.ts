import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { edgeKey, normalize, parseSystem, type LiveSnapshot, type LiveStats, type NormalizedSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { generate, pythonSymbols, writeFiles } from "@covise/codegen";
import { analyzeProject, codeFindings, findRunner, lensesFor, lensLine, runAnalyzer, type CodeFinding, type Facts, type ServiceFacts } from "../src/index.js";

const FIXTURE = join(import.meta.dirname, "../../../e2e/fixtures/shop.yaml");
let root: string;
let system: NormalizedSystem;
let pristine: Map<string, string>;

const file = (rel: string) => join(root, rel);
const read = (rel: string) => readFileSync(file(rel), "utf8");
const write = (rel: string, text: string) => writeFileSync(file(rel), text);
const summary = (f: CodeFinding[]) => f.map((x) => `${x.severity} ${x.code} ${x.node}${x.edge ? ` ${x.edge.from}->${x.edge.to}` : ""}${x.at ? ` ${x.at.file}:${x.at.line}` : ""}`);
/** Remove one decorated route, from its decorator to the next one. */
const dropRoute = (text: string, decorator: string) => {
  const start = text.indexOf(decorator);
  expect(start).toBeGreaterThan(-1);
  const next = text.indexOf("\n\n\n@", start + 1);
  return text.slice(0, start) + (next === -1 ? "" : text.slice(next + 3));
};
const analyze = async () => (await analyzeProject(root, system)).findings;

beforeAll(async () => {
  const runner = await findRunner();
  if ("unavailable" in runner) throw new Error(runner.unavailable);
  root = mkdtempSync(join(tmpdir(), "covise-analysis-"));
  const parsed = parseSystem(readFileSync(FIXTURE, "utf8"));
  if (!parsed.ok) throw new Error(parsed.error);
  system = normalize(parsed.model, registry);
  const result = generate(parsed.model, registry);
  await writeFiles(root, result.files);
  pristine = new Map(result.files.filter((f) => f.path.includes("/app/")).map((f) => [f.path, f.content]));
}, 120_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

const restore = () => {
  rmSync(file("services/api/app/extra.py"), { force: true });
  for (const [path, content] of pristine) write(path, content);
};

describe("code analysis", () => {
  it("names only what the generator generates: every symbol is defined in the generated code", () => {
    for (const service of pythonSymbols(system)) {
      for (const s of service.symbols) {
        const [module, ...rest] = s.name.split(".");
        const name = rest.at(-1)!;
        const path =
          s.name.startsWith("gen.deps.") ? "gen/deps.py" : s.name.startsWith("gen.messaging.") ? "gen/messaging.py" : s.name.startsWith("app.handlers.") ? "app/handlers.py" : "gen/resources.py";
        const text = read(`${service.dir}/${path}`);
        const defined = s.name.startsWith("gen.deps.") ? new RegExp(`^${name} = `, "m") : new RegExp(`def ${name}\\(|self\\.${name} = `);
        expect(defined.test(text), `${module}.${rest.join(".")} in ${service.dir}/${path}`).toBe(true);
      }
    }
  });

  it("runs with a Python that has libcst when COVISE_PYTHON names it, with the same facts as through uv", async () => {
    restore();
    const runner = await findRunner({ ...process.env, COVISE_PYTHON: "python3" });
    expect(runner).toMatchObject({ command: "python3" });
    const services = pythonSymbols(system).map((s) => ({ id: s.id, dir: s.dir }));
    const viaPython = await runAnalyzer(root, services, runner as Exclude<typeof runner, { unavailable: string }>);
    const viaUv = (await analyzeProject(root, system)).facts!;
    expect(viaPython.services).toEqual(viaUv.services);
  });

  it("knows every name the generated code offers: nothing public in gen/ is missing from the table", () => {
    const services = pythonSymbols(system);
    expect(services.map((s) => s.kind).sort()).toEqual(["projection", "saga", "service", "worker"]);
    for (const service of services) {
      const names: string[] = [];
      const deps = file(`${service.dir}/gen/deps.py`);
      if (existsSync(deps)) for (const m of read(`${service.dir}/gen/deps.py`).matchAll(/^(\w+) = Annotated\[/gm)) names.push(`gen.deps.${m[1]}`);
      const resources = read(`${service.dir}/gen/resources.py`);
      for (const m of resources.matchAll(/@property\s+def ([a-z]\w*)\(|self\.([a-z]\w*) = /g)) names.push(`gen.resources.resources.${m[1] ?? m[2]}`);
      const messaging = file(`${service.dir}/gen/messaging.py`);
      if (existsSync(messaging)) for (const m of read(`${service.dir}/gen/messaging.py`).matchAll(/^async def ((?:publish|send)_\w+)\(/gm)) names.push(`gen.messaging.${m[1]}`);
      expect(names.length, service.id).toBeGreaterThan(0);
      const known = new Set(service.symbols.map((s) => s.name));
      const missing = names.filter((n) => !known.has(n));
      expect(missing, service.id).toEqual([]);
    }
  });

  it("finds python3 with libcst on PATH when there is no uv", async () => {
    const bin = mkdtempSync(join(tmpdir(), "covise-path-"));
    const python = execFileSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
    symlinkSync(python, join(bin, "python3"));
    try {
      const runner = await findRunner({ PATH: bin, HOME: process.env.HOME });
      expect(runner).toMatchObject({ command: "python3", label: "python3 with libcst" });
      expect(await findRunner({ PATH: mkdtempSync(join(tmpdir(), "covise-empty-")) })).toHaveProperty("unavailable");
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("finds nothing wrong with a freshly generated project, only the stub handlers and the worker's unused database", async () => {
    restore();
    expect(summary(await analyze()).sort()).toEqual([
      "info code-stub-handler worker worker->events services/worker/app/handlers.py:16",
      "info code-stub-handler worker worker->mq services/worker/app/handlers.py:24",
      "info code-unused-connection worker worker->db",
    ]);
  });

  it("reports the facts a CodeLens needs: routes and calls with file, line and function", async () => {
    restore();
    const a = await analyzeProject(root, system);
    const api = a.facts!.services.api!;
    expect(api.routes).toContainEqual(expect.objectContaining({ method: "DELETE", path: "/items/{item_id}", function: "delete_item", file: "app/routes.py" }));
    expect(a.facts!.services.checkout!.calls).toContainEqual(expect.objectContaining({ via: "gen.resources.resources.api", method: "DELETE", path: "/items/{}", function: "delete_api_item" }));
  });

  it("follows aliases, and reports a connection the code stopped using", async () => {
    restore();
    let routes = read("services/api/app/routes.py");
    routes = dropRoute(routes, '@router.get("/upstream/llm")');
    routes = dropRoute(routes, '@router.get("/upstream/partner")');
    routes += `

from gen.deps import LlmClient as Upstream  # noqa: E402
import gen.messaging as messaging  # noqa: E402


async def ask(client: Upstream) -> None:
    await client.post("/v1/ask", json={})
    await messaging.publish_tasks({}, message_id="x")
`;
    write("services/api/app/routes.py", routes);
    const found = summary(await analyze()).filter((s) => s.includes(" api "));
    expect(found).toEqual(["warning code-unused-connection api api->partner"]);
  });

  it("reports calls around the diagram: its own client to a connected block, an undeclared host, its own driver", async () => {
    restore();
    write(
      "services/api/app/extra.py",
      `import httpx
import redis.asyncio
from httpx import AsyncClient as Http


async def around() -> None:
    httpx.get("http://llm:8000/v1/x")
    Http(base_url="https://api.stripe.com/v1")
    httpx.post("http://worker:8000/")
    redis.asyncio.from_url(SOME_URL)
`,
    );
    const found = summary(await analyze()).filter((s) => s.includes("extra.py"));
    expect(found).toEqual([
      "warning code-bypass api api->llm services/api/app/extra.py:7",
      "warning code-undeclared-call api services/api/app/extra.py:8",
      "warning code-undeclared-call api services/api/app/extra.py:9",
      "warning code-raw-client api services/api/app/extra.py:10",
    ]);
  });

  it("reports names the design no longer provides, and a missing handler", async () => {
    restore();
    write(
      "services/api/app/extra.py",
      `from gen.deps import GhostClient
from gen.resources import resources


async def ghost(client: GhostClient) -> None:
    await resources.ghost.get("/")
`,
    );
    write("services/worker/app/handlers.py", read("services/worker/app/handlers.py").replace("async def handle_tasks(", "async def handle_jobs("));
    const found = summary(await analyze());
    expect(found).toEqual(
      expect.arrayContaining([
        "error code-unknown-name api services/api/app/extra.py:5",
        "error code-unknown-name api services/api/app/extra.py:6",
        "error code-missing-handler worker worker->mq",
      ]),
    );
  });

  it("checks a call against the routes the target serves: the saga's undo without a DELETE route", async () => {
    restore();
    write("services/api/app/routes.py", dropRoute(read("services/api/app/routes.py"), '@router.delete("/items/{item_id}"'));
    const found = (await analyze()).filter((f) => f.code === "code-unknown-route");
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toBe("checkout calls DELETE /items/{} on api, which no route in api's code serves.");
    expect(found[0]!.at).toMatchObject({ file: "services/checkout/app/sagas.py", function: "delete_api_item" });
  });

  it("skips a file that does not parse and judges no unused connections for that service; accepts Python 3.12 syntax", async () => {
    restore();
    write("services/api/app/broken.py", "def half(:\n");
    write("services/worker/app/generic.py", "def first[T](items: list[T]) -> T:\n    return items[0]\n\n\ntype Pair = tuple[int, int]\n");
    write("services/api/app/routes.py", dropRoute(read("services/api/app/routes.py"), '@router.get("/upstream/partner")'));
    const found = await analyze();
    expect(summary(found).filter((s) => s.includes(" api"))).toEqual(["info code-parse-error api services/api/app/broken.py:1"]);
    expect(found.some((f) => f.at?.file.endsWith("generic.py"))).toBe(false);
    rmSync(file("services/api/app/broken.py"));
    rmSync(file("services/worker/app/generic.py"));
  });
});

describe("drift rules on facts", () => {
  const facts = (services: Facts["services"]): Facts => ({ version: 1, libcst: "test", services });
  const empty: ServiceFacts = { files: [{ path: "app/routes.py", ok: true }], routes: [], includes: [], uses: [], calls: [], raw: [], functions: [] };

  it("matches path parameters and f-string fields, and leaves a target with unknown routes alone", () => {
    const parsed = parseSystem(`version: 1
name: t
nodes:
  a:
    type: fastapi-service
  b:
    type: fastapi-service
edges:
  - from: a
    to: b
`);
    if (!parsed.ok) throw new Error(parsed.error);
    const sys = normalize(parsed.model, registry);
    const services = pythonSymbols(sys);
    const call = (method: string, path: string) => ({ via: "gen.deps.BClient", method, path, file: "app/routes.py", line: 3, function: "f" });
    const b = { ...empty, routes: [{ method: "GET", path: "/orders/{order_id}/lines", prefix: "/v1", function: "g", file: "app/routes.py", line: 1 }] };
    const run = (calls: ReturnType<typeof call>[], target = b) =>
      codeFindings(sys, services, facts({ a: { ...empty, uses: [{ name: "gen.deps.BClient", file: "app/routes.py", line: 1 }], calls }, b: target })).map((f) => f.code);
    expect(run([call("GET", "/v1/orders/{}/lines?all=1")])).toEqual([]);
    expect(run([call("GET", "/healthz")])).toEqual([]);
    expect(run([call("POST", "/v1/orders/{}/lines")])).toEqual(["code-unknown-route"]);
    expect(run([call("GET", "/v1/orders")])).toEqual(["code-unknown-route"]);
    expect(run([call("GET", "/nowhere")], { ...b, routes: [{ ...b.routes[0]!, path: null as unknown as string }] })).toEqual([]);
    expect(run([call("GET", "/nowhere")], { ...b, includes: [{ file: "app/routes.py", line: 9 }] })).toEqual([]);
  });
});

describe("code lenses", () => {
  const titles = async (service: string, path: string, snapshot?: LiveSnapshot) => {
    const a = await analyzeProject(root, system);
    return Object.fromEntries(
      lensesFor(system, pythonSymbols(system), a.facts!, service, path, snapshot).map((l) => [`${l.function}#${l.title.split(" · ")[0]}`, l.title]),
    );
  };
  const edge = (from: string, to: string, channel?: string) =>
    system.edges.find((e) => e.from === from && e.to === to && (!channel || ("queue" in e.config && e.config.queue === channel) || ("topic" in e.config && e.config.topic === channel)))!.index;
  const stats = (p: Partial<LiveStats>): LiveStats => ({ count: 50, errors: 0, rate: 5, errorRate: 0, p50: 20, p95: 312.4, p99: 400, ...p });
  const snapshot = (telemetry: LiveSnapshot["telemetry"]): LiveSnapshot => ({
    at: 0,
    windowSec: 10,
    live: true,
    sessionStart: 0,
    telemetry,
    nodes: { mq: { health: "up", replicas: { running: 1, healthy: 1, desired: 1 }, restarts: 0, queues: [{ name: "tasks", ready: 12, unacked: 0, consumers: 1, dead: 2 }] } },
    edges: {
      [edgeKey(edge("api", "llm"))]: stats({ errors: 1, errorRate: 0.02 }),
      [edgeKey(edge("worker", "mq", "tasks"))]: stats({ rate: 0.25 }),
    },
    routes: { api: { "GET /upstream/llm": stats({ rate: 12.34, p95: 1520 }) } },
    undeclared: [],
    timeline: [],
  });

  it("says which connection each route, call, publisher and handler implements", async () => {
    restore();
    const api = await titles("api", "app/routes.py");
    expect(api["delete_item#DELETE /items/{item_id}"]).toBe("DELETE /items/{item_id} · ← checkout, gateway, web");
    expect(api["call_llm#GET /upstream/llm"]).toBe("GET /upstream/llm · ← gateway, web");
    expect(api["call_llm#→ llm"]).toBe("→ llm");
    expect(api["delete_item#→ mq (tasks)"]).toBe("→ mq (tasks)");
    expect(Object.keys(await titles("worker", "app/handlers.py")).sort()).toEqual(["handle_item_events#← events (item-events)", "handle_tasks#← mq (tasks)"]);
    expect(await titles("checkout", "app/sagas.py")).toMatchObject({ "delete_api_item#→ api": "→ api", "notify_llm#→ llm": "→ llm" });
    expect(await titles("catalog", "app/projection.py")).toEqual({ "apply#← events (item-events)": "← events (item-events)" });
  });

  it("adds live numbers while the system runs: the route's own, and the whole connection's", async () => {
    restore();
    const api = await titles("api", "app/routes.py", snapshot("flowing"));
    expect(api["call_llm#GET /upstream/llm"]).toBe("GET /upstream/llm · ← gateway, web · 12 req/s · p95 1.5 s");
    expect(api["call_llm#→ llm"]).toBe("→ llm · api→llm 5.0 req/s · p95 312 ms · 2.0% errors");
    expect(api["call_flaky#GET /upstream/flaky"]).toBe("GET /upstream/flaky · ← gateway, web · idle");
    const worker = await titles("worker", "app/handlers.py", snapshot("flowing"));
    expect(worker["handle_tasks#← mq (tasks)"]).toBe("← mq (tasks) · 0.3 msg/s · p95 312 ms · 12 waiting · 2 dead-lettered");
    const off = await titles("api", "app/routes.py", snapshot("off"));
    expect(off["call_llm#→ llm"]).toBe("→ llm");
    expect(await titles("api", "app/routes.py", { ...snapshot("flowing"), live: false })).toEqual(await titles("api", "app/routes.py"));
  });

  it("reads live numbers and click targets by the current design's indexes when system.yaml has unsaved edits", async () => {
    restore();
    const parsed = parseSystem(readFileSync(FIXTURE, "utf8"));
    if (!parsed.ok) throw new Error(parsed.error);
    const without = (drop: (e: { from: string; to: string }) => boolean) =>
      normalize({ ...parsed.model, edges: parsed.model.edges.filter((e) => !drop(e)) }, registry);
    const a = await analyzeProject(root, system);
    const llm = edge("api", "llm");
    expect(llm).toBeGreaterThan(0);
    // An earlier connection removed: api -> llm moves down one index in the open document.
    const current = without((e) => e === parsed.model.edges[0]);
    const shifted = current.edges.find((e) => e.from === "api" && e.to === "llm")!.index;
    expect(shifted).toBe(llm - 1);
    const live = { ...snapshot("flowing"), edges: { [edgeKey(shifted)]: stats({}), [edgeKey(llm)]: stats({ rate: 99 }) } };
    const lens = lensesFor(system, pythonSymbols(system), a.facts!, "api", "app/routes.py", live, current).find((l) => l.title.startsWith("→ llm"))!;
    expect(lens.title).toBe("→ llm · api→llm 5.0 req/s · p95 312 ms");
    expect(lens.target).toEqual({ kind: "edge", index: shifted });
    // The connection itself removed: no numbers, and a click shows the block.
    const gone = lensesFor(system, pythonSymbols(system), a.facts!, "api", "app/routes.py", live, without((e) => e.from === "api" && e.to === "llm")).find((l) => l.title.startsWith("→ llm"))!;
    expect(gone.title).toBe("→ llm");
    expect(gone.target).toEqual({ kind: "node", id: "api" });
  });

  it("finds the function again in edited text: above its decorators, nearest to where it was", () => {
    const lines = ["x = 1", "", "@router.post(", '    "/items",', "    status_code=201,", ")", "@traced", "async def create(item):", "    pass", "", "def create(other):", "    pass"];
    expect(lensLine(lines, "create", 8)).toBe(2);
    expect(lensLine(lines, "create", 11)).toBe(10);
    expect(lensLine(["", ...lines], "create", 8)).toBe(3);
    expect(lensLine(lines, "gone", 3)).toBeUndefined();
  });
});

describe("MongoDB connections in code", () => {
  it("reports api → docs while no code uses DocsDb, and not once a route does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "covise-analysis-mongo-"));
    try {
      const parsed = parseSystem(`version: 1
name: docs
nodes:
  api: { type: fastapi-service }
  docs: { type: mongodb }
edges:
  - { from: api, to: docs }
layout: {}
`);
      if (!parsed.ok) throw new Error(parsed.error);
      const mongo = normalize(parsed.model, registry);
      await writeFiles(dir, generate(parsed.model, registry).files);
      const findings = async () => summary((await analyzeProject(dir, mongo)).findings).filter((s) => s.includes("api->docs"));
      expect(await findings()).toEqual(["warning code-unused-connection api api->docs"]);
      const routes = join(dir, "services/api/app/routes.py");
      writeFileSync(
        routes,
        `${readFileSync(routes, "utf8")}

from gen.deps import DocsDb  # noqa: E402


@router.get("/notes/count")
async def count_notes(docs: DocsDb) -> int:
    return await docs["notes"].count_documents({})
`,
      );
      expect(await findings()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("Login checks in code", () => {
  it("warns about write routes without a login on a service that checks tokens, and only those", async () => {
    const dir = mkdtempSync(join(tmpdir(), "covise-analysis-auth-"));
    const design = (auth: string) => {
      const parsed = parseSystem(`version: 1
name: shop
nodes:
  api: { type: fastapi-service, config: { auth: ${auth} } }
  db: { type: postgres }
edges:
  - { from: api, to: db }
layout: {}
`);
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.model;
    };
    try {
      await writeFiles(dir, generate(design("jwt-secret"), registry).files);
      const routes = join(dir, "services/api/app/routes.py");
      writeFileSync(
        routes,
        `from typing import Annotated

from fastapi import APIRouter, Depends

from gen.deps import CurrentUser, OptionalUser, User, require_role

router = APIRouter()
admin = APIRouter(dependencies=[Depends(lambda: None)])

AdminUser = Annotated[User, require_role("admin")]


async def owner(user: CurrentUser) -> User:
    return user


@router.post("/open")
async def open_write() -> None: ...


@router.get("/read")
async def read_only() -> None: ...


@router.post("/mine")
async def mine(user: CurrentUser) -> None: ...


@router.delete("/admin")
async def admin_only(user: AdminUser) -> None: ...


@router.put("/owner")
async def by_owner(user: Annotated[User, Depends(owner)]) -> None: ...


@router.patch("/maybe")
async def maybe(user: OptionalUser) -> None: ...


@router.post("/guarded", dependencies=[Depends(owner)])
async def guarded() -> None: ...


@admin.post("/router-guarded")
async def router_guarded() -> None: ...


# Anyone may log in.
# covise: public
@router.post("/login")
async def login() -> None: ...
`,
      );
      const run = async (auth: string) => {
        const system = normalize(design(auth), registry);
        return summary((await analyzeProject(dir, system)).findings).filter((s) => s.includes("code-open-write-route") || s.includes("code-unknown-name"));
      };
      expect(await run("jwt-secret")).toEqual(["warning code-open-write-route api services/api/app/routes.py:17"]);
      // The same code with authentication off: open routes are fine, but the login names are gone.
      // One error per name and file, at its first use: User and require_role, CurrentUser, OptionalUser.
      expect(await run("none")).toEqual([
        "error code-unknown-name api services/api/app/routes.py:10",
        "error code-unknown-name api services/api/app/routes.py:10",
        "error code-unknown-name api services/api/app/routes.py:13",
        "error code-unknown-name api services/api/app/routes.py:38",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
