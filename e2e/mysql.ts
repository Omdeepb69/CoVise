/**
 * MySQL end to end, built the way a person would: blocks added through the MCP tools, the
 * generated scaffold left as it is. The API's items routes and its migrations run on MySQL, the
 * rows land in the service's own MySQL database, the live view shows the queries, and the design
 * review refuses a PostgreSQL-only feature. Run with: npm run e2e:mysql
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PORT = 18185;
const base = `http://localhost:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "covise-mysql-"));
const client = new Client({ name: "covise-e2e-mysql", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("packages/mcp/dist/covise-mcp.mjs"), "--root", root], stderr: "ignore" }));
const call = async (name: string, args: Record<string, unknown> = {}, expectError = false) => {
  const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 1_800_000 })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content[0]?.text ?? "";
  if (!!r.isError !== expectError) throw new Error(`${name} ${expectError ? "should have failed" : "failed"}: ${text}`);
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

try {
  await call("add_block", { type: "nginx", id: "gateway", config: { hostPort: PORT } });
  await call("add_block", { type: "fastapi-service", id: "api" });
  await call("add_block", { type: "mysql", id: "db" });
  await call("connect", { from: "gateway", to: "api" });
  await call("connect", { from: "api", to: "db" });

  // A PostgreSQL-only feature is refused before anything runs.
  await call("configure", { block: "api", key: "idempotencyKeys", value: true });
  const refused = (await call("lint")) as { code: string; severity: string; message: string }[];
  check("the design review refuses idempotency keys on MySQL", refused.some((d) => d.code === "needs-postgres" && d.severity === "error"), JSON.stringify(refused));
  await call("configure", { block: "api", key: "idempotencyKeys", value: false });

  await call("generate");
  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  check("api connects with the MySQL driver", compose.includes("DB_URL: mysql+aiomysql://app:${DB_PASSWORD:-app-dev-password}@db:3306/app?charset=utf8mb4"), "");
  const reqs = readFileSync(join(root, "services/api/gen/requirements.txt"), "utf8");
  check("api installs aiomysql, not asyncpg", reqs.includes("aiomysql") && !reqs.includes("asyncpg"), reqs);
  // A first run builds images and may return while still starting: follow it with status.
  let run = (await call("run")) as { phase: string; message?: string };
  for (let i = 0; i < 120 && run.phase === "starting"; i++) {
    await wait(5000);
    run = (await call("status")) as { phase: string; message?: string };
  }
  check("the system runs", run.phase === "running", JSON.stringify(run).slice(0, 1500));

  const created = await fetch(`${base}/items`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "from mysql" }) });
  const item = (await created.json()) as { id: number; name: string };
  check("POST /items creates a row", created.status === 201 && item.name === "from mysql", `${created.status} ${JSON.stringify(item)}`);
  const read = await fetch(`${base}/items/${item.id}`);
  check("GET /items/{id} reads it back", read.ok && ((await read.json()) as { name: string }).name === "from mysql", String(read.status));
  const rows = sh(["exec", "-T", "db", "mysql", "-uapp", "-papp-dev-password", "-N", "-e", "SELECT name FROM api.items"]);
  check("the row is in api's own MySQL database", rows.stdout.trim() === "from mysql", rows.stdout + rows.stderr);
  const version = sh(["exec", "-T", "db", "mysql", "-uapp", "-papp-dev-password", "-N", "-e", "SELECT version_num FROM api.alembic_version"]);
  check("migrations ran on MySQL", /\S/.test(version.stdout), version.stdout + version.stderr);

  let seen = false;
  for (let i = 0; i < 20 && !seen; i++) {
    for (let j = 0; j < 5; j++) await fetch(`${base}/items/${item.id}`);
    await wait(1500);
    const m = (await call("get_live_metrics", { block: "db" })) as { connections?: { from: string; to: string; count?: number }[] };
    seen = !!m.connections?.some((c) => c.from === "api" && c.to === "db" && (c.count ?? 0) > 0);
  }
  check("the live view shows api's queries on the api → db connection", seen, "");
  // The database's own gauges, scraped by the collector.
  let gauges = "";
  for (let i = 0; i < 20 && !(gauges.includes("Connections") && gauges.includes("Buffer pool hits")); i++) {
    for (let j = 0; j < 5; j++) await fetch(`${base}/items/${item.id}`); // reads the database
    await wait(2000);
    gauges = JSON.stringify(((await call("get_live_metrics", { block: "db" })) as { nodes?: { id: string; gauges?: unknown }[] }).nodes?.find((n) => n.id === "db")?.gauges ?? []);
  }
  check("the live view shows db's connections and buffer pool hits", gauges.includes("Connections") && gauges.includes("Buffer pool hits"), gauges);
  log("gauges", gauges);
} catch (e) {
  fails.push(String(e));
  log("ERROR", String(e));
  log(sh(["ps", "-a"]).stdout);
  log(sh(["logs", "--tail", "40", "db", "api-migrate", "api"]).stdout);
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
