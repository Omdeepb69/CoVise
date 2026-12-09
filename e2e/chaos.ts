/**
 * Chaos testing against a real stack, through the standalone MCP server: every fault has an effect
 * that can be predicted and measured, reverts on time or on request, and leaves nothing behind when
 * the stack stops or the tool that injected it exits (even when killed). Run with: npm run e2e:chaos.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CHAOS_LABEL, ChaosRunner } from "@covise/chaos";

const BIN = resolve("packages/mcp/dist/covise-mcp.mjs");
const PORT = 18096;

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

class Agent {
  private client = new Client({ name: "covise-e2e-chaos", version: "0" });
  private transport?: StdioClientTransport;
  stderr = "";
  constructor(private readonly root: string) {}
  async connect(): Promise<void> {
    this.transport = new StdioClientTransport({ command: process.execPath, args: [BIN, "--root", this.root], stderr: "pipe" });
    this.transport.stderr?.on("data", (c: Buffer) => (this.stderr += c.toString()));
    await this.client.connect(this.transport);
  }
  get pid(): number | null | undefined {
    return this.transport?.pid;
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
    await sleep(1000);
  }
}

const sh = (args: string[], cwd?: string) => spawnSync(args[0]!, args.slice(1), { cwd, encoding: "utf8" });

async function main(): Promise<void> {
  assert(existsSync(BIN), "build the server first: npm run build -w @covise/mcp");
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "covise-chaos-e2e-"));
  const chaosName = new ChaosRunner(root).name;
  const helpers = () => sh(["docker", "ps", "-aq", "--filter", `label=${CHAOS_LABEL}=${chaosName}`]).stdout.trim();
  const ids = (service: string) => sh(["docker", "compose", "ps", "-aq", service], root).stdout.trim().split("\n").filter(Boolean);
  const state = (id: string) => sh(["docker", "inspect", "-f", "{{.State.Status}}", id]).stdout.trim();
  const ip = (id: string) => sh(["docker", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", id]).stdout.trim();
  const stateFile = () => {
    try {
      return (JSON.parse(readFileSync(join(root, ".covise/chaos.json"), "utf8")) as { faults: unknown[] }).faults.length;
    } catch {
      return 0;
    }
  };
  /** Milliseconds to open a TCP connection from a container to another (a SYN and its answer: one round trip). */
  const connectMs = (from: string, to: string, port: number): number => {
    const r = sh(["docker", "exec", from, "python", "-c", `import socket,time\nt=time.time()\ntry:\n  socket.create_connection(("${ip(to)}",${port}),2).close();print(round((time.time()-t)*1000))\nexcept Exception:\n  print(-1)`]);
    return Number(r.stdout.trim());
  };
  /** Covise's traffic rule on a container's interface, if any. */
  const rule = (id: string) => state(id) === "running" && sh(["docker", "run", "--rm", "--pull", "never", "--network", `container:${id}`, "covise-netem:1", "tc qdisc show"]).stdout.includes("prio 1:");
  const get = async (path: string) => {
    try {
      const r = await fetch(`http://localhost:${PORT}${path}`, { signal: AbortSignal.timeout(4000) });
      return r.status;
    } catch {
      return 0;
    }
  };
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
    await check("a stack to break: a gateway, two api replicas, a database and a cache", async () => {
      await agent.call("add_block", { type: "nginx", id: "gateway", config: { hostPort: PORT, rateLimitEnabled: false } });
      await agent.call("add_block", { type: "fastapi-service", id: "api", config: { replicas: 2 } });
      await agent.call("add_block", { type: "postgres", id: "db" });
      await agent.call("add_block", { type: "redis", id: "cache" });
      await agent.call("connect", { from: "gateway", to: "api" });
      await agent.call("configure", { from: "gateway", to: "api", key: "path", value: "/api" });
      await agent.call("configure", { from: "gateway", to: "api", key: "stripPrefix", value: true });
      await agent.call("connect", { from: "api", to: "db" });
      await agent.call("connect", { from: "api", to: "cache" });
      // A mock third party behind a circuit breaker.
      await agent.call("add_block", { type: "external-api", id: "llm", config: { mockLatencyMs: 20 } });
      await agent.call("connect", { from: "api", to: "llm" });
      await agent.call("configure", { from: "api", to: "llm", key: "circuitBreaker", value: true });
      assert((await agent.call("generate")).generated === true, "generate failed");
      const run = await agent.call("run", { wait_seconds: 600 });
      assert(run.phase === "running", JSON.stringify(run));
      assert((await get("/api/items")) === 200, "GET /api/items does not answer 200 before any fault");
    });

    await check("latency on api → db slows that connection on every api replica, and nothing else", async () => {
      const [a1, a2] = ids("api");
      const [db] = ids("db");
      const [cache] = ids("cache");
      const before = connectMs(a1!, db!, 5432);
      const cacheBefore = connectMs(a1!, cache!, 6379);
      const f = (await agent.call("inject_fault", { kind: "latency", from: "api", to: "db", ms: 200, seconds: 120 })).injected;
      assert(f.what === "api → db: +200 ms latency", JSON.stringify(f));
      const slow = [connectMs(a1!, db!, 5432), connectMs(a2!, db!, 5432)];
      const sibling = connectMs(a1!, cache!, 6379);
      console.log(`        connect api→db ${before} ms before, ${slow.join(" and ")} ms with the fault; api→cache ${cacheBefore} ms before, ${sibling} ms with it`);
      assert(slow.every((ms) => ms >= before + 180 && ms <= before + 400), `api→db connect ${slow.join(", ")} ms (before ${before})`);
      assert(sibling >= 0 && sibling < cacheBefore + 50, `api→cache connect ${sibling} ms (before ${cacheBefore}): the sibling connection was slowed too`);
      // Live: the requests' database calls gain the delay.
      for (let i = 0; i < 40; i++) await get("/api/items");
      const live = await until("the live view to show the slower database calls", async () => {
        const m = await agent.call("get_live_metrics");
        const c = m.connections.find((x: any) => x.from === "api" && x.to === "db");
        return c?.p50_ms >= 180 ? m : undefined;
      }, 30_000);
      assert(live.faults_in_effect?.[0]?.what === "api → db: +200 ms latency", JSON.stringify(live.faults_in_effect));
      const cleared = await agent.call("clear_faults", { id: f.id });
      assert(cleared.cleared.length === 1, JSON.stringify(cleared));
      assert(!rule(a1!) && !rule(a2!), "the traffic rule is still on an api replica after clear_faults");
      assert(!helpers(), `helpers left: ${helpers()}`);
      const after = connectMs(a1!, db!, 5432);
      assert(after < before + 50, `api→db connect still ${after} ms after clearing`);
    });

    await check("100% loss on api → cache cuts that connection only, and reverts by itself on time", async () => {
      const [a1] = ids("api");
      const [db] = ids("db");
      const [cache] = ids("cache");
      await agent.call("inject_fault", { kind: "loss", from: "api", to: "cache", percent: 100, seconds: 6 });
      assert(connectMs(a1!, cache!, 6379) === -1, "api still reaches cache with 100% loss");
      assert(connectMs(a1!, db!, 5432) >= 0, "api cannot reach db: the loss was not limited to cache");
      await sleep(8000);
      assert(connectMs(a1!, cache!, 6379) >= 0, "api still cannot reach cache after the fault's time");
      assert(!rule(a1!), "the traffic rule is still there after the fault's time");
      assert((await agent.call("list_faults")).faults.length === 0 && stateFile() === 0, "the fault is still recorded");
      assert(!helpers(), `helpers left: ${helpers()}`);
    });

    await check("50% loss drops about half of what the caller sends, by netem's own count", async () => {
      const [a1] = ids("api");
      const [db] = ids("db");
      await agent.call("inject_fault", { kind: "loss", from: "api", to: "db", percent: 50, seconds: 60 });
      // 400 datagrams to the database's address: netem counts what it drops.
      sh(["docker", "exec", a1!, "python", "-c", `import socket\ns=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)\nfor _ in range(400): s.sendto(b"x",("${ip(db!)}",9))`]);
      const stats = sh(["docker", "run", "--rm", "--pull", "never", "--network", `container:${a1}`, "covise-netem:1", "tc -s qdisc show"]).stdout;
      const m = /qdisc netem 40:[^]*?Sent \d+ bytes (\d+) pkt \(dropped (\d+)/.exec(stats);
      assert(m, stats);
      const [sent, dropped] = [Number(m[1]), Number(m[2])];
      const share = dropped / (sent + dropped);
      console.log(`        netem: ${dropped} dropped, ${sent} sent (${Math.round(share * 100)}% lost)`);
      assert(sent + dropped >= 400 && share > 0.4 && share < 0.6, `lost ${dropped} of ${sent + dropped}`);
      await agent.call("clear_faults");
    });

    await check("jitter spreads the added delay", async () => {
      const [a1] = ids("api");
      const [db] = ids("db");
      await agent.call("inject_fault", { kind: "latency", from: "api", to: "db", ms: 200, jitter_ms: 80, seconds: 60 });
      const times = Array.from({ length: 20 }, () => connectMs(a1!, db!, 5432)).filter((t) => t >= 0);
      await agent.call("clear_faults");
      const mean = times.reduce((a, b) => a + b, 0) / times.length;
      const sd = Math.sqrt(times.reduce((a, b) => a + (b - mean) ** 2, 0) / times.length);
      console.log(`        connect api→db: mean ${Math.round(mean)} ms, spread (sd) ${Math.round(sd)} ms over ${times.length}`);
      assert(times.length === 20 && mean > 150 && mean < 320 && sd > 30, `mean ${mean}, sd ${sd}`);
    });

    await check("a stopped mock third party: the circuit breaker opens and calls fail fast", async () => {
      assert((await get("/api/upstream/llm")) === 200, "llm does not answer before the fault");
      await agent.call("inject_fault", { kind: "stop", block: "llm", seconds: 60 });
      const codes: number[] = [];
      for (let i = 0; i < 30; i++) codes.push(await get("/api/upstream/llm"));
      const t = Date.now();
      const last = await get("/api/upstream/llm");
      const fast = Date.now() - t;
      console.log(`        statuses: ${[...new Set(codes)].join(", ")}; the last call took ${fast} ms`);
      assert(codes.includes(503) && last === 503 && fast < 500, `codes ${codes.join(",")}, last ${last} in ${fast} ms`);
      const refused = await until("the live view to count refused calls", async () => {
        const m = await agent.call("get_live_metrics");
        const c = m.connections.find((x: any) => x.from === "api" && x.to === "llm");
        return c?.refused_by_circuit_breaker > 0 ? c.refused_by_circuit_breaker : undefined;
      }, 20_000);
      assert(refused > 0, "no refused calls counted");
      await agent.call("clear_faults");
      await until("llm to answer again", async () => ((await get("/api/upstream/llm")) === 200 ? true : undefined), 60_000);
    });

    await check("pausing the database fails requests, shows it down, and they recover when it ends", async () => {
      assert((await get("/api/items")) === 200, "not healthy before the pause");
      await agent.call("inject_fault", { kind: "pause", block: "db", seconds: 12 });
      assert(state(ids("db")[0]!) === "paused", "db is not paused");
      const during = await get("/api/items");
      assert(during !== 200, `GET /api/items answered ${during} with the database paused`);
      await until("the live view to show db down", async () => {
        const m = await agent.call("get_live_metrics");
        return m.nodes.find((n: any) => n.id === "db")?.health === "down" ? true : undefined;
      }, 15_000);
      await until("the pause to end", () => (state(ids("db")[0]!) === "running" ? true : undefined), 30_000);
      await until("requests to succeed again", async () => ((await get("/api/items")) === 200 ? true : undefined), 30_000);
    });

    await check("crashing one of two api replicas: requests keep working, and it comes back as a restart", async () => {
      await agent.call("inject_fault", { kind: "crash", block: "api", seconds: 6 });
      assert(ids("api").filter((id) => state(id) === "running").length === 1, "not exactly one api replica down");
      let ok = 0;
      for (let i = 0; i < 20; i++) if ((await get("/api/items")) === 200) ok++;
      assert(ok >= 15, `${ok} of 20 requests succeeded with one replica left`);
      await until("the replica to come back", () => (ids("api").every((id) => state(id) === "running") ? true : undefined), 30_000);
      await until("the live view to count the restart", async () => {
        const m = await agent.call("get_live_metrics");
        return m.nodes.find((n: any) => n.id === "api")?.restarts >= 1 ? true : undefined;
      }, 15_000);
    });

    await check("stopping a block stops every replica, and starts them again on time", async () => {
      await agent.call("inject_fault", { kind: "stop", block: "cache", seconds: 6 });
      assert(ids("cache").every((id) => state(id) === "exited"), `cache: ${ids("cache").map(state).join(", ")}`);
      await until("cache to start again", () => (ids("cache").every((id) => state(id) === "running") ? true : undefined), 20_000);
      await until("the fault to leave the record", () => (stateFile() === 0 ? true : undefined), 10_000);
    });

    await check("a second agent sees the first one's fault and can take it back", async () => {
      await agent.call("inject_fault", { kind: "pause", block: "cache", seconds: 120 });
      const other = new Agent(root);
      await other.connect();
      try {
        const seen = (await other.call("list_faults")).faults;
        assert(seen.length === 1 && seen[0].block === "cache" && /another tool/.test(seen[0].injected_by), JSON.stringify(seen));
        await other.call("inject_fault", { kind: "stop", block: "cache" }, true);
        assert((await other.call("clear_faults")).cleared.length === 1, "nothing cleared");
        assert(state(ids("cache")[0]!) === "running", "cache is still paused");
      } finally {
        await other.close();
      }
    });

    await check("a tool that exits takes its faults back; one that is killed leaves them to expire and be reverted", async () => {
      await agent.call("inject_fault", { kind: "pause", block: "cache", seconds: 120 });
      await agent.close();
      assert(state(ids("cache")[0]!) === "running", "cache stayed paused after the MCP server exited");
      agent = new Agent(root);
      await agent.connect();
      await agent.call("inject_fault", { kind: "pause", block: "cache", seconds: 6 });
      await agent.call("inject_fault", { kind: "latency", from: "api", to: "db", ms: 100, seconds: 6 });
      process.kill(agent.pid!, "SIGKILL");
      await sleep(9000);
      const [a1] = ids("api");
      assert(!rule(a1!), "the network fault did not remove itself after its time");
      assert(state(ids("cache")[0]!) === "paused", "expected the pause to outlive a killed server until the next tool starts");
      agent = new Agent(root);
      await agent.connect();
      await until("the next server to revert the expired pause", () => (state(ids("cache")[0]!) === "running" ? true : undefined), 20_000);
      await until("the expired faults to leave the record", () => (stateFile() === 0 ? true : undefined), 20_000);
      // With another tool running, the killed one's pause ends on time without anyone asking.
      const watcher = new Agent(root);
      await watcher.connect();
      try {
        await agent.call("inject_fault", { kind: "pause", block: "cache", seconds: 6 });
        const at = Date.now();
        process.kill(agent.pid!, "SIGKILL");
        await until("the other tool to revert the pause on time", () => (state(ids("cache")[0]!) === "running" ? true : undefined), 15_000);
        const late = Date.now() - at - 6000;
        assert(late < 5000, `reverted ${late} ms after its time`);
      } finally {
        await watcher.close();
      }
      agent = new Agent(root);
      await agent.connect();
    });

    await check("stopping the system with faults in effect leaves nothing behind", async () => {
      await agent.call("inject_fault", { kind: "pause", block: "db", seconds: 120 });
      await agent.call("inject_fault", { kind: "latency", from: "api", to: "cache", ms: 100, seconds: 120 });
      await agent.call("stop");
      assert(sh(["docker", "compose", "ps", "-aq"], root).stdout.trim() === "", "containers left");
      assert(!helpers(), `helpers left: ${helpers()}`);
      assert(stateFile() === 0, "faults are still recorded");
    });
  } finally {
    await agent.close().catch(() => undefined);
    const left = helpers();
    if (left) sh(["docker", "rm", "-f", ...left.split("\n")]);
    for (const id of ids("db").concat(ids("cache"))) sh(["docker", "unpause", id]);
    sh(["docker", "compose", "down", "-v", "--remove-orphans"], root);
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
