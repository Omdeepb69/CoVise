/**
 * Graded challenges against real stacks, through the standalone MCP server. Every built-in
 * challenge must fail on its starter design and pass once a known solution is applied: that is
 * what makes its thresholds trustworthy. Run with: npm run e2e:challenges.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BIN = resolve("packages/mcp/dist/covise-mcp.mjs");

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

class Agent {
  private client = new Client({ name: "covise-e2e-challenges", version: "0" });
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


type Change = { block?: string; from?: string; to?: string; key: string; value: unknown };

/** Each challenge, a known solution, and what the starter must fail on. */
const CASES: { id: string; port: number; solution: Change[]; starterFails: RegExp }[] = [
  { id: "front-door", port: 18101, solution: [{ block: "gateway", key: "rateLimitRps", value: 300 }], starterFails: /partner traffic[^]*✗ all requests/ },
  { id: "lose-a-replica", port: 18102, solution: [{ block: "api", key: "replicas", value: 2 }], starterFails: /one instance crashed[^]*✗/ },
  {
    id: "slow-partner",
    port: 18103,
    solution: [
      { from: "api", to: "llm", key: "timeoutMs", value: 1000 },
      { from: "api", to: "llm", key: "retries", value: 0 },
    ],
    starterFails: /llm 3 s slower[^]*✗ GET \/api\/upstream\/llm/,
  },
];

async function main(): Promise<void> {
  assert(existsSync(BIN), "build the server first: npm run build -w @covise/mcp");
  const only = process.argv[2];
  const results: string[] = [];
  const check = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
      results.push(`  ok    ${name}`);
    } catch (error) {
      results.push(`  FAIL  ${name}: ${(error as Error).message}`);
    }
    console.log(results.at(-1));
  };
  for (const c of CASES.filter((x) => !only || x.id === only)) {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `covise-challenge-${c.id}-`));
    const agent = new Agent(root);
    const grade = async () => {
      await agent.call("grade_challenge", { id: c.id });
      const deadline = Date.now() + 300_000;
      for (;;) {
        const s = await agent.call("load_status");
        if (s.state !== "running") {
          assert(s.grade, `no grade: ${JSON.stringify(s)}`);
          console.log(s.grade.report.split("\n").map((l: string) => `        ${l}`).join("\n"));
          return s.grade;
        }
        assert(Date.now() < deadline, "grading did not finish");
        await new Promise((r) => setTimeout(r, 3000));
      }
    };
    const up = async () => {
      assert((await agent.call("generate")).generated === true, "generate failed");
      const run = await agent.call("run", { wait_seconds: 600 });
      assert(run.phase === "running", JSON.stringify(run));
    };
    try {
      await agent.connect();
      await check(`${c.id}: the starter design does not pass`, async () => {
        const started = await agent.call("start_challenge", { id: c.id });
        assert(started.goal && started.measured.rps > 0, JSON.stringify(started));
        await agent.call("configure", { block: "gateway", key: "hostPort", value: c.port });
        await up();
        const g = await grade();
        assert(g.outcome === "graded" && g.passed === false, `passed: ${g.passed}`);
        assert(c.starterFails.test(g.report), "failed, but not on the expected target");
      });
      await check(`${c.id}: a known solution passes`, async () => {
        await agent.call("stop");
        for (const ch of c.solution) await agent.call("configure", ch);
        await up();
        const g = await grade();
        assert(g.outcome === "graded" && g.passed === true, `${g.score.met} of ${g.score.of}`);
      });
    } finally {
      await agent.call("stop").catch(() => undefined);
      await agent.close().catch(() => undefined);
      spawnSync("docker", ["compose", "down", "-v", "--remove-orphans"], { cwd: root, stdio: "ignore" });
      rmSync(root, { recursive: true, force: true });
    }
  }
  const failed = results.filter((r) => r.includes("FAIL")).length;
  console.log(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  if (failed) process.exit(1);
}

await main();
