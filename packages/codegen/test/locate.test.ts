import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalize, parseSystem, type NormalizedSystem } from "@covise/core";
import { registry } from "@covise/blocks";
import { firstUse, generate, locateCode, writeFiles, type CodeSelection } from "../src/index.js";

const root = join(__dirname, "../../../examples/shortlinks");
const parsed = parseSystem(readFileSync(join(root, "system.yaml"), "utf8"));
if (!parsed.ok) throw new Error("example does not parse");
const system: NormalizedSystem = normalize(parsed.model, registry);

const read = (path: string) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined);
const list = (path: string) => (existsSync(join(root, path)) ? readdirSync(join(root, path)) : []);
const edge = (from: string, to: string): CodeSelection => ({ kind: "edge", index: system.edges.find((e) => e.from === from && e.to === to)!.index });

/** The located file and the text of the located line. */
function at(selection: CodeSelection, files = read) {
  const found = locateCode(system, selection, files, list);
  if (!found) return undefined;
  return { path: found.path, text: files(found.path)!.split("\n")[found.line]!.trim(), note: found.note };
}

describe("locateCode", () => {
  it("opens a code block's main file", () => {
    expect(at({ kind: "node", id: "api" })?.path).toBe("services/api/app/routes.py");
    expect(at({ kind: "node", id: "worker" })?.path).toBe("services/worker/app/handlers.py");
  });

  it("opens the generated configuration of a gateway and the compose service of a data store", () => {
    expect(at({ kind: "node", id: "gateway" })).toMatchObject({ path: "infra/gateway/nginx.conf", text: "server {" });
    expect(at({ kind: "node", id: "db" })).toMatchObject({ path: "docker-compose.yml", text: "db:" });
    expect(at({ kind: "node", id: "mq" })).toMatchObject({ path: "docker-compose.yml", text: "mq:" });
  });

  it("opens a connection where the code uses it, past imports and docstrings", () => {
    expect(at(edge("gateway", "api"))).toMatchObject({ path: "infra/gateway/nginx.conf", text: "upstream up_api {" });
    expect(at(edge("api", "db"))).toMatchObject({ path: "services/api/app/routes.py", text: expect.stringContaining("session: DbSession") });
    expect(at(edge("api", "cache"))).toMatchObject({ path: "services/api/app/routes.py", text: expect.stringContaining("cache: CacheRedis") });
    expect(at(edge("api", "mq"))?.text).toContain("await publish_clicks(");
    expect(at(edge("worker", "mq"))).toMatchObject({ path: "services/worker/app/handlers.py", text: expect.stringContaining("async def handle_clicks(") });
    // The handlers.py docstring mentions resources.db_sessions() first; the real use is in the handler.
    expect(at(edge("worker", "db"))).toMatchObject({ text: "async with resources.db_sessions() as session:", note: undefined });
  });

  it("opens the generated name to use when the code does not use a connection yet", () => {
    const untouched = (path: string) => (path === "services/api/app/routes.py" ? "from gen.deps import CacheRedis\n" : read(path));
    const found = at(edge("api", "cache"), untouched);
    expect(found).toMatchObject({ path: "services/api/gen/deps.py", text: expect.stringMatching(/^CacheRedis = /) });
    expect(found?.note).toContain("does not use api → cache yet");
  });

  it("returns nothing for an unknown selection or a project not generated yet", () => {
    expect(locateCode(system, { kind: "node", id: "nope" }, read, list)).toBeUndefined();
    expect(locateCode(system, { kind: "node", id: "db" }, () => undefined, () => [])).toBeUndefined();
  });
});

describe("locateCode on freshly generated code of every block type", () => {
  it("finds consumers, multi-line imports and blocks without a container", async () => {
    const text = readFileSync(join(__dirname, "../../../e2e/fixtures/shop.yaml"), "utf8");
    const shop = parseSystem(text);
    if (!shop.ok) throw new Error("fixture does not parse");
    const dir = mkdtempSync(join(tmpdir(), "covise-locate-"));
    try {
      await writeFiles(dir, generate(shop.model, registry).files);
      writeFileSync(join(dir, "system.yaml"), text);
      const s = normalize(shop.model, registry);
      const r = (path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : undefined);
      const l = (path: string) => (existsSync(join(dir, path)) ? readdirSync(join(dir, path)) : []);
      const find = (selection: CodeSelection) => {
        const found = locateCode(s, selection, r, l)!;
        return { ...found, text: r(found.path)!.split("\n")[found.line]!.trim() };
      };
      const e = (from: string, to: string) => ({ kind: "edge" as const, index: s.edges.find((x) => x.from === from && x.to === to)!.index });
      // routes.py imports DbSession inside parentheses over several lines: the use is in a handler.
      expect(find(e("api", "db")).text).toMatch(/^async def \w+\(.*session: DbSession/);
      // A read model consumes in app/projection.py, not through a client.
      expect(find(e("catalog", "events")).path).toBe("services/catalog/app/projection.py");
      expect(find(e("checkout", "llm")).text).toContain("resources.llm");
      // A real third party has no container: its settings in system.yaml.
      expect(find({ kind: "node", id: "partner" })).toMatchObject({ path: "system.yaml", text: "partner:" });
      expect(find({ kind: "node", id: "partner" }).note).toContain("runs outside this system");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("firstUse", () => {
  it("matches whole names only", () => {
    expect(firstUse("x = resources.cache_key_prefix\ny = resources.cache\n", ["resources.cache"])).toBe(1);
  });
});

describe("locateCode for WebSockets", () => {
  it("opens the gateway's WebSocket location, and the hub.publish that uses Redis", async () => {
    const m = parseSystem(`version: 1
name: chat
nodes:
  gateway: { type: nginx }
  realtime: { type: websocket-service }
  cache: { type: redis }
edges:
  - { from: gateway, to: realtime }
  - { from: realtime, to: cache }
layout: {}
`);
    if (!m.ok) throw new Error(m.error);
    const chat = normalize(m.model, registry);
    const dir = mkdtempSync(join(tmpdir(), "covise-locate-ws-"));
    try {
      await writeFiles(dir, generate(m.model, registry).files);
      const readIn = (path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : undefined);
      const listIn = (path: string) => (existsSync(join(dir, path)) ? readdirSync(join(dir, path)) : []);
      const line = (from: string, to: string) => {
        const found = locateCode(chat, { kind: "edge", index: chat.edges.find((e) => e.from === from && e.to === to)!.index }, readIn, listIn)!;
        return { path: found.path, text: readIn(found.path)!.split("\n")[found.line]!.trim() };
      };
      expect(line("gateway", "realtime")).toEqual({ path: "infra/gateway/nginx.conf", text: "location /ws/ {" });
      expect(line("realtime", "cache")).toEqual({ path: "services/realtime/app/routes.py", text: "await hub.publish(room, {\"room\": room, \"text\": text})" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
