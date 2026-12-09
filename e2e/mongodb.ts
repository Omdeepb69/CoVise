/**
 * MongoDB end to end: a service built through the MCP tools, with two routes written the way a
 * person would, using the generated DocsDb dependency. Documents land in the service's own
 * database, the live view shows the queries on the api → docs connection, and health checks
 * are not counted as traffic. Run with: npm run e2e:mongodb
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PORT = 18186;
const base = `http://localhost:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "covise-mongodb-"));
const client = new Client({ name: "covise-e2e-mongodb", version: "0" });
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
const traffic = async () => {
  const m = (await call("get_live_metrics", { block: "docs" })) as { connections?: { from: string; to: string; count?: number }[] };
  return m.connections?.find((c) => c.from === "api" && c.to === "docs")?.count ?? 0;
};

try {
  await call("add_block", { type: "nginx", id: "gateway", config: { hostPort: PORT } });
  await call("add_block", { type: "fastapi-service", id: "api" });
  await call("add_block", { type: "mongodb", id: "docs" });
  await call("connect", { from: "gateway", to: "api" });
  await call("connect", { from: "api", to: "docs" });
  const lint = (await call("lint")) as { severity: string }[];
  check("the design has no errors", !lint.some((d) => d.severity === "error"), JSON.stringify(lint));
  await call("generate");
  const deps = readFileSync(join(root, "services/api/gen/deps.py"), "utf8");
  check("gen/deps.py offers DocsDb", deps.includes("DocsDb = Annotated[AsyncDatabase"), deps);
  appendFileSync(
    join(root, "services/api/app/routes.py"),
    `

from typing import Any

from bson import ObjectId
from fastapi import HTTPException

from gen.deps import DocsDb


@router.post("/notes", status_code=201)
async def add_note(body: dict[str, Any], docs: DocsDb) -> dict[str, str]:
    result = await docs["notes"].insert_one(dict(body))
    return {"id": str(result.inserted_id)}


@router.get("/notes/{note_id}")
async def get_note(note_id: str, docs: DocsDb) -> dict[str, Any]:
    note = await docs["notes"].find_one({"_id": ObjectId(note_id)})
    if note is None:
        raise HTTPException(404, "Unknown note")
    note["id"] = str(note.pop("_id"))
    return note
`,
  );
  // A first run builds images and may return while still starting: follow it with status.
  let run = (await call("run")) as { phase: string; message?: string };
  for (let i = 0; i < 120 && run.phase === "starting"; i++) {
    await wait(5000);
    run = (await call("status")) as { phase: string; message?: string };
  }
  check("the system runs", run.phase === "running", JSON.stringify(run).slice(0, 1500));

  // Health checks ping MongoDB every few seconds: they must not show as traffic.
  await wait(12_000);
  check("an idle system shows no traffic on api → docs (health checks are not traffic)", (await traffic()) === 0, String(await traffic()));

  const created = await fetch(`${base}/notes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "hello", tags: ["a", "b"] }) });
  const { id } = (await created.json()) as { id: string };
  check("POST /notes stores a document", created.status === 201 && /^[0-9a-f]{24}$/.test(id), `${created.status} ${id}`);
  const read = (await (await fetch(`${base}/notes/${id}`)).json()) as { title?: string; tags?: string[] };
  check("GET /notes/{id} reads it back, nested fields included", read.title === "hello" && read.tags?.join() === "a,b", JSON.stringify(read));
  const stored = sh(["exec", "-T", "docs", "mongosh", "--quiet", "-u", "app", "-p", "app-dev-password", "--authenticationDatabase", "admin", "--eval", "db.getSiblingDB('api').notes.countDocuments()"]);
  check("the document is in api's own database", stored.stdout.trim() === "1", stored.stdout + stored.stderr);

  let seen = 0;
  for (let i = 0; i < 20 && !seen; i++) {
    for (let j = 0; j < 5; j++) await fetch(`${base}/notes/${id}`);
    await wait(1500);
    seen = await traffic();
  }
  check("the live view shows api's queries on api → docs", seen > 0, String(seen));
  // The database's own gauges, scraped by the collector.
  let gauges = "";
  for (let i = 0; i < 20 && !(gauges.includes("Connections") && gauges.includes("Cache hits")); i++) {
    for (let j = 0; j < 5; j++) await fetch(`${base}/notes/${id}`); // reads the database
    await wait(2000);
    gauges = JSON.stringify(((await call("get_live_metrics", { block: "docs" })) as { nodes?: { id: string; gauges?: unknown }[] }).nodes?.find((n) => n.id === "docs")?.gauges ?? []);
  }
  check("the live view shows docs's connections and cache hits", gauges.includes("Connections") && gauges.includes("Cache hits"), gauges);
  log("gauges", gauges);
} catch (e) {
  fails.push(String(e));
  log("ERROR", String(e));
  log(sh(["ps", "-a"]).stdout);
  log(sh(["logs", "--tail", "40", "docs", "api"]).stdout);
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
