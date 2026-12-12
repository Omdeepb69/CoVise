/**
 * PgBouncer end to end: the tutorial's shortlinks system with a pooler named db in front of the
 * Postgres block pg, so the tutorial code runs unchanged. Migrations, the API and the worker
 * go through it; under load, PgBouncer's clients share its small pool of database connections.
 * Run with: npm run e2e:pooler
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

const root = mkdtempSync(join(tmpdir(), "covise-pooler-"));
cpSync(resolve("examples/shortlinks"), root, { recursive: true, filter: (p) => !p.includes(".ruff_cache") && !p.endsWith("docker-compose.yml") && !p.includes("/infra") });
let y = readFileSync(join(root, "system.yaml"), "utf8");
y = y
  .replace("name: shortlinks", "name: pooler-sl")
  .replace("hostPort: 8080", "hostPort: 18182\n      rateLimitRps: 2000\n      rateLimitBurst: 2000")
  .replace("managementHostPort: 15673", "managementHostPort: 15698")
  .replace("  db:\n    type: postgres\n", "  db:\n    type: pgbouncer\n    config:\n      poolSize: 8\n  pg:\n    type: postgres\n")
  .replace("  - from: worker\n    to: db\n", "  - from: worker\n    to: db\n  - from: db\n    to: pg\n")
  .replace("  db: { x: 740, y: 200 }", "  db: { x: 740, y: 200 }\n  pg: { x: 1100, y: 200 }");
writeFileSync(join(root, "system.yaml"), y);
const client = new Client({ name: "pooler", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("packages/mcp/dist/covise-mcp.mjs"), "--root", root], stderr: "ignore" }));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 1_800_000 })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content[0]?.text ?? "";
  if (r.isError) throw new Error(`${name}: ${text}`);
  try { return JSON.parse(text); } catch { return text; }
};
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sh = (args: string[]) => spawnSync("docker", ["compose", ...args], { cwd: root, encoding: "utf8" });
const fails: string[] = [];
const check = (name: string, ok: boolean, detail = "") => { log(ok ? "ok  " : "FAIL", name, ok ? "" : detail); if (!ok) fails.push(name); };
try {
  const lint = await call("lint");
  log("lint", JSON.stringify(lint).slice(0, 400));
  log("generate", JSON.stringify(await call("generate")).slice(0, 300));
  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  check("api reaches the database through the pooler", compose.includes("postgresql+asyncpg://app:${PG_PASSWORD:-app-dev-password}@db:6432/app"), compose.slice(0, 300));
  const run = await runUntilUp(call);
  check("the system runs", run.phase === "running", JSON.stringify(run).slice(0, 1500));
  const created = (await (await fetch("http://localhost:18182/links", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://example.com/hello" }) })).json()) as { code: string };
  check("create a link through the pooler", !!created.code, JSON.stringify(created));
  const r = await fetch(`http://localhost:18182/${created.code}`, { redirect: "manual" });
  check("redirect", r.status === 302, String(r.status));
  await new Promise((s) => setTimeout(s, 3000));
  const stats = (await (await fetch(`http://localhost:18182/links/${created.code}`)).json()) as { clicks: number };
  check("the worker counted the click through the pooler", stats.clicks === 1, JSON.stringify(stats));
  writeFileSync(join(root, "load.yaml"), `target: gateway\nrequests:\n  - { method: GET, path: /${created.code}, weight: 8 }\n  - { method: GET, path: /links/${created.code}, weight: 1 }\n  - { method: POST, path: /links, body: { url: "https://example.com/new" }, weight: 1 }\n`);
  await call("load_test", { rps: 150, seconds: 25 });
  let st: any;
  for (;;) {
    await new Promise((s) => setTimeout(s, 5000));
    st = await call("load_status");
    if (typeof st === "object" && st.state !== "running") break;
  }
  const report = typeof st === "string" ? st : (st.report ?? JSON.stringify(st));
  log("LOAD\n" + report.split("\n").slice(0, 12).join("\n"));
  check("150 req/s through the pooler without errors", /\b0\.0%/.test(report) && !/FAIL|failed \(/.test(report), report.slice(0, 400));
  // PgBouncer's own view: how many clients, and how many database connections they share.
  const pools = sh(["exec", "-T", "-e", "PGPASSWORD=app-dev-password", "db", "psql", "-h", "127.0.0.1", "-p", "6432", "-U", "app", "pgbouncer", "-tAF,", "-c", "SHOW POOLS"]);
  const row = pools.stdout.split("\n").find((l) => l.startsWith("app,"))?.split(",") ?? [];
  const clients = Number(row[2]) + Number(row[3]);
  const servers = Number(row[6]) + Number(row[9]) + Number(row[10]) + Number(row[11]) + Number(row[12]);
  log(`pool: ${clients} client connections share ${servers} database connections (${row[15]} mode)`);
  check("PgBouncer multiplexes: more client connections than database connections, at most its pool of 8", clients > servers && servers > 0 && servers <= 8, pools.stdout + pools.stderr);
  check("in transaction mode", row[15] === "transaction", String(row[15]));
} catch (e) {
  fails.push(String(e));
  log("ERROR", String(e));
  log(sh(["ps", "-a"]).stdout);
  log(sh(["logs", "--tail", "30", "db", "api-migrate", "worker-migrate"]).stdout);
} finally {
  try { await call("stop"); } catch (e) { log("stop failed", String(e)); }
  await client.close();
  spawnSync("docker", ["compose", "-p", "pooler-sl", "down", "-v", "--remove-orphans"], { cwd: root, stdio: "ignore" });
  rmSync(root, { recursive: true, force: true });
  log(fails.length ? `FAILED: ${fails.join("; ")}` : "ALL OK");
  process.exitCode = fails.length ? 1 : 0;
}
