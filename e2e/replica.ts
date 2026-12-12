/**
 * A PostgreSQL read replica end to end: the tutorial's shortlinks system, where the stats route
 * reads from a streaming replica. Checks the replica copies the primary and refuses writes, that
 * migrations still go to the primary, the live view's replication lag, and, with a replication
 * delay, a stale read that catches up. Run with: npm run e2e:replica
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";


/** Run, and follow a first run that is still building images until it is up. */
async function runUntilUp(call: (name: string) => Promise<any>): Promise<{ phase: string; message?: string }> {
  let run = (await call("run")) as { phase: string; message?: string };
  for (let i = 0; i < 120 && run.phase === "starting"; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    run = (await call("status")) as { phase: string; message?: string };
  }
  return run;
}

const PORT = 18184;
const base = `http://localhost:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "covise-replica-"));
cpSync(resolve("examples/shortlinks"), root, { recursive: true, filter: (p) => !p.includes(".ruff_cache") && !p.endsWith("docker-compose.yml") && !p.includes("/infra") });
let y = readFileSync(join(root, "system.yaml"), "utf8");
y = y
  .replace("name: shortlinks", "name: replica-sl")
  .replace("hostPort: 8080", `hostPort: ${PORT}`)
  .replace("managementHostPort: 15673", "managementHostPort: 15696")
  .replace("  db:\n    type: postgres\n", "  db:\n    type: postgres\n  replica:\n    type: postgres-replica\n")
  .replace("  - from: worker\n    to: db\n", "  - from: worker\n    to: db\n  - from: replica\n    to: db\n  - from: api\n    to: replica\n")
  .replace("  db: { x: 740, y: 200 }", "  db: { x: 740, y: 200 }\n  replica: { x: 1100, y: 120 }");
writeFileSync(join(root, "system.yaml"), y);
// Statistics may be a moment stale: read them from the replica.
const routes = join(root, "services/api/app/routes.py");
writeFileSync(
  routes,
  readFileSync(routes, "utf8")
    .replace("from gen.deps import CacheRedis, DbSession", "from gen.deps import CacheRedis, DbSession, ReplicaSession")
    .replace("async def link_stats(code: str, session: DbSession)", "async def link_stats(code: str, session: ReplicaSession)"),
);

const client = new Client({ name: "covise-e2e-replica", version: "0" });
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
const psql = (service: string, sql: string) => sh(["exec", "-T", service, "psql", "-U", "app", "-d", "app", "-tAc", sql]);
const fails: string[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  log(ok ? "ok  " : "FAIL", name, ok ? "" : detail);
  if (!ok) fails.push(name);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const create = async () => ((await (await fetch(`${base}/links`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://example.com/hello" }) })).json()) as { code: string }).code;

try {
  const lint = (await call("lint")) as { code: string; severity: string }[];
  check("the design has no errors or warnings about the replica", !lint.some((d) => d.code.startsWith("replica")), JSON.stringify(lint));
  await call("generate");
  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  check("api reads from the replica with the primary's credentials", compose.includes("REPLICA_URL: postgresql+asyncpg://app:${DB_PASSWORD:-app-dev-password}@replica:5432/app"), "");
  check("migrations still go to the primary only", /api-migrate:[\s\S]*?DB_URL: postgresql\+asyncpg:\/\/app:\$\{DB_PASSWORD:-app-dev-password\}@db:5432\/app/.test(compose) && !/api-migrate:[\s\S]*?REPLICA_URL[\s\S]*?\n  api:/.test(compose), "");
  const run = await runUntilUp(call);
  check("the system runs", run.phase === "running", JSON.stringify(run).slice(0, 1500));

  check("the replica is a hot standby", psql("replica", "SELECT pg_is_in_recovery()").stdout.trim() === "t", psql("replica", "SELECT pg_is_in_recovery()").stderr);
  const write = psql("replica", "CREATE TABLE nope (id int)");
  check("the replica refuses writes", write.status !== 0 && /read-only/.test(write.stderr), write.stderr);
  const streaming = psql("db", "SELECT count(*) FROM pg_stat_replication WHERE state = 'streaming'").stdout.trim();
  check("the primary streams to one replica", streaming === "1", streaming);

  const code = await create();
  await fetch(`${base}/${code}`, { redirect: "manual" });
  let stats: { clicks?: number } = {};
  for (let i = 0; i < 20 && stats.clicks !== 1; i++) {
    await wait(500);
    const r = await fetch(`${base}/links/${code}`);
    if (r.ok) stats = (await r.json()) as { clicks: number };
  }
  check("stats read from the replica see the link and the worker's click", stats.clicks === 1, JSON.stringify(stats));

  // The live view: replication lag on the replica, read from the primary's metrics.
  let gauge: string | undefined;
  for (let i = 0; i < 30 && !gauge; i++) {
    // Writes keep the replication statistics moving.
    for (let j = 0; j < 5; j++) await fetch(`${base}/${code}`, { redirect: "manual" });
    await wait(2000);
    const m = JSON.stringify(await call("get_live_metrics", { block: "replica" }));
    gauge = /Replication lag/.test(m) ? m.match(/Replication lag[^}]*/)?.[0] : undefined;
  }
  check("the live view shows the replica's replication lag", !!gauge, JSON.stringify(await call("get_live_metrics", { block: "db" })).slice(0, 1500));
  log("gauge", gauge);

  // A replication delay makes stale reads visible: the stats route 404s until the replica catches up.
  await call("configure", { block: "replica", key: "delaySeconds", value: 4 });
  await call("generate");
  log("apply", JSON.stringify(await call("run")).slice(0, 200));
  const late = await create();
  const first = await fetch(`${base}/links/${late}`);
  check("with a 4 s delay, a link just created is not on the replica yet (a stale read)", first.status === 404, String(first.status));
  let caught = 0;
  const started = Date.now();
  while (Date.now() - started < 20_000) {
    if ((await fetch(`${base}/links/${late}`)).ok) {
      caught = Date.now() - started;
      break;
    }
    await wait(250);
  }
  check("and it appears after about the delay", caught >= 2500 && caught <= 12_000, `${caught} ms`);
  log(`the replica caught up after ${caught} ms`);
} catch (e) {
  fails.push(String(e));
  log("ERROR", String(e));
  log(sh(["ps", "-a"]).stdout);
  log(sh(["logs", "--tail", "40", "replica", "db"]).stdout);
} finally {
  try {
    await call("stop");
  } catch (e) {
    log("stop failed", String(e));
  }
  await client.close();
  spawnSync("docker", ["compose", "-p", "replica-sl", "down", "-v", "--remove-orphans"], { cwd: root, stdio: "ignore" });
  rmSync(root, { recursive: true, force: true });
  log(fails.length ? `FAILED: ${fails.join("; ")}` : "ALL OK");
  process.exitCode = fails.length ? 1 : 0;
}
