/**
 * Load generation and benchmarks against a real stack, through the standalone MCP server.
 * The system has a capacity known in advance: one api process whose route holds a database
 * connection for 100 ms, with two connections in the pool, so about 20 requests per second.
 * The benchmark must find it, name the database, and leave nothing running when stopped,
 * cancelled or abandoned. Run with: npm run e2e:load.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LOAD_LABEL, LoadRunner } from "@covise/load";

const BIN = resolve("packages/mcp/dist/covise-mcp.mjs");

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

class Agent {
  private client = new Client({ name: "covise-e2e-load", version: "0" });
  stderr = "";
  constructor(private readonly root: string) {}
  async connect(): Promise<void> {
    const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, "--root", this.root], stderr: "pipe" });
    transport.stderr?.on("data", (c: Buffer) => (this.stderr += c.toString()));
    await this.client.connect(transport);
  }
  async call(name: string, args: Record<string, unknown> = {}, expectError = false): Promise<any> {
    const r = (await this.client.callTool({ name, arguments: args }, undefined, { timeout: 900_000 })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0]?.text ?? "";
    if (!!r.isError !== expectError) throw new Error(`${name} ${expectError ? "should have failed" : "failed"}: ${text}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  close(): Promise<void> {
    return this.client.close();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(2000);
  }
}

const SLOW_ROUTE = `

from sqlalchemy import text  # noqa: E402

from gen.deps import DbSession  # noqa: E402


@router.get("/slow")
async def slow(session: DbSession) -> dict[str, bool]:
    """Holds a database connection for 100 ms: with two connections, about 20 requests per second."""
    await session.execute(text("SELECT pg_sleep(0.1)"))
    return {"ok": True}
`;

async function main(): Promise<void> {
  assert(existsSync(BIN), "build the server first: npm run build -w @covise/mcp");
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "covise-load-e2e-"));
  // This project's generator only: other projects' load is none of this test's business.
  const generators = () => spawnSync("docker", ["ps", "-aq", "--filter", `label=${LOAD_LABEL}=${new LoadRunner(root).name}`], { encoding: "utf8" }).stdout.trim();
  const results: string[] = [];
  let agent = new Agent(root);
  const check = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
      results.push(`  ok    ${name}`);
    } catch (error) {
      results.push(`  FAIL  ${name}: ${(error as Error).message}`);
    }
    console.log(results.at(-1));
  };

  try {
    await agent.connect();
    await check("a system with a known capacity: one process, a 100 ms query, two pooled connections", async () => {
      await agent.call("add_block", { type: "fastapi-service", id: "api", config: { replicas: 1, processes: 1 } });
      await agent.call("add_block", { type: "postgres", id: "db" });
      await agent.call("connect", { from: "api", to: "db" });
      await agent.call("configure", { from: "api", to: "db", key: "poolSize", value: 1 });
      // A gateway in front with a low per-client limit, for the estimate to name.
      await agent.call("add_block", { type: "nginx", id: "gateway", config: { hostPort: 18098, rateLimitRps: 8 } });
      await agent.call("connect", { from: "gateway", to: "api" });
      await agent.call("configure", { from: "gateway", to: "api", key: "path", value: "/api" });
      await agent.call("configure", { from: "gateway", to: "api", key: "stripPrefix", value: true });
      assert((await agent.call("generate")).generated === true, "generate failed");
      writeFileSync(join(root, "services/api/app/routes.py"), readFileSync(join(root, "services/api/app/routes.py"), "utf8") + SLOW_ROUTE);
      writeFileSync(join(root, "load.yaml"), "target: api\nrequests:\n  - GET /slow\n");
      const run = await agent.call("run", { wait_seconds: 600 });
      assert(run.phase === "running", JSON.stringify(run));
    });

    await check("the design predicts about 20 requests per second, from its pool and the measured route time", async () => {
      const e = await agent.call("estimate_capacity", { expected_rps: 30 });
      console.log(e.report.split("\n").slice(0, 8).map((l: string) => `        ${l}`).join("\n"));
      assert(e.predicted_rps >= 15 && e.predicted_rps <= 25, `predicted ${e.predicted_rps}/s`);
      assert(e.limited_by.kind === "pool" && e.limited_by.where === "api → db", JSON.stringify(e.limited_by));
      assert(/^2 connections \(1 × 1 × pool 1 \+ overflow 1\)/.test(e.limited_by.formula), e.limited_by.formula);
      assert(e.at_expected_rate[0].where === "api → db" && e.at_expected_rate[0].utilization > 1, JSON.stringify(e.at_expected_rate));
    });

    await check("benchmark finds the capacity (about 20 requests per second) and names the database", async () => {
      const started = await agent.call("benchmark", { p95_ms: 500, start_rps: 5, max_rps: 200 });
      assert(started.mix.requests.join() === "GET /slow" && started.mix.from === "load.yaml", JSON.stringify(started.mix));
      const done = await until(
        "the benchmark",
        async () => {
          const s = await agent.call("load_status");
          return s.state === "running" ? undefined : s;
        },
        600_000,
      );
      console.log(done.report.split("\n").map((l: string) => `        ${l}`).join("\n"));
      assert(done.state === "done" && done.outcome === "found-limit", `${done.state} ${done.outcome}`);
      assert(done.sustained_rps >= 12 && done.sustained_rps <= 26, `sustained ${done.sustained_rps}/s, expected about 20`);
      assert(/latency|throughput/.test(JSON.stringify(done.steps.at(-1)?.verdict) + done.report), "the breaking step does not name latency or throughput");
      assert(/\bdb\b/.test(done.report.split("Steps (")[0]!), "the report does not point at the database");
      assert(done.predicted_rps >= 15 && done.predicted_rps <= 25 && done.prediction_agrees === true, `predicted ${done.predicted_rps}, agrees ${done.prediction_agrees}`);
      const saved = readdirSync(join(root, ".covise", "benchmarks")).filter((f) => f.endsWith("-benchmark.json"));
      assert(saved.length === 1, `saved results: ${saved.join(", ")}`);
    });

    await check("through the gateway, the estimate names its per-client rate limit", async () => {
      writeFileSync(join(root, "load.yaml"), "target: gateway\nrequests:\n  - GET /api/slow\n");
      const e = await agent.call("estimate_capacity");
      assert(e.predicted_rps === 8 && e.limited_by.kind === "rate-limit" && e.limited_by.where === "gateway", JSON.stringify(e.limited_by));
      writeFileSync(join(root, "load.yaml"), "target: api\nrequests:\n  - GET /slow\n");
    });

    await check("a load test below the capacity holds", async () => {
      await agent.call("load_test", { rps: 10, seconds: 15 });
      const s = await until("the load test", async () => {
        const x = await agent.call("load_status");
        return x.state === "running" ? undefined : x;
      }, 120_000);
      assert(s.state === "done" && s.steps[0].verdict === "ok", JSON.stringify(s.steps));
    });

    await check("the generator goes when the MCP server exits mid-test", async () => {
      await agent.call("load_test", { rps: 10, seconds: 120 });
      await until("the generator to start", () => (generators() ? true : undefined), 30_000);
      await agent.close();
      await until("the generator to go", () => (generators() ? undefined : true), 30_000);
      agent = new Agent(root);
      await agent.connect();
    });

    await check("two agents on one system: the second cannot start load while the first runs, and can stop it", async () => {
      await agent.call("load_test", { rps: 10, seconds: 120 });
      await until("the generator to start", () => (generators() ? true : undefined), 30_000);
      const other = new Agent(root);
      await other.connect();
      try {
        const refused = await other.call("load_test", { rps: 10, seconds: 30 }, true);
        assert(/already running for this system, started by another tool/.test(refused), refused);
        assert(generators(), "the first agent's generator is gone");
        const stopped = await other.call("stop_load");
        assert(stopped.stopped === true && /another tool/.test(stopped.started_by), JSON.stringify(stopped));
        assert(!generators(), `generator left: ${generators()}`);
      } finally {
        await other.close();
      }
      const s = await until("the first agent's load to end", async () => {
        const x = await agent.call("load_status");
        return x.state === "running" ? undefined : x;
      }, 30_000);
      assert(s.state === "cancelled", `state ${s.state}: ${s.error ?? ""}`);
      assert(/stopped from outside/.test(s.report), s.report);
    });

    await check("stopping the system mid-test cancels the load and removes everything", async () => {
      await agent.call("load_test", { rps: 10, seconds: 120 });
      await until("the generator to start", () => (generators() ? true : undefined), 30_000);
      await sleep(3000);
      await agent.call("stop");
      assert(!generators(), `generator left: ${generators()}`);
      const ps = spawnSync("docker", ["compose", "ps", "-aq"], { cwd: root, encoding: "utf8" }).stdout.trim();
      assert(ps === "", `containers left: ${ps}`);
      const s = await until("the load test to end", async () => {
        const x = await agent.call("load_status");
        return x.state === "running" ? undefined : x;
      }, 30_000);
      assert(s.state === "cancelled", `state ${s.state}: ${s.error ?? ""}`);
    });
  } finally {
    await agent.close().catch(() => undefined);
    const left = generators();
    if (left) spawnSync("docker", ["rm", "-f", ...left.split("\n")], { stdio: "ignore" });
    spawnSync("docker", ["compose", "down", "-v", "--remove-orphans"], { cwd: root, stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  }
  const failed = results.filter((r) => r.includes("FAIL")).length;
  console.log(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  if (failed) {
    console.log(agent.stderr.split("\n").slice(-30).join("\n"));
    process.exit(1);
  }
}

await main();
