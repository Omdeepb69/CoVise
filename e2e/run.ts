import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { edgeKey, normalize, parseSystem } from "@covise/core";
import { LiveSession } from "@covise/live";
import { registry } from "@covise/blocks";
import { generate, writeFiles } from "@covise/codegen";

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
// The fixture's real-mode external API reads its key through compose interpolation, which every compose command evaluates.
process.env.COVISE_E2E_PARTNER_KEY ??= "e2e-partner-key";
const fixture = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "e2e/fixtures/shop.yaml";
const keep = process.argv.includes("--keep");

interface Check {
  name: string;
  run: () => Promise<void>;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function compose(dir: string, args: string[], timeout = 600_000, env?: Record<string, string>): Promise<string> {
  const { stdout } = await exec("docker", ["compose", ...args], {
    cwd: dir,
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  return stdout;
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
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
}

async function main(): Promise<void> {
  const parsed = parseSystem(await readFile(fixture, "utf8"));
  if (!parsed.ok) throw new Error(parsed.error);
  const result = generate(parsed.model, registry);
  if (!result.ok) throw new Error(result.diagnostics.map((d) => d.message).join("\n"));

  const dir = process.env.COVISE_E2E_DIR ?? (await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "covise-e2e-")));
  await writeFiles(dir, result.files);
  const sagaId = Object.entries(parsed.model.nodes).find(([, n]) => n.type === "saga")?.[0];
  const readModelId = Object.entries(parsed.model.nodes).find(([, n]) => n.type === "read-model")?.[0];
  if (sagaId) {
    // A saga of the test's own, as a user would write one in app/sagas.py: it creates an item,
    // optionally pauses after the call (so the orchestrator can be killed mid-step), then calls llm.
    await appendFile(
      join(dir, "services", sagaId, "app", "sagas.py"),
      `

# Added by the Covise e2e test.
import asyncio as _asyncio  # noqa: E402


async def _create_then_pause(ctx: StepContext) -> Any:
    item = await create_api_item(ctx)
    await _asyncio.sleep(float(ctx.data.get("pause", 0)))
    return item


SAGAS.append(
    Saga(
        "e2e",
        steps=[
            Step("create_api_item", _create_then_pause, compensate=delete_api_item),
            Step("notify_llm", notify_llm),
        ],
    )
)
`,
    );
  }
  console.log(`generated ${result.files.length} files into ${dir}`);

  const gateway = Object.entries(parsed.model.nodes).find(([, n]) => n.type === "nginx");
  const port = Number(gateway?.[1].config?.hostPort ?? 8080);
  const base = `http://localhost:${port}`;
  // Where the gateway routes the API: the fixture's web app owns "/", the API sits under a stripped prefix.
  const apiRoute = parsed.model.edges.find((e) => e.from === gateway?.[0] && parsed.model.nodes[e.to]?.type === "fastapi-service");
  const apiPath = apiRoute?.config?.stripPrefix ? String(apiRoute.config.path ?? "") : "";
  const apiUrl = `${base}${apiPath === "/" ? "" : apiPath}`;
  const webId = Object.entries(parsed.model.nodes).find(([, n]) => n.type === "nextjs")?.[0];
  const workerId = Object.entries(parsed.model.nodes).find(([, n]) => n.type === "worker")?.[0];

  // The same receiver the extension uses: bound to the docker bridge, token-protected.
  const system = normalize(parsed.model, registry);
  const live = new LiveSession({ root: dir, token: randomBytes(16).toString("hex") });
  live.setSystem(system);
  await live.listen();
  console.log(`live receiver on ${live.port}`);

  const started = Date.now();
  try {
    await compose(dir, ["up", "-d", "--build", "--wait", "--wait-timeout", "300"], 600_000, live.env());
    console.log(`stack healthy in ${((Date.now() - started) / 1000).toFixed(0)}s`);
    await live.follow({ fresh: true });
    const trafficStart = Date.now();

    let itemId = 0;
    let requestId = "";
    // The read model, reached through the gateway like the saga orchestrator.
    const catalogUrl = `${base}/${readModelId}`;
    type View = { ids: number[]; stats: { live: number; created: number } };
    /**
     * Waits until the read model has applied every event published so far and holds exactly the
     * items api holds (api's outbox relay may still be publishing the last ones), then returns it.
     */
    const matchesApi = (epoch?: number, timeoutMs = 60_000) =>
      eventually(
        "the read model to match api",
        async (): Promise<View> => {
          const s = (await (await fetch(`${catalogUrl}/projection/status`)).json()) as { lag: number | null; epoch: number; stuck: unknown };
          if (s.stuck) throw new Error(`read model stuck: ${JSON.stringify(s.stuck)}`);
          if (s.lag !== 0 || (epoch !== undefined && s.epoch !== epoch)) throw new Error(`lag ${s.lag}, epoch ${s.epoch}`);
          const items = (await (await fetch(`${catalogUrl}/items?limit=200`)).json()) as { id: number }[];
          const stats = (await (await fetch(`${catalogUrl}/stats`)).json()) as View["stats"];
          const view = { ids: items.map((i) => i.id).sort((a, b) => a - b), stats };
          const truth = (await (await fetch(`${apiUrl}/items?limit=200`)).json()) as { id: number }[];
          assert(truth.length < 200, "too many items to compare in one page");
          const ids = truth.map((i) => i.id).sort((a, b) => a - b);
          if (JSON.stringify(view.ids) !== JSON.stringify(ids)) throw new Error(`catalog has ${view.ids.length} items, api ${ids.length}`);
          if (view.stats.live !== ids.length) throw new Error(`stats.live is ${view.stats.live}, api has ${ids.length} items`);
          return view;
        },
        timeoutMs,
      );

    const checks: Check[] = [
      {
        name: "gateway routes to the service",
        run: async () => {
          const res = await fetch(`${apiUrl}/`);
          assert(res.ok, `GET / returned ${res.status}`);
          assert(((await res.json()) as { service: string }).service === "api", "unexpected service");
        },
      },
      {
        name: "postgres: create item (migrations ran)",
        run: async () => {
          const res = await fetch(`${apiUrl}/items`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "e2e" }),
          });
          if (res.status !== 201) throw new Error(`POST /items returned ${res.status}: ${await res.text()}`);
          requestId = res.headers.get("x-request-id") ?? "";
          itemId = ((await res.json()) as { id: number }).id;
          assert(itemId > 0 && requestId, "missing id or request id");
        },
      },
      {
        name: "web: the page is rendered on the server with api's data",
        run: async () => {
          if (!webId) return;
          const res = await fetch(`${base}/`);
          const html = await res.text();
          assert(res.ok && res.headers.get("content-type")?.startsWith("text/html"), `GET / returned ${res.status} ${res.headers.get("content-type")}`);
          assert(html.includes(">e2e<"), "the item created above is not in the server-rendered HTML");
        },
      },
      {
        name: "web: a double-clicked form in a real browser creates one item, and the page passes axe",
        run: async () => {
          if (!webId) return;
          const puppeteer = require("puppeteer-core") as typeof import("puppeteer-core");
          const chrome = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
          assert(chrome, "Set CHROME_PATH to a Chrome or Chromium binary.");
          const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ["--no-sandbox"] });
          try {
            const page = await browser.newPage();
            // Browser-side code is passed as strings, and nothing uses page.click: tsx compiles functions (puppeteer's
            // own included) with a __name helper that does not exist in the page.
            const errors: string[] = [];
            page.on("pageerror", (e) => errors.push(String(e)));
            await page.goto(`${base}/`, { waitUntil: "networkidle0" });
            const name = `web-${randomBytes(4).toString("hex")}`;
            await page.type("#item-name", name);
            // Two clicks in the same task: both submit before React can disable the button, so only the
            // submission's shared idempotency key stands between the user and a duplicate item.
            await page.evaluate(`{ const b = document.querySelector("button[type=submit]"); b.click(); b.click(); }`);
            const quoted = JSON.stringify(name);
            await page.waitForFunction(`document.querySelector("#create-message")?.textContent?.includes(${quoted})`, { timeout: 15_000 });
            await page.waitForFunction(`[...document.querySelectorAll(".item-name")].some((e) => e.textContent === ${quoted})`, { timeout: 10_000 });
            assert((await page.evaluate(`document.querySelector("#item-name").value`)) === "", "the field was not cleared after success");
            const items = (await (await fetch(`${apiUrl}/items?limit=200`)).json()) as { name: string }[];
            const copies = items.filter((i) => i.name === name).length;
            assert(copies === 1, `the double click created ${copies} items`);
            // Audit the settled page: both queued submissions finished and the re-render is in.
            await page.waitForFunction(`!document.querySelector("button[type=submit]").disabled && document.title !== ""`, { timeout: 10_000 }).catch(async () => {
              throw new Error(`page did not settle: ${String(await page.evaluate(`JSON.stringify([document.title, document.querySelector("button[type=submit]").textContent])`))}`);
            });
            await page.addScriptTag({ content: readFileSync(require.resolve("axe-core/axe.min.js"), "utf8") });
            const violations = (await page.evaluate(`axe.run().then((r) => r.violations.map((v) => v.id + " (" + v.impact + ")"))`)) as string[];
            assert(violations.length === 0, `axe: ${violations.join(", ")}; title ${JSON.stringify(await page.evaluate("document.title"))}`);
            assert(errors.length === 0, `page errors: ${errors.join("; ")}`);
          } finally {
            await browser.close();
          }
        },
      },
      {
        name: "redis: cache-aside MISS then HIT",
        run: async () => {
          const first = await fetch(`${apiUrl}/items/${itemId}`);
          const second = await fetch(`${apiUrl}/items/${itemId}`);
          assert(first.headers.get("x-cache") === "MISS", `first read was ${first.headers.get("x-cache")}`);
          assert(second.headers.get("x-cache") === "HIT", `second read was ${second.headers.get("x-cache")}`);
        },
      },
      {
        name: "s3: upload and download",
        run: async () => {
          const body = `covise-${Date.now()}`;
          const put = await fetch(`${apiUrl}/files/e2e.txt`, { method: "PUT", body, headers: { "content-type": "text/plain" } });
          if (put.status !== 201) throw new Error(`PUT returned ${put.status}: ${await put.text()}`);
          const get = await fetch(`${apiUrl}/files/e2e.txt`);
          assert((await get.text()) === body, "downloaded content differs");
        },
      },
      {
        name: "nginx: load balances across replicas",
        run: async () => {
          const upstreams = new Set<string>();
          for (let i = 0; i < 12; i++) upstreams.add((await fetch(`${apiUrl}/`)).headers.get("x-upstream") ?? "");
          assert(upstreams.size >= 2, `only reached ${[...upstreams].join(", ")}`);
        },
      },
      {
        name: "external APIs: mocked and real-mode calls succeed with their keys",
        run: async () => {
          const llm = await fetch(`${apiUrl}/upstream/llm`);
          const llmText = await llm.text();
          assert(llm.status === 200, `GET /upstream/llm returned ${llm.status}: ${llmText}`);
          const body = JSON.parse(llmText) as { upstream: { mock: string; path: string } };
          assert(body.upstream.mock === "llm" && body.upstream.path === "/", JSON.stringify(body));
          const partner = await fetch(`${apiUrl}/upstream/partner`);
          const partnerText = await partner.text();
          assert(partner.status === 200, `GET /upstream/partner returned ${partner.status}: ${partnerText}`);
          const viaPartner = JSON.parse(partnerText) as { upstream: { path: string } };
          assert(viaPartner.upstream.path === "/partner/", `partner reached ${viaPartner.upstream.path}`);
        },
      },
      {
        name: "external APIs: a provider's failure becomes 502, its rate limit becomes 503 with Retry-After",
        run: async () => {
          await new Promise((r) => setTimeout(r, 1100)); // let the mock's one-per-second budget refill
          const failed = await fetch(`${apiUrl}/upstream/flaky`);
          const limited = await fetch(`${apiUrl}/upstream/flaky`);
          assert(failed.status === 502, `first call returned ${failed.status}: ${await failed.text()}`);
          assert(limited.status === 503 && limited.headers.get("retry-after") === "1", `second call returned ${limited.status}, Retry-After ${limited.headers.get("retry-after")}`);
        },
      },
      {
        name: "rabbitmq + kafka: worker handled both, same request id",
        run: async () => {
          assert(workerId, "fixture has no worker");
          await eventually("worker to handle queue and topic", async () => {
            const logs = await compose(dir, ["logs", workerId, "--no-log-prefix"], 30_000);
            const handled = logs
              .split("\n")
              .filter((l) => l.startsWith("{"))
              .map((l) => JSON.parse(l) as Record<string, unknown>)
              .filter((e) => e.event === "message handled" && e.request_id === requestId);
            const viaQueue = handled.some((e) => e.queue === "tasks" && e.message_id === `item.created:${itemId}`);
            const viaTopic = handled.some((e) => e.topic === "item-events" && e.key === String(itemId));
            return viaQueue && viaTopic ? true : undefined;
          });
        },
      },
      {
        name: "idempotency keys: 10 concurrent retries create one item; later retries replay it; reuse for another body is 422",
        run: async () => {
          const key = `e2e-${Date.now()}`;
          const name = `idempotent-${key}`;
          const post = (body: unknown, headers: Record<string, string> = { "idempotency-key": key }) =>
            fetch(`${apiUrl}/items`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
          const burst = await Promise.all(
            Array.from({ length: 10 }, async () => {
              const res = await post({ name });
              return { status: res.status, text: await res.text() };
            }),
          );
          const count = async (n: string) =>
            Number((await compose(dir, ["exec", "-T", "db", "psql", "-U", "app", "-d", "app", "-tAc", `select count(*) from api.items where name = '${n}'`])).trim());
          assert((await count(name)) === 1, `expected 1 item, found ${await count(name)}; statuses ${burst.map((b) => b.status).join(",")}`);
          const created = burst.filter((b) => b.status === 201);
          const others = burst.filter((b) => b.status !== 201);
          assert(created.length >= 1, `no 201 among ${burst.map((b) => `${b.status} ${b.text}`).join(" | ")}`);
          assert(others.every((b) => b.status === 409), `unexpected statuses ${others.map((b) => `${b.status} ${b.text}`).join(" | ")}`);
          const ids = new Set(created.map((b) => (JSON.parse(b.text) as { id: number }).id));
          assert(ids.size === 1, `different ids returned: ${[...ids].join(",")}`);

          const retry = await post({ name });
          const retryText = await retry.text();
          assert(retry.status === 201 && retry.headers.get("idempotent-replayed") === "true", `retry gave ${retry.status} ${retryText}`);
          assert((JSON.parse(retryText) as { id: number }).id === [...ids][0], "the replay returned a different item");

          const other = await post({ name: `${name}-changed` });
          assert(other.status === 422, `same key, different body gave ${other.status} ${await other.text()}`);

          const plain = await post({ name: `${name}-plain` }, {});
          await plain.text();
          const again = await post({ name: `${name}-plain` }, {});
          await again.text();
          assert(plain.status === 201 && again.status === 201 && (await count(`${name}-plain`)) === 2, "requests without a key are not affected");
          console.log(`  burst: ${created.length} x 201 (1 run + replays), ${others.length} x 409`);
        },
      },
      {
        name: "outbox: items created while RabbitMQ is down are all delivered once RabbitMQ returns, none lost or duplicated",
        run: async () => {
          assert(workerId, "fixture has no worker");
          await compose(dir, ["stop", "mq"]);
          const ids: number[] = [];
          try {
            for (let i = 0; i < 5; i++) {
              const res = await fetch(`${apiUrl}/items`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ name: `while-mq-down-${i}` }),
              });
              const text = await res.text();
              assert(res.status === 201, `POST /items returned ${res.status} while mq was down: ${text}`);
              ids.push((JSON.parse(text) as { id: number }).id);
            }
          } finally {
            await compose(dir, ["start", "mq"]);
          }
          await eventually(
            "the staged messages to reach the worker",
            async () => {
              const logs = await compose(dir, ["logs", workerId, "--no-log-prefix"], 30_000);
              const handled = logs
                .split("\n")
                .filter((l) => l.startsWith("{"))
                .map((l) => JSON.parse(l) as Record<string, unknown>)
                .filter((e) => e.event === "message handled" && e.queue === "tasks");
              const counts = ids.map((id) => handled.filter((e) => e.message_id === `item.created:${id}`).length);
              if (counts.some((c) => c > 1)) throw new Error(`delivered more than once: ${counts.join(",")}`);
              return counts.every((c) => c === 1) ? true : undefined;
            },
            120_000,
          );
        },
      },
      {
        name: "circuit breaker: with llm down, api stops calling it, retries once after the cooldown, and resumes when llm returns",
        run: async () => {
          type Result = { status: number; detail: string; retryAfter: string | null };
          const call = async (): Promise<Result> => {
            const res = await fetch(`${apiUrl}/upstream/llm`);
            const text = await res.text();
            let detail = text;
            try {
              detail = String((JSON.parse(text) as { detail?: unknown }).detail ?? text);
            } catch {
              // not JSON
            }
            return { status: res.status, detail, retryAfter: res.headers.get("retry-after") };
          };
          const isOpen = (r: Result) => r.status === 503 && r.detail.includes("not calling it") && r.retryAfter !== null;
          const opened = (logs: string) => new Set([...logs.matchAll(/api-(\d+)\s*\|.*circuit opened/g)].map((m) => m[1]));
          await compose(dir, ["stop", "llm"]);
          try {
            const first: Result[] = [];
            for (let i = 0; i < 16; i++) first.push(await call());
            const shape = first.map((r) => (isOpen(r) ? "open" : r.status)).join(",");
            assert(first.some((r) => r.status === 502), `no real failure was seen first: ${shape}`);
            assert(first.slice(-4).every(isOpen), `the circuit did not open on every replica: ${shape}`);
            const replicas = opened(await compose(dir, ["logs", "api"], 30_000));
            assert(replicas.size === 2, `"circuit opened" logged by replicas ${[...replicas].join(",") || "none"}`);
            const edge = system.edges.find((e) => e.from === "api" && e.to === "llm")!;
            // Spans are exported in batches: give them a few seconds to arrive.
            await eventually(
              "refused calls on api->llm in the live view",
              // Exactly one span per refused call: more would mean the breaker and the httpx instrumentation both report it.
              async () => ((live.store.snapshot().edges[edgeKey(edge.index)]?.rejected ?? 0) === first.filter(isOpen).length ? true : undefined),
              20_000,
            ).catch(() => {
              const stats = live.store.snapshot().edges[edgeKey(edge.index)];
              const circuitSpans = live.store
                .summaries()
                .filter((t) => t.name.includes("circuit open") || t.nodes.includes("llm")).length;
              throw new Error(`expected ${first.filter(isOpen).length} refused calls on api->llm: edge ${JSON.stringify(stats)}, traces mentioning llm/circuit ${circuitSpans}`);
            });

            // After the cooldown one trial call per replica goes through; llm is still down, so it fails and the circuit reopens.
            await new Promise((r) => setTimeout(r, 5500));
            const trial: Result[] = [];
            for (let i = 0; i < 6; i++) trial.push(await call());
            const trialShape = trial.map((r) => (isOpen(r) ? "open" : r.status)).join(",");
            assert(trial.some((r) => r.status === 502), `no trial call was made after the cooldown: ${trialShape}`);
            assert(trial.slice(-2).every(isOpen), `the circuit did not reopen after the failed trial: ${trialShape}`);
          } finally {
            await compose(dir, ["up", "-d", "--wait", "llm"]);
          }
          await eventually(
            "calls to llm to succeed again on every replica",
            async () => {
              const rs: Result[] = [];
              for (let i = 0; i < 4; i++) rs.push(await call());
              return rs.every((r) => r.status === 200) ? true : undefined;
            },
            30_000,
          );
          const logs = await compose(dir, ["logs", "api"], 30_000);
          assert(logs.includes("circuit closed"), "no \"circuit closed\" log line");
        },
      },
      {
        name: "saga: when a later step keeps failing, the item it created is deleted again; starting twice with one key is one saga",
        run: async () => {
          if (!sagaId) return;
          const sagas = `${base}/${sagaId}/sagas`;
          const name = `saga-undo-${randomBytes(4).toString("hex")}`;
          const key = `e2e-${name}`;
          const begin = () =>
            fetch(`${sagas}/example`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ name }) });
          const first = await begin();
          const firstText = await first.text();
          assert(first.status === 202, `start returned ${first.status}: ${firstText}`);
          const started = JSON.parse(firstText) as { id: string; created: boolean };
          const again = (await (await begin()).json()) as { id: string; created: boolean };
          assert(started.created && !again.created && again.id === started.id, `second start: ${JSON.stringify(again)}`);
          assert((await fetch(`${sagas}/nope`, { method: "POST" })).status === 404, "an unknown saga was accepted");

          type State = { status: string; history: { step: string | null; kind: string; detail: string | null }[] };
          const state = await eventually(
            "the saga to finish compensating",
            async () => {
              const s = (await (await fetch(`${sagas}/${started.id}`)).json()) as State;
              return ["compensated", "failed", "completed"].includes(s.status) ? s : undefined;
            },
            60_000,
          );
          const steps = state.history.map((h) => `${h.kind}${h.step ? `:${h.step}` : ""}`);
          assert(state.status === "compensated", `ended ${state.status}: ${steps.join(", ")}`);
          for (const expected of ["done:create_api_item", "done:notify_llm", "failed:notify_flaky", "kept:notify_llm", "undone:create_api_item"]) {
            assert(steps.includes(expected), `history lacks ${expected}: ${steps.join(", ")}`);
          }
          const retries = steps.filter((h) => h === "retry:notify_flaky").length;
          assert(retries === 3, `flaky was retried ${retries} times, expected 3 (4 attempts): ${steps.join(", ")}`);
          assert(state.history.at(-1)?.detail?.includes("notify_llm"), `final detail: ${state.history.at(-1)?.detail}`);
          // The list, not GET /items/{id}: that one is cached for up to a minute.
          const items = (await (await fetch(`${apiUrl}/items?limit=200`)).json()) as { name: string }[];
          assert(!items.some((i) => i.name === name), "the compensated item still exists");
        },
      },
      {
        name: "saga: with every orchestrator replica killed mid-step, the step runs again after its lease and does its work once",
        run: async () => {
          if (!sagaId) return;
          const sagas = `${base}/${sagaId}/sagas`;
          const name = `saga-kill-${randomBytes(4).toString("hex")}`;
          const res = await fetch(`${sagas}/e2e`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, pause: 3 }) });
          const resText = await res.text();
          assert(res.status === 202, `start returned ${res.status}: ${resText}`);
          const { id } = JSON.parse(resText) as { id: string };
          const count = async () => ((await (await fetch(`${apiUrl}/items?limit=200`)).json()) as { name: string }[]).filter((i) => i.name === name).length;
          // The item exists: the step's call is done and it is now pausing. Kill it there.
          await eventually("the step's item to be created", async () => ((await count()) === 1 ? true : undefined), 20_000);
          await compose(dir, ["kill", sagaId]);
          await compose(dir, ["start", sagaId]);
          const status = await eventually(
            "the saga to complete after the lease expires",
            async () => {
              const s = (await (await fetch(`${sagas}/${id}`)).json()) as { status: string };
              return ["completed", "compensated", "failed"].includes(s.status) ? s.status : undefined;
            },
            90_000,
          );
          assert(status === "completed", `ended ${status}`);
          assert((await count()) === 1, `${await count()} items named ${name}`);
          // The re-run step called api again with the same key, and api replayed its first answer.
          await eventually(
            "the replayed call in the saga's trace",
            async () => {
              for (const t of live.store.summaries()) {
                const spans = live.store.trace(t.traceId) ?? [];
                if (!spans.some((s) => s.attributes["covise.saga.id"] === id)) continue;
                if (spans.some((s) => s.node === "api" && s.attributes["covise.idempotency"] === "replayed")) return true;
              }
              return undefined;
            },
            20_000,
          );
        },
      },
      {
        name: "read model: the catalog holds exactly the items api holds, deletes included, and counts each once",
        run: async () => {
          if (!readModelId) return;
          const names = [0, 1, 2].map(() => `rm-${randomBytes(4).toString("hex")}`);
          const ids: number[] = [];
          for (const name of names) {
            const res = await fetch(`${apiUrl}/items`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
            assert(res.status === 201, `POST /items returned ${res.status}`);
            ids.push(((await res.json()) as { id: number }).id);
          }
          const del = await fetch(`${apiUrl}/items/${ids[0]}`, { method: "DELETE" });
          assert(del.status === 204, `DELETE returned ${del.status}`);
          const view = await matchesApi();
          assert(view.ids.includes(ids[1]!) && view.ids.includes(ids[2]!), "new items are missing from the catalog");
          assert(!view.ids.includes(ids[0]!), "the deleted item is still in the catalog");
        },
      },
      {
        name: "read model: a rebuild replays the topic and ends with the same tables, nothing counted twice",
        run: async () => {
          if (!readModelId) return;
          const before = await matchesApi();
          const res = await fetch(`${catalogUrl}/projection/rebuild`, { method: "POST" });
          assert(res.status === 202, `rebuild returned ${res.status}`);
          const { epoch } = (await res.json()) as { epoch: number };
          const after = await matchesApi(epoch);
          assert(JSON.stringify(after) === JSON.stringify(before), `before ${JSON.stringify(before.stats)}, after ${JSON.stringify(after.stats)}`);
        },
      },
      {
        name: "read model: with every catalog replica killed during a burst of writes, each item is applied exactly once",
        run: async () => {
          if (!readModelId) return;
          const burst = Array.from({ length: 30 }, (_, i) =>
            fetch(`${apiUrl}/items`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `rm-burst-${i}` }) }),
          );
          await new Promise((r) => setTimeout(r, 150));
          await compose(dir, ["kill", readModelId]);
          const statuses = (await Promise.all(burst)).map((r) => r.status);
          assert(statuses.every((s) => s === 201), `creates returned ${[...new Set(statuses)].join(", ")}`);
          await compose(dir, ["start", readModelId]);
          await matchesApi(undefined, 90_000);
        },
      },
    ];

    let failed = 0;
    for (const check of checks) {
      try {
        await check.run();
        console.log(`  ok    ${check.name}`);
      } catch (error) {
        failed++;
        console.log(`  FAIL  ${check.name}: ${(error as Error).message}`);
      }
    }
    if (failed) {
      console.log(await compose(dir, ["ps", "-a"]));
      throw new Error(`${failed} of ${checks.length} checks failed`);
    }
    console.log(`all ${checks.length} checks passed`);

    let trafficEnd = Date.now();
    const sinceTraffic = () => Math.ceil((Date.now() - trafficStart) / 1000) + 2;
    let fullTrace = "";
    const liveChecks: Check[] = [
      {
        name: "live: every connection on the diagram carried traffic",
        run: async () => {
          await eventually(
            "traffic on every edge",
            async () => {
              const snap = live.store.snapshot(Date.now(), true, sinceTraffic());
              // The scaffolded worker handler only logs, so its database connection carries nothing yet.
              const unused = new Set(["worker->db"]);
              const idle = system.edges
                .map((e) => ({ name: `${e.from}->${e.to}`, count: snap.edges[edgeKey(e.index)]?.count ?? 0 }))
                .filter((e) => !e.count && !unused.has(e.name))
                .map((e) => e.name);
              if (idle.length) throw new Error(`no traffic on ${idle.join(", ")}`);
              return snap.undeclared.length === 0 ? true : undefined;
            },
            20_000,
          );
        },
      },
      {
        name: "live: one trace follows the request from gateway through the queue and topic to the worker",
        run: async () => {
          const trace = await eventually(
            "a trace reaching the worker",
            async () => live.store.summaries().find((t) => ["gateway", "api", "worker"].every((n) => t.nodes.includes(n))),
            15_000,
          );
          fullTrace = trace.traceId;
          const spans = live.store.trace(trace.traceId) ?? [];
          const consumers = spans.filter((s) => s.kind === "consumer" && s.node === "worker").map((s) => s.peer).sort();
          assert(consumers.join(",") === "events,mq", `worker consumer spans: ${consumers.join(",")}`);
          if (readModelId) {
            // The read model consumes the same topic: its apply belongs to the same trace. A rebuild or a
            // redelivery applies it again under the original trace, so there may be more than one.
            const applied = spans.filter((s) => s.kind === "consumer" && s.node === readModelId);
            assert(applied.some((s) => s.peer === "events" && s.attributes["covise.outcome"] === "ok"), `${readModelId} spans: ${applied.length}`);
          }
        },
      },
      {
        name: "live: a page view is one trace from the gateway through web to api and the database",
        run: async () => {
          if (!webId) return;
          // A fresh page view: the store keeps recent traces only, and the checks above made hundreds.
          const res = await fetch(`${base}/`);
          await res.text();
          const trace = await eventually(
            "a trace through the web app",
            async () =>
              live.store
                .summaries()
                .find((t) => ["gateway", webId, "api"].every((n) => t.nodes.includes(n)) && live.store.trace(t.traceId)?.some((s) => s.node === "api" && s.peer === "db")),
            15_000,
          ).catch((error: unknown) => {
            const seen = live.store
              .summaries()
              .filter((t) => t.nodes.includes(webId))
              .slice(0, 5)
              .map((t) => t.nodes.join(">"));
            throw new Error(`${String(error)}; traces with ${webId}: ${JSON.stringify(seen)}`);
          });
          const spans = live.store.trace(trace.traceId) ?? [];
          // The database emits no spans of its own: it is the peer of api's client spans.
          const calls = spans.filter((s) => s.node === webId && s.kind === "client" && s.peer === "api");
          assert(calls.length >= 1, `no client span from ${webId} to api: ${JSON.stringify(spans.map((s) => [s.node, s.kind, s.name]))}`);
          const noise = spans.filter((s) => s.node === webId && /load route module|resolve page components/.test(s.name));
          assert(noise.length === 0, `Next.js internals were exported: ${noise.map((s) => s.name).join(", ")}`);
        },
      },
      {
        name: "live: queue depth, consumer lag and database connections arrive",
        run: async () => {
          await eventually(
            "infra metrics",
            async () => {
              const snap = live.store.snapshot();
              const ok =
                snap.nodes.mq?.queues?.some((q) => q.name === "tasks" && q.consumers >= 1) &&
                snap.nodes.events?.lag?.some((l) => l.topic === "item-events") &&
                snap.nodes.db?.gauges?.some((g) => g.label === "Connections") &&
                snap.nodes.cache?.gauges?.some((g) => g.label === "Memory");
              return ok ? true : undefined;
            },
            20_000,
          );
        },
      },
      {
        name: "live: log lines carry the trace id",
        run: async () => {
          await eventually(
            "a worker log line in the trace",
            async () => (live.store.recentLogs().some((l) => l.node === "worker" && l.traceId === fullTrace) ? true : undefined),
            15_000,
          );
        },
      },
      {
        name: "live: every block reports healthy",
        run: async () => {
          // A third party Covise does not run is judged only by recent calls to it, and the outage
          // check above can outlast the window: call it again so "up" reflects now, not "no calls".
          const res = await fetch(`${apiUrl}/upstream/partner`);
          await res.text();
          trafficEnd = Date.now();
          const notUp = await eventually(
            "every block up",
            async () => {
              const bad = Object.entries(live.store.snapshot().nodes).filter(([, n]) => n.health !== "up");
              return bad.length === 0 ? [] : undefined;
            },
            20_000,
          ).catch(() =>
            Object.entries(live.store.snapshot().nodes)
              .filter(([, n]) => n.health !== "up")
              .map(([id, n]) => `${id}=${n.health}`),
          );
          assert(notUp.length === 0, notUp.join(", "));
          const snap = live.store.snapshot();
          assert(snap.telemetry === "flowing", `telemetry is ${snap.telemetry}`);
        },
      },
      {
        name: "live: an idle system shows no traffic (health checks are not traffic)",
        run: async () => {
          const quietFor = 15;
          const wait = trafficEnd + (quietFor + 5) * 1000 - Date.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          const snap = live.store.snapshot(Date.now(), true, quietFor);
          const busy = [
            ...Object.entries(snap.edges).filter(([, s]) => s.count).map(([k, s]) => `${k}:${s.count}`),
            ...Object.entries(snap.nodes).filter(([, n]) => n.inbound?.count).map(([id, n]) => `${id}:${n.inbound!.count}`),
          ];
          assert(busy.length === 0, `phantom traffic: ${busy.join(", ")}`);
          assert(snap.telemetry === "flowing", "infra metrics should keep flowing while idle");
        },
      },
    ];
    let liveFailed = 0;
    for (const check of liveChecks) {
      try {
        await check.run();
        console.log(`  ok    ${check.name}`);
      } catch (error) {
        liveFailed++;
        console.log(`  FAIL  ${check.name}: ${(error as Error).message}`);
      }
    }
    if (liveFailed) throw new Error(`${liveFailed} of ${liveChecks.length} live checks failed`);
    console.log(`all ${liveChecks.length} live checks passed`);
  } finally {
    await live.close();
    if (!keep) {
      await compose(dir, ["down", "-v", "--remove-orphans"]).catch(() => undefined);
      if (!process.env.COVISE_E2E_DIR) await rm(dir, { recursive: true, force: true });
    }
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exit(1);
});
