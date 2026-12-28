/**
 * Elasticsearch, Cassandra and Qdrant end to end: one service built through the MCP tools, with
 * routes written the way a person would, against the generated SearchElastic, StrokesCql and
 * VectorsQdrant dependencies. A fuzzy search finds a misspelt word, strokes come back in order
 * from the service's own keyspace, the nearest vector wins, every call shows on its connection
 * in the live view, health checks do not, and Elasticsearch and Qdrant report gauges.
 * Run with: npm run e2e:datastores
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PORT = 18194;
const base = `http://localhost:${PORT}`;
const STORES = ["search", "strokes", "vectors"] as const;
const root = mkdtempSync(join(tmpdir(), "covise-datastores-"));
const client = new Client({ name: "covise-e2e-datastores", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("packages/mcp/dist/covise-mcp.mjs"), "--root", root], stderr: "ignore" }));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 1_800_000 })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content[0]?.text ?? "";
  if (r.isError) throw new Error(`${name}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sh = (args: string[]) => spawnSync("docker", ["compose", ...args], { cwd: root, encoding: "utf8" });
const fails: string[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  log(ok ? "ok  " : "FAIL", name, ok ? "" : detail);
  if (!ok) fails.push(name);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const traffic = async (to: string) => {
  const m = (await call("get_live_metrics", { block: to })) as { connections?: { from: string; to: string; count?: number }[] };
  return m.connections?.find((c) => c.from === "api" && c.to === to)?.count ?? 0;
};
const json = async (path: string, body?: unknown) => {
  const r = await fetch(`${base}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

try {
  await call("add_block", { type: "nginx", id: "gateway", config: { hostPort: PORT } });
  await call("add_block", { type: "fastapi-service", id: "api" });
  // Small heaps: the test runs on laptops beside other work.
  await call("add_block", { type: "elasticsearch", id: "search", config: { heapMb: 384, memoryMb: 768 } });
  await call("add_block", { type: "cassandra", id: "strokes", config: { heapMb: 384, memoryMb: 1024 } });
  await call("add_block", { type: "qdrant", id: "vectors" });
  await call("connect", { from: "gateway", to: "api" });
  for (const store of STORES) await call("connect", { from: "api", to: store });
  const lint = (await call("lint")) as { severity: string }[];
  check("the design has no errors", !lint.some((d) => d.severity === "error"), JSON.stringify(lint));
  await call("generate");
  const deps = readFileSync(join(root, "services/api/gen/deps.py"), "utf8");
  check("gen/deps.py offers SearchElastic, StrokesCql and VectorsQdrant", ["SearchElastic =", "StrokesCql =", "VectorsQdrant ="].every((n) => deps.includes(n)), deps);
  appendFileSync(
    join(root, "services/api/app/routes.py"),
    `

import uuid
from typing import Any

from qdrant_client import models

from gen.deps import SearchElastic, StrokesCql, VectorsQdrant

INDEX = "api-drawings"
COLLECTION = "api-drawings"


@router.post("/drawings", status_code=201)
async def add_drawing(body: dict[str, Any], search: SearchElastic) -> dict[str, str]:
    result = await search.index(index=INDEX, document={"title": body["title"]}, refresh="wait_for")
    return {"id": result["_id"]}


@router.get("/drawings/search")
async def find_drawings(q: str, search: SearchElastic) -> dict[str, Any]:
    found = await search.search(index=INDEX, query={"match": {"title": {"query": q, "fuzziness": "AUTO"}}})
    return {"titles": [hit["_source"]["title"] for hit in found["hits"]["hits"]]}


@router.post("/strokes/{drawing}", status_code=201)
async def add_strokes(drawing: str, body: dict[str, list[list[int]]], cql: StrokesCql) -> dict[str, int]:
    await cql.execute(
        "CREATE TABLE IF NOT EXISTS strokes (drawing text, seq int, x int, y int, PRIMARY KEY (drawing, seq))"
    )
    insert = await cql.prepare("INSERT INTO strokes (drawing, seq, x, y) VALUES (?, ?, ?, ?)")
    for seq, (x, y) in enumerate(body["points"]):
        await cql.execute(insert, (drawing, seq, x, y))
    return {"stored": len(body["points"])}


@router.get("/strokes/{drawing}")
async def get_strokes(drawing: str, cql: StrokesCql) -> dict[str, Any]:
    rows = await cql.execute("SELECT seq, x, y FROM strokes WHERE drawing = %s", [drawing], consistency="ONE")
    return {"points": [[row["x"], row["y"]] for row in rows], "keyspace": cql.keyspace}


@router.post("/twins", status_code=201)
async def add_twin(body: dict[str, Any], vectors: VectorsQdrant) -> dict[str, str]:
    if not await vectors.collection_exists(COLLECTION):
        await vectors.create_collection(
            COLLECTION, vectors_config=models.VectorParams(size=4, distance=models.Distance.COSINE)
        )
    point = str(uuid.uuid4())
    await vectors.upsert(
        COLLECTION, points=[models.PointStruct(id=point, vector=body["vector"], payload={"name": body["name"]})]
    )
    return {"id": point}


@router.post("/twins/nearest")
async def nearest_twin(body: dict[str, list[float]], vectors: VectorsQdrant) -> dict[str, Any]:
    found = await vectors.query_points(COLLECTION, query=body["vector"], limit=1)
    best = found.points[0]
    return {"name": (best.payload or {}).get("name"), "score": best.score}
`,
  );
  const ruff = spawnSync("uvx", ["ruff", "check", "services/api/gen"], { cwd: root, encoding: "utf8" });
  if (ruff.error) log("ruff skipped: uvx not found");
  else check("the generated Python passes ruff", ruff.status === 0, ruff.stdout + ruff.stderr);

  // A first run builds images and may return while still starting: follow it with status.
  let run = (await call("run")) as { phase: string; message?: string };
  for (let i = 0; i < 120 && run.phase === "starting"; i++) {
    await wait(5000);
    run = (await call("status")) as { phase: string; message?: string };
  }
  check("the system runs", run.phase === "running", JSON.stringify(run).slice(0, 1500));

  // Readiness checks probe all three every few seconds: they must not show as traffic.
  await wait(15_000);
  const idle = await Promise.all(STORES.map(traffic));
  check("an idle system shows no traffic to search, strokes or vectors (health checks are not traffic)", idle.every((n) => n === 0), idle.join(","));

  const drawn = await json("/drawings", { title: "a mango on a bicycle" });
  check("POST /drawings indexes a document", drawn.status === 201 && typeof drawn.body.id === "string", JSON.stringify(drawn));
  const found = await json(`/drawings/search?q=${encodeURIComponent("mangoe")}`);
  check("a fuzzy search for a misspelt word finds it", JSON.stringify(found.body.titles) === '["a mango on a bicycle"]', JSON.stringify(found));

  const points = [[3, 4], [5, 9], [8, 2], [13, 1]];
  const stored = await json("/strokes/d1", { points });
  check("POST /strokes stores points in Cassandra", stored.status === 201 && stored.body.stored === 4, JSON.stringify(stored));
  const strokes = await json("/strokes/d1");
  check("GET /strokes reads them back in order, from api's own keyspace", JSON.stringify(strokes.body) === JSON.stringify({ points, keyspace: "api" }), JSON.stringify(strokes));
  const inCassandra = sh(["exec", "-T", "strokes", "cqlsh", "-e", "SELECT count(*) FROM api.strokes"]);
  check("the rows are in api.strokes", /\b4\b/.test(inCassandra.stdout), inCassandra.stdout + inCassandra.stderr);

  await json("/twins", { name: "cat", vector: [0.9, 0.1, 0, 0] });
  await json("/twins", { name: "bicycle", vector: [0, 0, 0.8, 0.6] });
  const twin = await json("/twins/nearest", { vector: [0.1, 0, 0.7, 0.7] });
  check("the nearest vector wins", twin.body.name === "bicycle" && Number(twin.body.score) > 0.9, JSON.stringify(twin));

  for (const store of STORES) {
    let seen = 0;
    for (let i = 0; i < 20 && !seen; i++) {
      await fetch(`${base}/drawings/search?q=mango`);
      await fetch(`${base}/strokes/d1`);
      await fetch(`${base}/twins/nearest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ vector: [1, 0, 0, 0] }) });
      await wait(1500);
      seen = await traffic(store);
    }
    check(`the live view shows api's calls on api → ${store}`, seen > 0, String(seen));
  }

  const gaugesOf = async (block: string) =>
    JSON.stringify(((await call("get_live_metrics", { block })) as { nodes?: { id: string; gauges?: unknown }[] }).nodes?.find((n) => n.id === block)?.gauges ?? []);
  let search = "";
  let vectors = "";
  for (let i = 0; i < 20 && !(search.includes("Cluster health") && search.includes("Heap") && vectors.includes('"Points":"2"') && vectors.includes("Memory")); i++) {
    await wait(2000);
    [search, vectors] = await Promise.all([gaugesOf("search"), gaugesOf("vectors")]);
  }
  check("the live view shows search's cluster health and heap", search.includes("Cluster health") && search.includes("Heap"), search);
  check("the live view shows vectors's points (the 2 stored) and memory", vectors.includes('"Points":"2"') && vectors.includes("Memory"), vectors);
  log("gauges", search, vectors);
} catch (e) {
  fails.push(String(e));
  log("ERROR", String(e));
  log(sh(["ps", "-a"]).stdout);
  log(sh(["logs", "--tail", "40", "api", ...STORES]).stdout);
} finally {
  try {
    await call("stop");
  } catch (e) {
    log("stop failed", String(e));
  }
  await client.close();
  spawnSync("docker", ["compose", "down", "-v", "--remove-orphans"], { cwd: root, stdio: "ignore" });
  rmSync(root, { recursive: true, force: true });
  log(fails.length ? `FAILED: ${fails.join("; ")}` : "ALL OK");
  process.exitCode = fails.length ? 1 : 0;
}
