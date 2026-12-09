/**
 * The Covise MCP server over real stdio, against a real Docker stack: an agent's whole loop.
 * Builds a small system through the tools, generates, runs it, reads live metrics and traces,
 * asks for the bottleneck (a deliberately slow third party), survives a server restart,
 * and stops it. Run with: npm run e2e:mcp (after npm run build -w @covise/mcp).
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BIN = resolve("packages/mcp/dist/covise-mcp.mjs");
const PORT = 18090;
const base = `http://localhost:${PORT}`;

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

async function eventually<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
}

class Agent {
  private client = new Client({ name: "covise-e2e", version: "0" });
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

  prompts() {
    return this.client.listPrompts();
  }

  prompt(name: string, args: Record<string, string>) {
    return this.client.getPrompt({ name, arguments: args });
  }
}

async function main(): Promise<void> {
  assert(existsSync(BIN), "build the server first: npm run build -w @covise/mcp");
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "covise-mcp-e2e-"));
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
    await check("design through the tools: blocks, connections and settings, with the review after each edit", async () => {
      await agent.call("add_block", { type: "nginx", id: "gateway", config: { hostPort: PORT } });
      await agent.call("add_block", { type: "fastapi-service", id: "api", config: { replicas: 1 } });
      await agent.call("add_block", { type: "postgres", id: "db" });
      await agent.call("add_block", { type: "external-api", id: "llm", config: { mockLatencyMs: 300 } });
      await agent.call("connect", { from: "gateway", to: "api" });
      await agent.call("connect", { from: "api", to: "db" });
      const last = await agent.call("connect", { from: "api", to: "llm" });
      assert(last.review.errors === 0, JSON.stringify(last.review));
      const system = await agent.call("get_system");
      assert(system.blocks.length === 4 && system.connections.length === 3, JSON.stringify(system));
    });

    await check("interview mode: the prompt runs a question, and the review scores this design with evidence", async () => {
      const prompts = await agent.prompts();
      assert(prompts.prompts.some((p) => p.name === "interview"), JSON.stringify(prompts));
      const got = await agent.prompt("interview", { question: "url-shortener" });
      const text = (got.messages[0]?.content as { text: string }).text;
      assert(text.includes("Design a URL shortener") && text.includes('interview_review with question "url-shortener"'), text.slice(0, 200));
      const review = await agent.call("interview_review", { question: "url-shortener" });
      const met = Object.fromEntries(review.items.map((i: { id: string; met: boolean }) => [i.id, i.met]));
      assert(met.gateway === true && met.database === true && met.cache === false && met.redundancy === false, JSON.stringify(met));
      // A challenge never replaces a design.
      const refused = await agent.call("start_challenge", { id: "front-door" }, true);
      assert(/already has a design/.test(refused), refused);
    });

    await check("generate and run: the stack comes up healthy", async () => {
      const generated = await agent.call("generate");
      assert(generated.generated === true, JSON.stringify(generated));
      const run = await agent.call("run", { wait_seconds: 600 });
      assert(run.phase === "running", JSON.stringify(run));
      const status = await agent.call("status");
      const services = status.containers.filter((c: { role?: string }) => !c.role);
      assert(services.every((c: { state: string; health?: string }) => c.state === "running" && (!c.health || c.health === "healthy")), JSON.stringify(status.containers));
      assert((await fetch(`${base}/`)).status === 200, "gateway does not answer");
    });

    await check("analyze_code from the standalone bundle: the generated code matches the design", async () => {
      const a = await agent.call("analyze_code");
      assert(Array.isArray(a.findings) && a.findings.length === 0, JSON.stringify(a.findings));
      const calls = a.services.api.calls.map((c: { via: string; method: string; path: string }) => `${c.via} ${c.method} ${c.path}`);
      assert(calls.includes("gen.deps.LlmClient GET /"), JSON.stringify(calls));
    });

    const traffic = async () => {
      for (let i = 0; i < 30; i++) {
        await (await fetch(`${base}/upstream/llm`)).text();
        await (await fetch(`${base}/items`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `mcp-${i}` }) })).text();
      }
    };

    await check("live metrics: rate and latency per connection, from real telemetry", async () => {
      const started = Date.now();
      await traffic();
      const seen: string[] = [`traffic took ${Date.now() - started}ms`];
      // The metrics window is 10 s, about as long as the traffic: keep calls coming while waiting
      // for telemetry, so a slow export on a busy machine does not slide them out of the window.
      let more = true;
      const steady = (async () => {
        while (more) await (await fetch(`${base}/upstream/llm`)).text();
      })();
      const m = await eventually(
        "metrics for api -> llm",
        async () => {
          const r = await agent.call("get_live_metrics");
          const llm = r.connections.find((c: { from: string; to: string }) => c.from === "api" && c.to === "llm");
          if (r.telemetry === "flowing" && llm?.count >= 25) return r;
          seen.push(`${r.telemetry}/${llm?.count ?? "-"}/${r.window_s}s`);
          return undefined;
        },
        45_000,
      )
        .catch((e: Error) => {
          throw new Error(`${e.message} (telemetry/api->llm count/window: ${seen.join(", ")})`);
        })
        .finally(() => (more = false));
      await steady;
      assert(m.source === "this server", `source ${m.source}`);
      const llm = m.connections.find((c: { to: string }) => c.to === "llm");
      assert(llm.p50_ms >= 250, `api -> llm p50 ${llm.p50_ms}ms, expected the mock's 300ms`);
      const db = m.connections.find((c: { to: string }) => c.to === "db");
      assert(db.count > 0 && db.p50_ms < 100, `api -> db ${JSON.stringify(db)}`);
    });

    await check("get_trace: the slowest request, hop by hop, with each span's own time", async () => {
      const t = await agent.call("get_trace", { pick: "slowest", through: "api" });
      const hop = t.spans.find((s: { hop?: string }) => s.hop === "api -> llm");
      assert(hop && hop.self_ms >= 250, JSON.stringify(t.spans.map((s: { node: string; name: string; self_ms: number }) => `${s.node} ${s.name} ${s.self_ms}`)));
      assert(new Set(t.spans.map((s: { node: string }) => s.node)).has("gateway"), "the trace does not start at the gateway");
    });

    await check("explain_bottleneck: names the slow third party first, with evidence", async () => {
      const b = await agent.call("explain_bottleneck");
      assert(b.findings[0]?.where === "api -> llm", JSON.stringify(b.findings.slice(0, 3)));
      assert(b.findings[0].evidence.share_of_time >= 0.5 && b.findings[0].trace_ids.length > 0, JSON.stringify(b.findings[0]));
    });

    await check("a restarted MCP server listens where the collector sends and reads live data again", async () => {
      const collector = () => spawnSync("docker", ["compose", "ps", "-q", "otel-collector"], { cwd: root, encoding: "utf8" }).stdout.trim();
      const before = collector();
      await agent.close();
      await new Promise((r) => setTimeout(r, 1000));
      assert(existsSync(join(root, ".covise", "live.json")), "the exiting server removed live.json");
      agent = new Agent(root);
      await agent.connect();
      const m = await eventually(
        "telemetry after the restart",
        async () => {
          await (await fetch(`${base}/upstream/llm`)).text();
          const r = await agent.call("get_live_metrics");
          return r.connections.find((c: { to: string }) => c.to === "llm")?.count > 0 ? r : undefined;
        },
        45_000,
      );
      assert(m.source === "this server", `source ${m.source}`);
      assert(collector() === before, "the collector was recreated: the new server did not reuse the address");
    });

    await check("an idle system shows no traffic", async () => {
      const m = await eventually(
        "every connection idle",
        async () => {
          const r = await agent.call("get_live_metrics");
          return r.connections.every((c: { idle?: boolean }) => c.idle) ? r : undefined;
        },
        120_000,
      );
      assert(m.connections.length === 3, JSON.stringify(m.connections));
    });

    await check("stop removes every container, and the live tools say so", async () => {
      await agent.call("stop");
      const ps = spawnSync("docker", ["compose", "ps", "-aq"], { cwd: root, encoding: "utf8" }).stdout.trim();
      assert(ps === "", `containers left: ${ps}`);
      assert(!existsSync(join(root, ".covise", "live.json")), "live.json still names an owner");
      const text = await agent.call("get_live_metrics", {}, true);
      assert(/not running/.test(text), text);
    });
  } finally {
    await agent.close().catch(() => undefined);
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
