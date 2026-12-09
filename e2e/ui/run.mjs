import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createServer } from "vite";

const req = createRequire(import.meta.url);
const puppeteer = req("puppeteer-core");
const axeSource = readFileSync(req.resolve("axe-core/axe.min.js"), "utf8");
const chrome = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
if (!chrome) throw new Error("Set CHROME_PATH to a Chrome or Chromium binary.");

const server = await createServer({ root: resolve("packages/webview"), configFile: resolve("packages/webview/vite.config.ts"), server: { port: 5198, strictPort: true }, logLevel: "error" });
await server.listen();
const base = "http://127.0.0.1:5198";
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ["--no-sandbox"] });
const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "ok  " : "FAIL"}  ${name}${ok ? "" : `: ${detail}`}`);

try {
  {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    await page.setViewport({ width: 1440, height: 860 });
    await page.goto(`${base}/harness.html?empty`, { waitUntil: "networkidle0" });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const yaml = () => page.evaluate(() => window.__coviseHarness.getText());

    await page.evaluate(() => document.querySelectorAll(".template")[1].click());
    await wait(500);
    let text = await yaml();
    check("template inserts 5 blocks", ["gateway:", "api:", "db:", "mq:", "worker:"].every((k) => text.includes(k)), text);

    await page.evaluate(() => [...document.querySelectorAll(".palette-item")].find((b) => b.textContent.includes("Redis")).click());
    await wait(400);
    text = await yaml();
    check("palette click adds redis as 'cache'", /\n  cache:\n    type: redis/.test(text), text);

    const box = async (sel) => (await page.$(sel)).boundingBox();
    const node = (id) => `.react-flow__node[data-id="${id}"]`;
    await page.hover(node("api"));
    const src = await box(`${node("api")} .handle-source`);
    const dst = await box(node("cache"));
    await page.mouse.move(src.x + src.width / 2, src.y + src.height / 2);
    await page.mouse.down();
    await page.mouse.move(dst.x + dst.width / 2, dst.y + dst.height / 2, { steps: 12 });
    await wait(100);
    await page.mouse.up();
    await wait(400);
    text = await yaml();
    check("drag from api to cache creates an edge", /- from: api\n    to: cache/.test(text), text.slice(text.indexOf("edges:")));

    await page.hover(node("mq"));
    const mqSrc = await box(`${node("mq")} .handle-source`);
    const gw = await box(node("gateway"));
    await page.mouse.move(mqSrc.x + 5, mqSrc.y + 5);
    await page.mouse.down();
    await page.mouse.move(gw.x + gw.width / 2, gw.y + gw.height / 2, { steps: 10 });
    await page.mouse.up();
    await wait(300);
    const before = text;
    text = await yaml();
    check("invalid drag (queue to gateway) is rejected", text === before);

    await page.click(node("worker"));
    await wait(200);
    await page.click(".rename-input");
    await page.keyboard.type("emailer");
    await page.keyboard.press("Enter");
    await wait(400);
    text = await yaml();
    check("rename updates node, edges and layout", text.includes("emailer:") && !/\bworker:/.test(text) && /from: emailer/.test(text), text);

    const replicas = await page.$('.field input[inputmode="numeric"]');
    await replicas.click();
    await replicas.type("3");
    await page.keyboard.press("Enter");
    await wait(300);
    text = await yaml();
    check("config edit writes replicas: 3", /emailer:\n    type: worker\n    config:\n      replicas: 3/.test(text), text);

    await replicas.click();
    await replicas.type("99");
    await page.keyboard.press("Enter");
    await wait(200);
    const err = await page.$eval(".field-error", (e) => e.textContent).catch(() => "");
    check("out-of-range value shows inline error and is not written", err.includes("at most 20") && !(await yaml()).includes("replicas: 99"), err);
    await page.keyboard.press("Escape");

    await page.click(node("cache"));
    await wait(150);
    await page.keyboard.press("Delete");
    await wait(400);
    text = await yaml();
    check("Delete key removes block and its edges", !text.includes("cache:") && !/to: cache/.test(text), text);

    const opened = () => page.evaluate(() => window.__coviseHarness.log.filter((m) => m.type === "openCode").map((m) => JSON.stringify(m.target)));
    const viewport = () => page.$eval(".react-flow__viewport", (e) => e.style.transform);
    const zoomBefore = await viewport();
    await page.$eval(node("db"), (e) => e.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    await wait(200);
    check("double-clicking a block opens its code (and does not zoom)", (await opened()).includes('{"kind":"node","id":"db"}') && (await viewport()) === zoomBefore, `${await opened()} ${zoomBefore} → ${await viewport()}`);
    const edgeIndex = await page.$eval(".react-flow__edge", (e) => {
      e.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      e.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return [...document.querySelectorAll(".react-flow__edge")].indexOf(e);
    });
    await wait(200);
    check("double-clicking a connection opens the code that uses it", (await opened()).some((t) => t.includes('"kind":"edge"')), `${await opened()} (edge ${edgeIndex})`);
    const before2 = (await opened()).length;
    const button = await page.evaluateHandle(() => [...document.querySelectorAll(".inspector-actions button")].find((b) => b.textContent.includes("Open code")));
    if (button.asElement()) await button.asElement().click();
    await wait(200);
    const after = await opened();
    check("a selected connection has an Open code button", after.length === before2 + 1 && after.at(-1).includes('"kind":"edge"'), after.join(" "));
    await page.click(node("db"));
    await wait(200);
    const label = await page.$$eval(".inspector-actions button", (bs) => bs.map((b) => b.textContent.trim()).join("|"));
    check("a data store offers Open config", label.includes("Open config"), label);

    await page.click(".react-flow__pane", { offset: { x: 30, y: 30 } }).catch(() => {});
    await wait(200);
    check("no runtime errors", errors.length === 0, errors.join(" | "));

    await page.close();
  }

  {
    // The full-stack template: web app at /, API under /api, and nothing for lint to flag as an error.
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 860 });
    await page.goto(`${base}/harness.html?empty`, { waitUntil: "networkidle0" });
    await page.evaluate(() => [...document.querySelectorAll(".template")].find((t) => t.textContent.includes("Full-stack")).click());
    await new Promise((r) => setTimeout(r, 500));
    const text = await page.evaluate(() => window.__coviseHarness.getText());
    check("full-stack template adds a Next.js web app", /\n  web:\n    type: nextjs/.test(text), text);
    const errors = await page.evaluate(() => [
      ...[...document.querySelectorAll(".block-node-issue")].map((e) => e.getAttribute("title")).filter((t) => /error/i.test(t ?? "")),
      ...[...document.querySelectorAll('[data-severity="error"]')].map((e) => e.getAttribute("aria-label") ?? "edge"),
    ]);
    check("full-stack template has no lint errors", errors.length === 0, errors.join(", "));
    const group = await page.evaluate(() => [...document.querySelectorAll(".palette-group h2")].map((h) => h.textContent));
    check("palette lists a Frontend group", group.includes("Frontend"), group.join(", "));
    await page.close();
  }

  {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 860 });
    await page.goto(`${base}/harness.html`, { waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 500));
    await page.focus('.react-flow__node[data-id="db"]');
    await page.keyboard.press("Enter");
    await new Promise((r) => setTimeout(r, 300));
    const title = await page.$eval(".rename-input", (e) => e.value).catch(() => "none");
    check("keyboard Enter on a focused block opens its inspector", title === "db", title);
    await page.keyboard.press("Escape");
    await page.keyboard.press("/");
    const focused = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    check("'/' focuses block search", focused === "Search blocks", String(focused));
    await page.close();
  }

  {
    // Live view, fed by the harness simulator through the real LiveStore.
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    await page.setViewport({ width: 1440, height: 860 });
    await page.goto(`${base}/harness.html?live&history=90`, { waitUntil: "networkidle0" });
    await wait(2500);

    const overlay = await page.evaluate(() => ({
      healthy: document.querySelectorAll('.block-node[data-health="up"]').length,
      metrics: document.querySelectorAll(".block-node-live .metric").length,
      busyEdges: document.querySelectorAll('.react-flow__edge-path[data-live="busy"]').length,
      dots: document.querySelectorAll(".flow-dot").length,
      panel: !!document.querySelector('section.activity[aria-label="Activity"]'),
      traces: document.querySelectorAll(".trace-row").length,
    }));
    check("live: blocks show health and metrics", overlay.healthy >= 7 && overlay.metrics >= 6, JSON.stringify(overlay));
    check("live: busy edges carry flow dots", overlay.busyEdges >= 6 && overlay.dots >= 6, JSON.stringify(overlay));
    check("live: activity panel opens with requests", overlay.panel && overlay.traces > 50, JSON.stringify(overlay));
    const faults = await page.evaluate(() => ({
      block: [...document.querySelectorAll('.block-node[data-fault] .chip-fault')].map((c) => c.closest(".block-node").querySelector(".block-node-id").textContent + ": " + c.textContent),
      edge: [...document.querySelectorAll('.edge-label[data-fault]')].map((b) => b.getAttribute("aria-label")),
    }));
    check(
      "live: injected faults are badged on their block and connection",
      faults.block.join() === "cache: paused" && faults.edge.length === 1 && /\+200 ms latency.*fault injected on purpose, \d+ s left/.test(faults.edge[0]) && /api/.test(faults.edge[0]),
      JSON.stringify(faults),
    );

    const events = await page.evaluate(() => {
      [...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent.startsWith("Events"))?.click();
      return new Promise((r) => setTimeout(() => r([...document.querySelectorAll(".event-row")].map((e) => e.textContent)), 200));
    });
    check("live: worker crash and restart appear as events", events.some((e) => /worker/.test(e) && /exit|stopp|crash|die/i.test(e)) && events.some((e) => /restart/i.test(e)), events.join(" | "));

    await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent.startsWith("Requests"))?.click());
    await wait(200);
    await page.evaluate(() => [...document.querySelectorAll(".trace-row")].find((b) => b.textContent.includes("POST") && b.textContent.includes("worker"))?.click());
    await wait(600);
    const spans = await page.$$eval(".waterfall .span-row", (rows) => rows.map((r) => r.textContent));
    check("live: opening a request shows its waterfall across blocks", spans.length >= 5 && spans.some((t) => t.startsWith("gateway")) && spans.some((t) => t.startsWith("worker")), spans.join(" | "));

    await page.evaluate(() => [...document.querySelectorAll(".trace-actions button")].find((b) => b.textContent.includes("Replay"))?.click());
    await page.click('button[aria-label="Pause replay"]').catch(() => {});
    await page.click('button[aria-label="Next hop"]');
    await page.click('button[aria-label="Next hop"]');
    await wait(150);
    const replay = await page.evaluate(() => ({
      progress: document.querySelector(".replay-progress")?.textContent ?? "",
      active: [...document.querySelectorAll('.block-node[data-replay="active"]')].length,
      idle: [...document.querySelectorAll('.block-node[data-replay="idle"]')].length,
    }));
    check("live: replay steps hop by hop on the diagram", /^Hop 2 of \d+: api → /.test(replay.progress) && replay.active >= 1 && replay.idle >= 2, JSON.stringify(replay));
    await page.addScriptTag({ content: axeSource });
    let violations = await page.evaluate(async () => (await window.axe.run(document, { resultTypes: ["violations"] })).violations.map((v) => `${v.id} x${v.nodes.length}`));
    check("axe: no violations (live, replaying a request)", violations.length === 0, violations.join(", "));
    await page.evaluate(() => [...document.querySelectorAll(".trace-actions button")].find((b) => b.textContent === "Done")?.click());

    await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent.startsWith("Logs"))?.click());
    await wait(200);
    await page.click('[role="radio"][aria-checked="false"]:last-child');
    await wait(200);
    const levels = await page.$$eval(".log-row", (rows) => rows.map((r) => r.dataset.level));
    check("live: log level filter keeps only errors", levels.length > 0 && levels.every((l) => l === "error"), `${levels.length} rows: ${[...new Set(levels)].join(",")}`);
    await page.type(".log-search", "TimeoutError");
    await wait(200);
    const matched = await page.$$eval(".log-row", (rows) => rows.length);
    check("live: log search matches exception text", matched > 0, String(matched));

    const track = await page.$(".timeline-track");
    const box = await track.boundingBox();
    await page.mouse.click(box.x + box.width * 0.4, box.y + 10);
    await wait(1300);
    const rewound = await page.evaluate(() => ({ banner: document.querySelector(".rewind-banner")?.textContent ?? "", downWorker: document.querySelector('.block-node[data-id="worker"], .react-flow__node[data-id="worker"] .block-node')?.getAttribute("data-health") }));
    check("live: rewinding shows the system at that moment", rewound.banner.includes("Showing the system at"), JSON.stringify(rewound));
    violations = await page.evaluate(async () => (await window.axe.run(document, { resultTypes: ["violations"] })).violations.map((v) => `${v.id} x${v.nodes.length}`));
    check("axe: no violations (live, rewound, logs)", violations.length === 0, violations.join(", "));
    await page.keyboard.press("Tab");
    await page.focus(".timeline-track");
    await page.keyboard.press("End");
    await wait(1300);
    const back = await page.evaluate(() => !document.querySelector(".rewind-banner"));
    check("live: End on the timeline returns to live", back);

    await page.click('.react-flow__node[data-id="mq"]');
    await wait(400);
    const inspector = await page.evaluate(() => ({
      tab: document.querySelector('.inspector [role="tab"][aria-selected="true"]')?.textContent,
      queues: [...document.querySelectorAll(".live-table tbody th")].map((t) => t.textContent),
    }));
    check("live: inspector opens on the Live tab with queue depths", inspector.tab === "Live" && inspector.queues.includes("tasks"), JSON.stringify(inspector));
    violations = await page.evaluate(async () => (await window.axe.run(document, { resultTypes: ["violations"] })).violations.map((v) => `${v.id} x${v.nodes.length}`));
    check("axe: no violations (live, mq inspector)", violations.length === 0, violations.join(", "));
    check("live: no runtime errors", errors.length === 0, errors.join(" | "));
    await page.close();
  }

  for (const [query, select] of [["", null], ["?theme=light", null], ["", "api"], ["", "llm"], ["", "edge"], ["", "edge:llm"], ["?empty", null], ["?live&history=60&theme=light", null]]) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 860 });
    await page.goto(`${base}/harness.html${query}`, { waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 500));
    if (select && !select.startsWith("edge")) await page.click(`.react-flow__node[data-id="${select}"]`);
    if (select === "edge") await page.evaluate(() => document.querySelectorAll(".edge-label")[3].click());
    if (select === "edge:llm") {
      // An HTTP connection with its circuit breaker on: the breaker's own fields are shown.
      await page.evaluate(() => [...document.querySelectorAll(".edge-label")].find((l) => /from api to llm(,|$)/.test(l.getAttribute("aria-label") ?? "")).click());
      await new Promise((r) => setTimeout(r, 300));
      const text = await page.evaluate(() => document.querySelector(".inspector")?.textContent ?? "");
      check("inspector: an HTTP connection shows its circuit breaker", text.includes("Circuit breaker"), text.slice(0, 300));
      // What a CodeLens click sends: the host focuses a connection by its index.
      await page.evaluate(() => [...document.querySelectorAll(".react-flow__pane")][0]?.click());
      const index = await page.evaluate(() => {
        const lines = window.__coviseHarness.getText().split("\n");
        let i = -1;
        let found = -1;
        for (let n = 0; n < lines.length; n++) {
          if (/^\s*- from: /.test(lines[n])) i++;
          if (/^\s*- from: api$/.test(lines[n]) && /^\s*to: partner$/.test(lines[n + 1] ?? "")) found = i;
        }
        return found;
      });
      await page.evaluate((i) => window.__coviseHarness.host({ type: "focus", target: { kind: "edge", index: i } }), index);
      await new Promise((r) => setTimeout(r, 500));
      const focused = await page.evaluate(() => document.querySelector(".inspector")?.textContent ?? "");
      check("a focus message from the host selects that connection", index >= 0 && /api.{0,40}partner/.test(focused), `index ${index}: ${focused.slice(0, 200)}`);
    }
    await new Promise((r) => setTimeout(r, 300));
    await page.addScriptTag({ content: axeSource });
    const violations = await page.evaluate(async () => (await window.axe.run(document, { resultTypes: ["violations"] })).violations.map((v) => `${v.id} x${v.nodes.length}`));
    check(`axe: no violations (${query || "dark"}${select ? `, ${select} selected` : ""})`, violations.length === 0, violations.join(", "));
    await page.close();
  }
} finally {
  await browser.close();
  await server.close();
}

console.log(results.join("\n"));
process.exit(results.some((r) => r.startsWith("FAIL")) ? 1 : 0);
