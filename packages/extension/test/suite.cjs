const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await wait(200);
  }
  throw new Error(`timed out: ${what}`);
}

/** Talk to the MCP server bundled in the extension, over real stdio, as an agent would. */
async function withMcp(ext, root, fn) {
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
  const transport = new StdioClientTransport({ command: "node", args: [path.join(ext.extensionPath, "dist", "covise-mcp.mjs"), "--root", root], stderr: "pipe" });
  const client = new Client({ name: "vscode-test", version: "0" });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    if (r.isError) throw new Error(`${name}: ${text}`);
    return JSON.parse(text);
  };
  try {
    return await fn(call);
  } finally {
    await client.close();
  }
}

exports.run = async function run() {
  const results = [];
  const check = async (name, fn) => {
    try {
      await fn();
      results.push(`ok    ${name}`);
    } catch (e) {
      results.push(`FAIL  ${name}: ${e.message}`);
    }
  };
  const folder = vscode.workspace.workspaceFolders[0].uri;
  const systemUri = vscode.Uri.joinPath(folder, "system.yaml");
  const ext = vscode.extensions.getExtension("covise.covise");

  await check("extension is present", async () => assert.ok(ext));
  await check("designer opens and the webview boots under CSP", async () => {
    await vscode.commands.executeCommand("vscode.openWith", systemUri, "covise.designer");
    const api = await until("activation", async () => (ext.isActive ? ext.exports : undefined));
    await until("webview ready message", async () => api.readyCount() > 0);
  });
  await check("lint diagnostics are published for system.yaml", async () => {
    const diags = await until("diagnostics", async () => {
      const d = vscode.languages.getDiagnostics(systemUri);
      return d.length ? d : undefined;
    });
    assert.ok(diags.some((d) => d.code === "shared-database"), JSON.stringify(diags.map((d) => d.code)));
  });
  await check("generate writes the project next to system.yaml", async () => {
    await vscode.commands.executeCommand("covise.generate");
    const compose = path.join(folder.fsPath, "docker-compose.yml");
    await until("docker-compose.yml", async () => fs.existsSync(compose));
    assert.ok(fs.existsSync(path.join(folder.fsPath, "services/api/gen/main.py")));
    assert.ok(fs.existsSync(path.join(folder.fsPath, "services/worker/app/handlers.py")));
  });
  await check("open code: a block opens its code, a connection opens the line that uses it", async () => {
    const api = ext.exports;
    const opened = async (target) => {
      await vscode.commands.executeCommand("vscode.openWith", systemUri, "covise.designer");
      await api.dispatch({ type: "openCode", target });
      return until("the editor", async () => {
        const editor = vscode.window.activeTextEditor;
        return editor && !editor.document.uri.fsPath.endsWith("system.yaml") ? editor : undefined;
      });
    };
    const rel = (editor) => path.relative(folder.fsPath, editor.document.uri.fsPath).replace(/\\/g, "/");
    const line = (editor) => editor.document.lineAt(editor.selection.active.line).text.trim();
    let editor = await opened({ kind: "node", id: "api" });
    assert.strictEqual(rel(editor), "services/api/app/routes.py");
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    // shop.yaml's second connection is gateway → api.
    editor = await opened({ kind: "edge", index: 1 });
    assert.strictEqual(rel(editor), "infra/gateway/nginx.conf");
    assert.strictEqual(line(editor), "upstream up_api {");
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    editor = await opened({ kind: "node", id: "db" });
    assert.deepStrictEqual([rel(editor), line(editor)], ["docker-compose.yml", "db:"]);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  });
  await check("webview ops message edits the document through the host handler", async () => {
    const api = ext.exports;
    const doc = await vscode.workspace.openTextDocument(systemUri);
    await vscode.commands.executeCommand("vscode.openWith", systemUri, "covise.designer");
    await api.dispatch({ type: "ops", ops: [{ op: "setSystemName", name: "covise-vscode" }] });
    await until("name change", async () => /^name: covise-vscode$/m.test(doc.getText()));
    await api.dispatch({ type: "ops", ops: [{ op: "renameNode", from: "worker", to: "emailer" }] });
    await until("rename", async () => doc.getText().includes("emailer:") && /from: emailer/.test(doc.getText()));
  });
  await check("an invalid op is rejected and leaves the document unchanged", async () => {
    const doc = await vscode.workspace.openTextDocument(systemUri);
    const before = doc.getText();
    await ext.exports.dispatch({ type: "ops", ops: [{ op: "removeNode", id: "does-not-exist" }] });
    await wait(300);
    assert.strictEqual(doc.getText(), before);
  });
  await check("comments survive host edits", async () => {
    const doc = await vscode.workspace.openTextDocument(systemUri);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(systemUri, new vscode.Position(0, 0), "# keep me\n");
    await vscode.workspace.applyEdit(edit);
    await ext.exports.dispatch({ type: "ops", ops: [{ op: "setSystemName", name: "covise-comments" }] });
    await until("rename with comment", async () => doc.getText().includes("covise-comments"));
    assert.ok(doc.getText().startsWith("# keep me\n"), doc.getText().slice(0, 80));
    await doc.save();
  });
  await check("an MCP agent edits system.yaml and the open document follows", async () => {
    const doc = await vscode.workspace.openTextDocument(systemUri);
    if (doc.isDirty) await doc.save();
    assert.ok(ext.exports.mcpCommand().includes("covise-mcp.mjs' --root '"), ext.exports.mcpCommand());
    await withMcp(ext, folder.fsPath, async (call) => {
      const added = await call("add_block", { type: "redis", id: "sessions" });
      assert.strictEqual(added.id, "sessions");
    });
    await until("the document to reload", async () => doc.getText().includes("sessions:"), 10000);
    assert.ok(doc.getText().startsWith("# keep me\n"), "the comment was lost");
    await withMcp(ext, folder.fsPath, (call) => call("remove_block", { id: "sessions" }));
    await until("the removal to reload", async () => !doc.getText().includes("sessions:"), 10000);
  });
  await check("code analysis: a saved app/ file that bypasses the diagram gets a finding at its line, and loses it when fixed", async () => {
    const coded = (uri) => vscode.languages.getDiagnostics(uri).filter((d) => d.source === "covise" && String(d.code).startsWith("code-"));
    const extra = vscode.Uri.joinPath(folder, "services/api/app/extra.py");
    await vscode.workspace.fs.writeFile(extra, new TextEncoder().encode("import httpx\n\n\nasync def around() -> None:\n    httpx.get(\"https://api.example.com/v1\")\n"));
    const doc = await vscode.workspace.openTextDocument(extra);
    await vscode.window.showTextDocument(doc);
    await doc.save();
    // Saving a document that is not dirty can be a no-op: run the analysis directly too.
    await ext.exports.analyzeCode(folder.fsPath);
    await until("the finding", async () => coded(extra).some((d) => d.code === "code-undeclared-call"), 120000);
    const finding = coded(extra).find((d) => d.code === "code-undeclared-call");
    assert.strictEqual(finding.range.start.line, 4);
    assert.ok(finding.message.includes("api.example.com"), finding.message);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(extra, new vscode.Range(0, 0, doc.lineCount, 0), "async def around() -> None:\n    return None\n");
    await vscode.workspace.applyEdit(edit);
    await doc.save();
    await until("the finding to clear", async () => coded(extra).length === 0, 60000);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    await vscode.workspace.fs.delete(extra);

    // A finding about a connection lands on that connection in system.yaml: drop the only code that calls partner.
    const routes = vscode.Uri.joinPath(folder, "services/api/app/routes.py");
    const original = new TextDecoder().decode(await vscode.workspace.fs.readFile(routes));
    const from = original.indexOf('@router.get("/upstream/partner")');
    assert.ok(from > 0, "the fixture's api calls partner");
    const next = original.indexOf("\n\n\n@", from);
    const unused = () => coded(systemUri).find((d) => d.code === "code-unused-connection" && d.message.startsWith("api is connected to partner"));
    try {
      await vscode.workspace.fs.writeFile(routes, new TextEncoder().encode(original.slice(0, from) + (next === -1 ? "" : original.slice(next + 3))));
      const result = await ext.exports.analyzeCode(folder.fsPath);
      assert.ok(result?.findings.some((f) => f.code === "code-unused-connection" && f.node === "api"), `analysis: ${JSON.stringify(result && result.findings.map((f) => f.code + " " + f.node))}`);
      await until("the unused connection", async () => !!unused(), 60000);
      const yaml = await vscode.workspace.openTextDocument(systemUri);
      const at = unused().range.start.line;
      const edge = [0, 1].map((i) => yaml.lineAt(Math.min(at + i, yaml.lineCount - 1)).text).join("\n");
      assert.ok(/from: api/.test(edge) && /to: partner/.test(edge), `the finding is at line ${at + 1}:\n${edge}`);
    } finally {
      await vscode.workspace.fs.writeFile(routes, new TextEncoder().encode(original));
    }
    await ext.exports.analyzeCode(folder.fsPath);
    await until("the unused connection to clear", async () => !unused(), 60000);
  });
  const lensesOf = async (uri) => (await vscode.commands.executeCommand("vscode.executeCodeLensProvider", uri)).filter((l) => l.command?.command === "covise.revealOnDiagram");
  const routesUri = vscode.Uri.joinPath(folder, "services/api/app/routes.py");
  await check("code lenses: each route and call says which connection it implements, follows unsaved edits, and a click opens the diagram on it", async () => {
    await ext.exports.analyzeCode(folder.fsPath);
    const doc = await vscode.workspace.openTextDocument(routesUri);
    await vscode.window.showTextDocument(doc);
    let lenses = [];
    await until("lenses", async () => (lenses = await lensesOf(routesUri)).length > 0, 30000);
    const route = lenses.find((l) => l.command.title.startsWith("GET /upstream/llm"));
    const call = lenses.find((l) => l.command.title === "→ llm");
    assert.ok(route && call, lenses.map((l) => l.command.title).join("\n"));
    assert.strictEqual(route.range.start.line, call.range.start.line);
    assert.ok(doc.lineAt(route.range.start.line).text.startsWith('@router.get("/upstream/llm")'), doc.lineAt(route.range.start.line).text);

    // Unsaved edits above it: the lens moves with the function.
    const edit = new vscode.WorkspaceEdit();
    edit.insert(routesUri, new vscode.Position(0, 0), "# one\n# two\n# three\n");
    await vscode.workspace.applyEdit(edit);
    const moved = (await lensesOf(routesUri)).find((l) => l.command.title === "→ llm");
    assert.strictEqual(moved.range.start.line, call.range.start.line + 3);
    await vscode.commands.executeCommand("workbench.action.files.revert");

    // A click opens the designer (none is open) and selects the connection once it is ready.
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    const before = ext.exports.posted("focus")?.count ?? 0;
    await vscode.commands.executeCommand(call.command.command, ...call.command.arguments);
    await until("the focus message", async () => (ext.exports.posted("focus")?.count ?? 0) > before, 20000);
    assert.deepStrictEqual(ext.exports.posted("focus").last.target, call.command.arguments[1]);
    assert.strictEqual(call.command.arguments[1].kind, "edge");

    // Unsaved designer edits shift the connections: the lens targets the current document's index.
    const yaml = await vscode.workspace.openTextDocument(systemUri);
    const saved = yaml.getText();
    const edgeIndex = (text, from, to) => {
      const lines = text.split("\n");
      let i = -1;
      for (let n = 0; n < lines.length; n++) {
        if (/^\s*- from: /.test(lines[n])) i++;
        if (lines[n].trim() === `- from: ${from}` && lines[n + 1]?.trim() === `to: ${to}`) return i;
      }
      return -1;
    };
    const llmAt = edgeIndex(saved, "api", "llm");
    assert.ok(llmAt > 0, "api -> llm is not the first connection");
    await ext.exports.dispatch({ type: "ops", ops: [{ op: "removeEdge", index: 0 }] });
    await until("the unsaved edit", async () => yaml.isDirty && edgeIndex(yaml.getText(), "api", "llm") === llmAt - 1);
    const shifted = (await lensesOf(routesUri)).find((l) => l.command.title === "→ llm");
    assert.deepStrictEqual(shifted.command.arguments[1], { kind: "edge", index: llmAt - 1 });
    const restore = new vscode.WorkspaceEdit();
    restore.replace(systemUri, new vscode.Range(0, 0, yaml.lineCount, 0), saved);
    await vscode.workspace.applyEdit(restore);
    await yaml.save();
  });
  if (process.env.COVISE_TEST_RUN === "1") {
    await check("run brings the stack up healthy, stop tears it down (docker)", async () => {
      const root = folder.fsPath;
      const { execSync } = require("node:child_process");
      const ps = () => execSync("docker compose ps -q", { cwd: root, encoding: "utf8" }).trim();
      try {
        await ext.exports.dispatch({ type: "run" });
        assert.strictEqual(ext.exports.runState(root), "running");
        assert.ok(ps().split("\n").length >= 8, "expected the containers to be up");
        const res = await fetch("http://localhost:18080/");
        assert.strictEqual(res.status, 200);

        // The live view: telemetry from the stack reaches the extension and is mapped onto the diagram.
        for (let i = 0; i < 25; i++) await fetch("http://localhost:18080/");
        // A real-mode third party's health is judged only by calls made to it.
        await (await fetch("http://localhost:18080/api/upstream/partner")).text();
        let snap;
        for (let waited = 0; waited < 45_000; waited += 1000) {
          snap = ext.exports.liveSnapshot(root);
          if (snap?.telemetry === "flowing" && snap.nodes.api?.inbound?.count > 0 && Object.values(snap.nodes).every((n) => n.health === "up")) break;
          await new Promise((r) => setTimeout(r, 1000));
        }
        assert.strictEqual(snap?.telemetry, "flowing", `telemetry is ${snap?.telemetry}`);
        assert.ok(snap.nodes.gateway?.inbound?.count > 0, "gateway saw no requests");
        assert.ok(snap.nodes.api?.inbound?.count > 0, "api saw no requests");
        const refreshes = ext.exports.lensRefreshes();
        // Code lenses carry the live numbers: the route's own, from real spans (http.route), and the connection's.
        let partnerLenses = [];
        await until("live numbers in the lenses", async () => {
          partnerLenses = (await lensesOf(routesUri)).filter((l) => l.command.title.startsWith("GET /upstream/partner") || l.command.title.startsWith("→ partner"));
          return partnerLenses.length === 2 && partnerLenses.every((l) => / p95 \d/.test(l.command.title));
        }, 30000).catch(async () => {
          const before = partnerLenses.map((l) => l.command.title).join(" | ");
          const all = (await lensesOf(routesUri)).map((l) => l.command.title).length;
          const a = await ext.exports.analyzeCode(root);
          const after = (await lensesOf(routesUri)).map((l) => l.command.title).filter((t) => /partner/.test(t)).join(" | ");
          assert.fail(`lenses: ${before} (all ${all}); after a fresh analysis: ${after}; analysis: ${a ? `${a.runner}, services ${Object.keys(a.facts?.services ?? {}).join(",")}, files ${JSON.stringify(a.facts?.services.api?.files)}` : "none"}; routes: ${JSON.stringify(ext.exports.liveSnapshot(root)?.routes)}`);
        });
        await until("lenses refreshed by live ticks", async () => ext.exports.lensRefreshes() > refreshes, 15000);
        const busy = Object.values(snap.edges).filter((e) => e.count > 0).length;
        assert.ok(busy >= 1, "no edge carried traffic");
        assert.ok(Object.values(snap.nodes).every((n) => n.health === "up"), JSON.stringify(Object.fromEntries(Object.entries(snap.nodes).map(([k, n]) => [k, n.health]))));

        // An MCP agent reads the same live data while VS Code owns the stack (through .covise/live.json).
        await withMcp(ext, root, async (call) => {
          const m = await call("get_live_metrics");
          assert.strictEqual(m.source, "vscode");
          assert.strictEqual(m.telemetry, "flowing");
          assert.ok(m.connections.some((c) => c.from === "gateway" && c.count > 0), JSON.stringify(m.connections.slice(0, 3)));
          const t = await call("get_trace", { pick: "latest", through: "api" });
          assert.ok(t.spans.length >= 2, JSON.stringify(t));
          const s = await call("run");
          assert.match(s.message, /watched by VS Code/);
        });

        // The same data reaches the designer webview: ticks, the request feed, trace lookups and rewind.
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const ticks = ext.exports.posted("live")?.count ?? 0;
        await wait(2500);
        const live = ext.exports.posted("live");
        assert.ok(live && live.count > ticks, "no live ticks posted to the webview");
        assert.strictEqual(live.last.snapshot?.telemetry, "flowing");
        const feed = ext.exports.posted("liveFeed");
        assert.ok(feed, "no liveFeed posted to the webview");
        let traceId;
        for (let waited = 0; !traceId && waited < 10_000; waited += 500) {
          traceId = ext.exports.posted("liveFeed")?.last.traces?.[0]?.traceId;
          if (!traceId) {
            await fetch("http://localhost:18080/");
            await wait(500);
          }
        }
        assert.ok(traceId, "no request reached the webview feed");
        await ext.exports.dispatch({ type: "getTrace", traceId });
        const trace = ext.exports.posted("trace")?.last;
        assert.strictEqual(trace?.traceId, traceId);
        assert.ok(trace.spans?.length >= 2 && new Set(trace.spans.map((s) => s.node)).size >= 2, "trace should span gateway and api");
        const at = Date.now() - 5000;
        await ext.exports.dispatch({ type: "liveAt", at });
        await wait(1500);
        const rewound = ext.exports.posted("live").last.snapshot;
        assert.strictEqual(rewound.live, false, "rewind should post a snapshot that is not live");
        assert.ok(Math.abs(rewound.at - at) < 1500, `rewound to ${rewound.at}, asked ${at}`);
        await ext.exports.dispatch({ type: "liveAt", at: null });
        await wait(1500);
        assert.strictEqual(ext.exports.posted("live").last.snapshot.live, true, "back to live");

        // Load through the gateway, below its per-client rate limit: it holds, and the report is saved.
        const generators = () => execSync("docker ps -aq --filter label=dev.covise.load", { encoding: "utf8" }).trim();
        const report = await ext.exports.loadTest(root, 20, 10);
        assert.ok(report, "no load report");
        assert.strictEqual(report.target, "gateway");
        assert.ok(report.steps[0].verdict.ok, JSON.stringify(report.steps[0]));
        assert.ok(report.requests.some((r) => r.name === "GET /api/items"), JSON.stringify(report.requests));
        assert.ok(fs.readdirSync(path.join(root, ".covise", "benchmarks")).some((f) => f.endsWith("-load.json")), "report not saved");
        assert.strictEqual(generators(), "");
        // Chaos: a fault shows on the diagram while in effect, a real third party is refused,
        // and the stop below takes back what is still in effect.
        const latency = await ext.exports.injectFault(root, { kind: "latency", from: "api", to: "db", ms: 100, seconds: 120 });
        assert.strictEqual(latency?.summary, "api → db: +100 ms latency");
        await until("the fault on the diagram", async () => (ext.exports.posted("live").last.snapshot.faults ?? []).some((f) => f.id === latency.id && f.edge), 15000);
        await assert.rejects(ext.exports.injectFault(root, { kind: "stop", block: "partner" }), /real third party/);
        const paused = await ext.exports.injectFault(root, { kind: "pause", block: "cache", seconds: 120 });
        assert.strictEqual((await ext.exports.listFaults(root)).length, 2);
        assert.strictEqual(execSync(`docker inspect -f '{{.State.Status}}' ${paused.containers[0]}`, { encoding: "utf8" }).trim(), "paused");
        // Stopping the system while load runs: the load ends as stopped, nothing is left.
        const running = ext.exports.loadTest(root, 20, 120);
        await until("the generator", async () => generators() !== "", 30000);
        await ext.exports.dispatch({ type: "stop" });
        const stopped = await running;
        assert.strictEqual(stopped?.outcome, "cancelled", JSON.stringify(stopped?.outcome));
        assert.strictEqual(generators(), "");
        assert.strictEqual((await ext.exports.listFaults(root)).length, 0, "faults still recorded after stop");
        assert.strictEqual(execSync(`docker ps -aq --filter label=dev.covise.chaos=covise-chaos-${require("node:crypto").createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 10)}`, { encoding: "utf8" }).trim(), "", "fault helpers left after stop");
      } finally {
        await ext.exports.dispatch({ type: "stop" });
      }
      assert.strictEqual(ext.exports.runState(root), "stopped");
      assert.strictEqual(ps(), "");
    });
  }

  await check("a challenge starts only where there is no design, and opens its starter", async () => {
    await assert.rejects(ext.exports.startChallenge("front-door", folder.fsPath), /already has a design/);
    assert.ok(fs.readFileSync(path.join(folder.fsPath, "system.yaml"), "utf8").includes("partner"), "the existing design was changed");
    const dir = path.join(folder.fsPath, "challenge-tmp");
    fs.mkdirSync(dir, { recursive: true });
    try {
      assert.strictEqual(await ext.exports.startChallenge("front-door", dir), dir);
      assert.ok(fs.readFileSync(path.join(dir, "system.yaml"), "utf8").startsWith("version: 1\nname: front-door"));
    } finally {
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  if (process.env.COVISE_TEST_RUN === "1") {
    // Last: VS Code closes after this. The runner checks that closing took this fault back.
    await check("leaves the stack running with a 600 s fault, for the close check", async () => {
      const root = folder.fsPath;
      await vscode.commands.executeCommand("vscode.openWith", systemUri, "covise.designer");
      await wait(1500);
      await ext.exports.dispatch({ type: "run" });
      assert.strictEqual(ext.exports.runState(root), "running");
      const paused = await ext.exports.injectFault(root, { kind: "pause", block: "cache", seconds: 600 });
      fs.writeFileSync(`${process.env.COVISE_TEST_REPORT}.close.json`, JSON.stringify({ root, container: paused.containers[0] }));
    });
  }
  fs.writeFileSync(process.env.COVISE_TEST_REPORT, results.join("\n") + "\n");
  if (results.some((r) => r.startsWith("FAIL"))) throw new Error(results.join("\n"));
};
