/**
 * Keeps docs/tutorial.md honest: runs the finished tutorial project (examples/shortlinks)
 * in Docker and checks every behaviour the tutorial asks you to observe, including what
 * the live view shows. Usage: npm run e2e:tutorial [-- --keep]
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { edgeKey, normalize, parseSystem, type LiveSnapshot } from "@covise/core";
import { LiveSession } from "@covise/live";
import { registry } from "@covise/blocks";
import { generate, writeFiles } from "@covise/codegen";

const exec = promisify(execFile);
const dir = resolve("examples/shortlinks");
const keep = process.argv.includes("--keep");
const base = "http://localhost:8080";
const mgmt = "http://localhost:15673";
const auth = `Basic ${Buffer.from("app:app-dev-password").toString("base64")}`;

const compose = async (args: string[], env?: Record<string, string>) =>
  (await exec("docker", ["compose", ...args], { cwd: dir, timeout: 600_000, maxBuffer: 64 << 20, env: { ...process.env, ...env } })).stdout;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function eventually<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await probe();
      if (v !== undefined) return v;
    } catch (e) {
      last = e;
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
}

const clicks = async (code: string) => ((await (await fetch(`${base}/links/${code}`)).json()) as { clicks: number }).clicks;
let sent = 0; // redirects that succeeded, so clicks the worker must eventually count
const follow = async (code: string) => {
  const res = await fetch(`${base}/${code}`, { redirect: "manual" });
  if (res.status === 302) sent++;
  return res;
};

async function main() {
  const parsed = parseSystem(await readFile(`${dir}/system.yaml`, "utf8"));
  if (!parsed.ok) throw new Error(parsed.error);
  const result = generate(parsed.model, registry);
  assert(result.ok, "the tutorial design has errors");
  const report = await writeFiles(dir, result.files);
  assert(report.conflicts.length === 0, `generate conflicts: ${JSON.stringify(report.conflicts)}`);

  const system = normalize(parsed.model, registry);
  const edge = (from: string, to: string) => edgeKey(system.edges.find((e) => e.from === from && e.to === to)!.index);
  const live = new LiveSession({ root: dir, token: randomBytes(16).toString("hex") });
  live.setSystem(system);
  await live.listen();

  const results: string[] = [];
  const check = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
      results.push(`ok    ${name}`);
    } catch (e) {
      results.push(`FAIL  ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  try {
    const t0 = Date.now();
    await compose(["up", "-d", "--build", "--wait", "--wait-timeout", "300"], live.env());
    console.log(`stack healthy in ${Math.round((Date.now() - t0) / 1000)}s`);
    await live.follow({ fresh: true });

    let code = "";
    await check("step 5: POST /links returns a short code", async () => {
      const res = await fetch(`${base}/links`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://example.com/docs" }) });
      assert(res.status === 201, `status ${res.status}`);
      const body = (await res.json()) as { code: string; short_url: string };
      code = body.code;
      assert(/^[A-Za-z0-9]{7}$/.test(code) && body.short_url.endsWith(`/${code}`), JSON.stringify(body));
    });

    await check("step 5: the short link redirects with 302", async () => {
      const res = await follow(code);
      assert(res.status === 302 && res.headers.get("location") === "https://example.com/docs", `${res.status} ${res.headers.get("location")}`);
    });

    await check("step 5: invalid URL is rejected with 422, unknown code is 404", async () => {
      const bad = await fetch(`${base}/links`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "not a url" }) });
      const missing = await follow("nothere");
      assert(bad.status === 422 && missing.status === 404, `${bad.status} ${missing.status}`);
    });

    await check("step 5: clicks are counted in the background (eventual consistency)", async () => {
      for (let i = 0; i < 29; i++) await follow(code);
      assert(sent === 30, `sent ${sent}`);
      await eventually("30 clicks", async () => ((await clicks(code)) === 30 ? true : undefined));
    });

    await check("step 6: live view shows traffic on every connection of the click path", async () => {
      await sleep(3000);
      const snap = live.snapshot();
      const busy = (from: string, to: string) => (snap.edges[edge(from, to)]?.count ?? 0) > 0;
      const missing = [["gateway", "api"], ["api", "cache"], ["api", "db"], ["api", "mq"], ["worker", "mq"], ["worker", "db"]].filter(([f, t]) => !busy(f!, t!));
      assert(missing.length === 0, `no traffic on ${missing.map((m) => m.join("->")).join(", ")}`);
      assert(snap.telemetry === "flowing", `telemetry ${snap.telemetry}`);
      assert(Object.values(snap.nodes).every((n) => n.health === "up"), "not every block is up");
    });

    await check("step 6: the cache absorbs repeat redirects (hit rate shown on the cache block)", async () => {
      // The ratio is a 30s delta of Redis counters scraped every few seconds: keep clicking until two scrapes bracket the traffic.
      const hit = await eventually(
        "hit ratio gauge",
        async () => {
          await follow(code);
          return live.snapshot().nodes.cache?.gauges?.find((g) => /hit/i.test(g.label));
        },
        30_000,
      );
      assert(parseFloat(hit.value) >= 80, `hit rate ${hit.value}`);
    });

    await check("step 6: one click is one request trace from gateway to worker", async () => {
      const traces = live.store.summaries();
      const full = traces.find((t) => t.nodes.includes("worker") && t.nodes.includes("gateway"));
      const shapes = [...new Set(traces.map((t) => `${t.node}:${t.name} [${t.nodes.join(",")}]`))].slice(0, 12);
      assert(full, `no trace reaching the worker among ${traces.length}: ${shapes.join(" | ")}`);
    });

    await check("experiment 1: with the worker stopped, redirects still work and clicks wait in the queue", async () => {
      await eventually("worker to catch up", async () => ((await clicks(code)) === sent ? true : undefined));
      const counted = sent;
      await compose(["stop", "worker"]);
      for (let i = 0; i < 20; i++) {
        const res = await follow(code);
        assert(res.status === 302, `redirect failed with ${res.status} while the worker was down`);
      }
      const ready = await eventually(
        "queue depth",
        () => {
          const q = live.snapshot().nodes.mq?.queues?.find((x) => x.name === "clicks");
          return q && q.ready >= 20 && q.consumers === 0 ? q.ready : undefined;
        },
        40_000,
      );
      // Health is polled, so the block can lag the container by a few seconds.
      await eventually("worker to show down", () => (live.snapshot().nodes.worker?.health === "down" ? true : undefined), 15_000).catch(() => {
        throw new Error(`worker shows ${live.snapshot().nodes.worker?.health}`);
      });
      assert((await clicks(code)) === counted, "clicks changed while the worker was down");
      console.log(`  queue held ${ready} clicks`);
    });

    await check("experiment 1: when the worker returns it drains the backlog and nothing is lost", async () => {
      await compose(["start", "worker"]);
      await eventually(`${sent} clicks`, async () => ((await clicks(code)) === sent ? true : undefined), 60_000);
    });

    await check("experiment 2: a duplicated message is counted once (idempotent handler)", async () => {
      const before = await clicks(code);
      const message = {
        properties: { message_id: `dup-${randomBytes(4).toString("hex")}`, content_type: "application/json", delivery_mode: 2 },
        routing_key: "clicks",
        payload: JSON.stringify({ code, at: new Date().toISOString() }),
        payload_encoding: "string",
      };
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${mgmt}/api/exchanges/%2F/amq.default/publish`, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(message) });
        assert(res.ok && ((await res.json()) as { routed: boolean }).routed, "publish was not routed");
      }
      await sleep(3000);
      const after = await clicks(code);
      assert(after === before + 1, `expected ${before + 1}, got ${after}`);
      const dup = live.store.recentLogs().find((l) => l.node === "worker" && l.message === "duplicate click ignored");
      assert(dup, "the worker did not log the ignored duplicate");
    });
  } finally {
    live.close();
    if (!keep) await compose(["down", "-v", "--remove-orphans"]).catch(() => undefined);
  }

  console.log(results.join("\n"));
  if (results.some((r) => r.startsWith("FAIL"))) process.exit(1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
