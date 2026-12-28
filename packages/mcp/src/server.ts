import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registry } from "@covise/blocks";
import { EDGE_CONFIG, uniqueId, type Op, type TraceSpan } from "@covise/core";
import { Project, ToolError, type DiagnosticOut } from "./project.js";
import { Runtime } from "./runtime.js";
import { analyzeProject } from "@covise/analysis";
import { pythonSymbols } from "@covise/codegen";
import { CALIBRATION, CHALLENGES, QUESTIONS, findQuestion, interviewPrompt, reviewDesign, challengeScenarioYaml, findChallenge, formatGrade, DEFAULT_SETTINGS, deriveScenario, formatEstimate, formatReport, LoadSession, parseScenarioFile, SCENARIO_FILE, ScenarioError, loadRunning, stopLoad, type Scenario } from "@covise/load";
import { ChaosError, ChaosRunner, clearChaos, FAULT_KINDS, type Fault } from "@covise/chaos";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { explainBottleneck, formatTrace, metrics } from "./summarize.js";

export const VERSION = "0.1.0";

type Content = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (value: unknown): Content => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const fail = (message: string): Content => ({ content: [{ type: "text", text: message }], isError: true });

async function guard(run: () => Promise<Content> | Content): Promise<Content> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ToolError || error instanceof ChaosError) return fail(error.message);
    return fail(`Unexpected error: ${(error as Error).message}`);
  }
}

/** Errors and warnings in full, information as a count: enough to see what an edit broke. */
function review(diagnostics: DiagnosticOut[]) {
  const serious = diagnostics.filter((d) => d.severity !== "info");
  return {
    errors: serious.filter((d) => d.severity === "error").length,
    warnings: serious.filter((d) => d.severity === "warning").length,
    notes: diagnostics.length - serious.length,
    issues: serious.map(({ severity, code, where, message }) => ({ severity, code, where, message })),
  };
}

/** Config fields as JSON Schema, without the noise. */
function fields(schema: z.ZodType) {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as { properties?: Record<string, Record<string, unknown>> };
  return Object.fromEntries(
    Object.entries(json.properties ?? {}).map(([name, p]) => [
      name,
      Object.fromEntries(
        Object.entries(p).filter(([k]) => ["type", "default", "minimum", "maximum", "enum", "description", "title", "pattern", "items"].includes(k)),
      ),
    ]),
  );
}

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]);

export interface ServerOptions {
  root: string;
  /** How long run waits for a healthy stack before returning "starting". */
  runWaitMs?: number;
}

export function createServer(options: ServerOptions): { server: McpServer; close: () => Promise<void> } {
  const project = new Project(options.root);
  const runtime = new Runtime(project);
  const server = new McpServer(
    { name: "covise", version: VERSION },
    {
      instructions:
        "Covise designs, generates and runs a distributed system described in system.yaml. Look before you change: get_system and list_blocks. " +
        "Every edit returns the design review (errors block generate). generate writes code (files under gen/ are regenerated; app/ files are the user's and never overwritten). " +
        "run starts it in Docker; then get_live_metrics, get_trace and explain_bottleneck read real telemetry.",
    },
  );

  const edit = (ops: Op[], extra: Record<string, unknown> = {}) => {
    project.edit(ops);
    return ok({ ...extra, review: review(project.diagnostics()) });
  };

  server.registerTool(
    "list_blocks",
    {
      title: "List block types",
      description: "The block types you can add, with their config fields (types, defaults, limits), and the options of each connection protocol. Pass type for one block's details and guidance.",
      inputSchema: { type: z.string().optional().describe("One block type, for its full details") },
      annotations: { readOnlyHint: true },
    },
    ({ type }) =>
      guard(() => {
        if (type) {
          const m = registry.get(type);
          if (!m) throw new ToolError(`No block type ${type}. Known: ${registry.all().map((x) => x.type).join(", ")}`);
          return ok({ type: m.type, label: m.label, category: m.category, technology: m.technology, description: m.description, serves: m.serves, calls: m.calls, config: fields(m.config), learn: m.learn });
        }
        return ok({
          blocks: registry.all().map((m) => ({ type: m.type, label: m.label, category: m.category, description: m.description, serves: m.serves, calls: m.calls, config: fields(m.config) })),
          connection_options: Object.fromEntries(Object.entries(EDGE_CONFIG).map(([p, schema]) => [p, fields(schema as z.ZodType)])),
        });
      }),
  );

  server.registerTool(
    "get_system",
    {
      title: "Read the design",
      description: "The system's blocks, connections (with their config) and design review findings.",
      annotations: { readOnlyHint: true },
    },
    () =>
      guard(() => {
        const system = project.system();
        return ok({
          name: system.name,
          blocks: system.nodes.map((n) => ({ id: n.id, type: n.type, config: n.config })),
          connections: system.edges.map((e) => ({ from: e.from, to: e.to, protocol: e.protocol, config: e.config })),
          review: review(project.diagnostics(system)),
        });
      }),
  );

  server.registerTool(
    "add_block",
    {
      title: "Add a block",
      description: "Add a block of a type from list_blocks. Returns its id and the design review.",
      inputSchema: {
        type: z.string(),
        id: z.string().optional().describe("Lowercase id (letters, digits, dashes). Defaults to the type's usual name."),
        config: z.record(z.string(), scalar).optional().describe("Config fields to set; the rest keep their defaults"),
      },
    },
    ({ type, id, config }) =>
      guard(() => {
        const m = registry.get(type);
        if (!m) throw new ToolError(`No block type ${type}. Known: ${registry.all().map((x) => x.type).join(", ")}`);
        const taken = Object.keys(project.text() ? project.model().nodes : {});
        if (id && taken.includes(id)) throw new ToolError(`A block named ${id} already exists.`);
        const nodeId = id ?? uniqueId(m.defaultId, taken);
        return edit([{ op: "addNode", id: nodeId, type, position: project.text() ? project.freePosition() : { x: 0, y: 0 }, ...(config ? { config } : {}) }], { id: nodeId });
      }),
  );

  server.registerTool(
    "remove_block",
    {
      title: "Remove a block",
      description: "Remove a block and every connection to or from it.",
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ id }) =>
      guard(() => {
        if (!(id in project.model().nodes)) throw new ToolError(`No block named ${id}.`);
        return edit([{ op: "removeNode", id }]);
      }),
  );

  server.registerTool(
    "rename_block",
    {
      title: "Rename a block",
      description: "Rename a block; its connections follow. Generated code moves to services/<new id> on the next generate.",
      inputSchema: { id: z.string(), to: z.string() },
    },
    ({ id, to }) => guard(() => edit([{ op: "renameNode", from: id, to }])),
  );

  server.registerTool(
    "connect",
    {
      title: "Connect two blocks",
      description:
        "Connect from (the caller, publisher or consumer) to to (what it uses). The protocol is inferred when only one fits. Consumers connect to the broker with config mode: consume.",
      inputSchema: {
        from: z.string(),
        to: z.string(),
        protocol: z.string().optional().describe("http, sql, redis, amqp, kafka, nats, s3, mongo, ws, search, cql or vector when several fit"),
        config: z.record(z.string(), scalar).optional().describe("Connection options, see list_blocks connection_options"),
      },
    },
    ({ from, to, protocol, config }) =>
      guard(() => {
        const nodes = project.model().nodes;
        for (const id of [from, to]) if (!(id in nodes)) throw new ToolError(`No block named ${id}.`);
        return edit([{ op: "addEdge", from, to, ...(protocol ? { protocol } : {}), ...(config ? { config } : {}) }]);
      }),
  );

  server.registerTool(
    "disconnect",
    {
      title: "Remove a connection",
      description: "Remove the connection from -> to. name picks the queue, topic or subject when there are several.",
      inputSchema: { from: z.string(), to: z.string(), name: z.string().optional() },
      annotations: { destructiveHint: true },
    },
    ({ from, to, name }) => guard(() => edit([{ op: "removeEdge", index: project.edgeIndex(from, to, name) }])),
  );

  server.registerTool(
    "configure",
    {
      title: "Change a setting",
      description:
        "Set one config field of a block (pass block) or of a connection (pass from and to, and name for a queue, topic or subject when there are several). value null restores the default.",
      inputSchema: {
        block: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        name: z.string().optional(),
        key: z.string(),
        value: scalar,
      },
    },
    ({ block, from, to, name, key, value }) =>
      guard(() => {
        if (block) {
          if (!(block in project.model().nodes)) throw new ToolError(`No block named ${block}.`);
          return edit([{ op: "setNodeConfig", id: block, key, value }]);
        }
        if (!from || !to) throw new ToolError("Pass block, or from and to for a connection.");
        return edit([{ op: "setEdgeConfig", index: project.edgeIndex(from, to, name), key, value }]);
      }),
  );

  server.registerTool(
    "lint",
    {
      title: "Review the design",
      description: "Every design review finding, with the explanation of each.",
      annotations: { readOnlyHint: true },
    },
    () => guard(() => ok(project.diagnostics())),
  );

  server.registerTool(
    "analyze_code",
    {
      title: "Check the code against the design",
      description:
        "Parse the Python code in services/<block>/app (never runs it) and compare it with system.yaml. Returns findings (code that uses connections the design no longer has, connections the code never uses, calls that bypass the diagram, calls to routes the target does not serve, missing handlers) and, per service, the facts found: routes, calls through generated clients, publishers, and handlers, each with file and line. Only Python blocks are analyzed. Needs uv or a Python with libcst.",
      inputSchema: { facts: z.boolean().optional().describe("Also return the facts per service (default true)") },
      annotations: { readOnlyHint: true },
    },
    ({ facts }) =>
      guard(async () => {
        const a = await analyzeProject(project.root, project.system());
        if (!a.available) return fail(a.runner);
        const services = facts === false ? undefined : Object.fromEntries(
          Object.entries(a.facts!.services).map(([id, f]) => [
            id,
            {
              unparsed: f.files.filter((x) => !x.ok),
              routes: f.routes.map((r) => ({ method: r.method, path: r.path === null ? null : `${r.prefix}${r.path}`, function: r.function, at: `${r.file}:${r.line}` })),
              calls: f.calls.map((c) => ({ via: c.via, method: c.method, path: c.path, function: c.function, at: `${c.file}:${c.line}` })),
              publishes: [...new Set(f.uses.filter((u) => u.name.startsWith("gen.messaging.")).map((u) => u.name.slice("gen.messaging.".length)))],
              own_clients: f.raw.map((r) => ({ kind: r.kind, url: r.url, at: `${r.file}:${r.line}` })),
            },
          ]),
        );
        return ok({ analyzed_with: a.runner, findings: a.findings, ...(services ? { services } : {}) });
      }),
  );

  server.registerTool(
    "generate",
    {
      title: "Generate code",
      description:
        "Write the services, Dockerfiles and docker-compose.yml. Files under gen/ are regenerated; scaffold files (app/, requirements.txt) are created once and never overwritten. Files you edited under gen/ are kept unless force is true.",
      inputSchema: { force: z.boolean().optional().describe("Overwrite generated files that were edited by hand") },
    },
    ({ force }) =>
      guard(async () => {
        const result = await project.generate(force ?? false);
        if (!result.ok) return fail(JSON.stringify({ generated: false, reason: "The design has errors.", review: review(result.diagnostics) }, null, 2));
        const r = result.report!;
        return ok({
          generated: true,
          written: r.written.length,
          created_once_now_yours: r.created,
          appended_stubs: r.appended,
          removed: r.removed,
          kept_because_edited: r.conflicts,
          unchanged: r.unchanged.length,
        });
      }),
  );

  server.registerTool(
    "run",
    {
      title: "Run the system",
      description:
        "Build and start the generated system in Docker and receive its telemetry. Returns once healthy or after wait_seconds (then poll status). If it already runs, applies what changed since (after generate): only containers whose code or settings changed are rebuilt and restarted.",
      inputSchema: { wait_seconds: z.number().int().min(0).max(600).optional().describe("Default 45") },
    },
    ({ wait_seconds }) => guard(async () => ok(await runtime.run((wait_seconds ?? (options.runWaitMs ?? 45_000) / 1000) * 1000))),
  );

  server.registerTool(
    "status",
    {
      title: "Run status",
      description: "Whether the system is starting, running, stopped or failed, with every container's state and health.",
      annotations: { readOnlyHint: true },
    },
    () =>
      guard(async () => {
        const s = await runtime.status();
        return ok({ ...s, containers: s.containers.map((c) => ({ name: c.name, block: c.node ?? c.service, ...(c.role ? { role: c.role } : {}), state: c.state, ...(c.health ? { health: c.health } : {}), ...(c.state === "exited" ? { exit_code: c.exitCode } : {}) })) });
      }),
  );

  server.registerTool(
    "stop",
    {
      title: "Stop the system",
      description: "Stop and remove every container of the system. Volumes (database data) are kept.",
      annotations: { destructiveHint: true },
    },
    () =>
      guard(async () => {
        // Load first: a generator on the stack's network keeps it from being removed.
        if (loads.running) await loads.cancel();
        await stopLoad(project.root); // also one VS Code started
        // Nothing stays paused or slowed, whoever injected it.
        await clearChaos(project.root);
        return ok(await runtime.stop());
      }),
  );

  const loads = new LoadSession(project.root, async () => runtime.live());
  const scenario = async (target?: string): Promise<Scenario> => {
    const system = project.system();
    const analysis = await analyzeProject(project.root, system);
    if (!analysis.available || !analysis.facts) throw new ToolError(`Finding the routes to load needs code analysis: ${analysis.runner}`);
    const services = pythonSymbols(system);
    const file = join(project.root, SCENARIO_FILE);
    try {
      if (existsSync(file)) {
        const s = parseScenarioFile(readFileSync(file, "utf8"), system, services, analysis.facts);
        if (target && s.target !== target) throw new ToolError(`${SCENARIO_FILE} sends load to ${s.target}; edit it to change the target.`);
        return s;
      }
      return deriveScenario(system, services, analysis.facts, target);
    } catch (e) {
      if (e instanceof ScenarioError) throw new ToolError(e.message);
      throw e;
    }
  };
  const mixOf = (s: Scenario) => ({ target: s.target, from: s.source, requests: s.requests.map((r) => r.name), left_out: s.skipped });
  const loadStatus = () => {
    if (loads.state === "idle") return { state: "idle", hint: "Start one with benchmark or load_test." };
    const steps = loads.steps.map((s) => ({
      asked_rps: s.rate,
      done_rps: Math.round(s.result.achieved),
      p95_ms: Math.round(s.result.p95),
      error_rate: Math.round(s.result.errorRate * 1000) / 1000,
      verdict: s.verdict.ok ? "ok" : s.verdict.why,
    }));
    return {
      state: loads.state,
      kind: loads.kind,
      ...(loads.current ? { now: { asked_rps: loads.current.rate, seconds_left: Math.max(0, Math.round(loads.current.seconds - (Date.now() - loads.current.startedAt) / 1000)) } } : {}),
      steps,
      ...(loads.error ? { error: loads.error } : {}),
      ...(loads.kind === "challenge" && loads.grade ? { grade: { ...loads.grade, report: formatGrade(loads.grade, findChallenge(loads.grade.challenge)) } } : {}),
      ...(loads.report ? { report: formatReport(loads.report), sustained_rps: loads.report.sustained, outcome: loads.report.outcome } : {}),
      ...(loads.report?.estimate?.capacity !== undefined ? { predicted_rps: loads.report.estimate.capacity, ...(loads.report.agrees !== undefined ? { prediction_agrees: loads.report.agrees } : {}) } : {}),
    };
  };
  const startLoad = (run: () => Promise<unknown>) => {
    // Runs in the background; load_status reports progress and the result.
    run().catch(() => undefined);
  };

  server.registerTool(
    "benchmark",
    {
      title: "Benchmark the running system",
      description: `Find the highest request rate the running system sustains: steps of fixed-rate load (requests arrive at that rate whether or not the system keeps up), growing until p95 latency or the error rate passes the limit, then narrowing in. Returns at once; poll load_status (a step takes about ${DEFAULT_SETTINGS.warmupSeconds + DEFAULT_SETTINGS.measureSeconds} s, a benchmark a few minutes). The request mix comes from ${SCENARIO_FILE} next to system.yaml, else from the GET routes the code serves (routes that call third parties are left out). The result names what broke first, with the live view's evidence and CPU per block. Measured on this machine: it compares designs, it does not predict production capacity.`,
      inputSchema: {
        target: z.string().optional().describe("Block to send load to: a gateway (default) or a Python service, directly on the internal network"),
        p95_ms: z.number().positive().optional().describe(`p95 latency limit (default ${DEFAULT_SETTINGS.limits.p95Ms})`),
        max_error_rate: z.number().min(0).max(1).optional().describe(`Error share limit, 0..1 (default ${DEFAULT_SETTINGS.limits.errorRate})`),
        start_rps: z.number().int().positive().optional().describe(`First step (default ${DEFAULT_SETTINGS.start})`),
        max_rps: z.number().int().positive().optional().describe(`Never ask for more (default ${DEFAULT_SETTINGS.max})`),
      },
    },
    ({ target, p95_ms, max_error_rate, start_rps, max_rps }) =>
      guard(async () => {
        if (loads.running) throw new ToolError("A load test is already running. Check load_status, or stop_load.");
        if (await loadRunning(project.root)) throw new ToolError("A load test is already running for this system, started by another tool (VS Code or another agent). stop_load stops it.");
        const s = await scenario(target);
        const settings = {
          ...DEFAULT_SETTINGS,
          limits: { p95Ms: p95_ms ?? DEFAULT_SETTINGS.limits.p95Ms, errorRate: max_error_rate ?? DEFAULT_SETTINGS.limits.errorRate },
          start: start_rps ?? DEFAULT_SETTINGS.start,
          max: max_rps ?? DEFAULT_SETTINGS.max,
        };
        startLoad(() => loads.benchmark(s, project.system(), settings));
        return ok({ started: "benchmark", mix: mixOf(s), limits: settings.limits, next: "Poll load_status." });
      }),
  );

  server.registerTool(
    "load_test",
    {
      title: "Send load to the running system",
      description: `Send a fixed rate of requests for a while (same mix as benchmark), to watch what it does: read get_live_metrics and explain_bottleneck while it runs. Returns at once; poll load_status.`,
      inputSchema: {
        rps: z.number().int().positive().max(20000).describe("Requests per second"),
        seconds: z.number().int().min(5).max(600).describe("How long"),
        target: z.string().optional().describe("Block to send load to: a gateway (default) or a Python service"),
      },
    },
    ({ rps, seconds, target }) =>
      guard(async () => {
        if (loads.running) throw new ToolError("A load test is already running. Check load_status, or stop_load.");
        if (await loadRunning(project.root)) throw new ToolError("A load test is already running for this system, started by another tool (VS Code or another agent). stop_load stops it.");
        const s = await scenario(target);
        startLoad(() => loads.load(s, project.system(), rps, seconds));
        return ok({ started: "load_test", rps, seconds, mix: mixOf(s), next: "Poll load_status; read get_live_metrics meanwhile." });
      }),
  );

  server.registerTool(
    "estimate_capacity",
    {
      title: "Predict the capacity from the design",
      description: `Predict how many requests per second the running design holds, and what limits it first: the gateway's rate limit, a database connection pool, Python processes, a queue's consumers. Sends a light calibration load (${CALIBRATION.rate} req/s for ${CALIBRATION.seconds} s, same mix as benchmark) to measure each route's time, then, if the system has room, up to ${CALIBRATION.cpuRate} req/s to measure each container's CPU; then works out every limit as a formula over labelled inputs (config, measured, assumed). With expected_rps, says how loaded each limit would be. Compare with benchmark, whose report includes the same prediction and whether the measurement agrees.`,
      inputSchema: {
        expected_rps: z.number().positive().optional().describe("The rate you expect at the entry, to see each limit's load"),
        target: z.string().optional().describe("Block the requests enter: a gateway (default) or a Python service"),
      },
    },
    ({ expected_rps, target }) =>
      guard(async () => {
        if (loads.running) throw new ToolError("A load test is already running. Check load_status, or stop_load.");
        if (await loadRunning(project.root)) throw new ToolError("A load test is already running for this system, started by another tool. stop_load stops it.");
        const s = await scenario(target);
        const r = await loads.estimate(s, project.system(), expected_rps);
        if (!r.estimate) throw new ToolError(`Could not read the live view to measure route times. ${r.outcome === "cancelled" ? "The calibration was stopped." : ""}`);
        const e = r.estimate;
        return ok({
          predicted_rps: e.capacity ?? null,
          limited_by: e.binding ? { kind: e.binding.kind, where: e.binding.connection ?? e.binding.block, formula: e.binding.formula } : null,
          ...(e.expected ? { at_expected_rate: e.expected.load.map((l) => ({ where: l.limit.connection ?? l.limit.block, kind: l.limit.kind, capacity_rps: Math.round(l.limit.capacity), utilization: Math.round(l.utilization * 100) / 100 })) } : {}),
          report: formatEstimate(e),
          next: "benchmark measures the real limit and says whether it agrees.",
        });
      }),
  );

  const challengeArg = z.string().describe(`Challenge id: ${CHALLENGES.map((c) => c.id).join(", ")}`);
  const challenge = (id: string) => {
    const c = findChallenge(id);
    if (!c) throw new ToolError(`No challenge "${id}". list_challenges shows them.`);
    return c;
  };

  server.registerPrompt(
    "interview",
    {
      title: "System design interview",
      description: `A mock system design interview: the agent asks a question, you design on the Covise canvas, and it probes your design with load and faults. Questions: ${QUESTIONS.map((q) => q.id).join(", ")}.`,
      argsSchema: { question: z.string().optional().describe(`One of: ${QUESTIONS.map((q) => q.id).join(", ")} (default: a random one)`) },
    },
    ({ question }) => {
      const q = question ? findQuestion(question) : QUESTIONS[Math.floor(Math.random() * QUESTIONS.length)];
      if (!q) throw new Error(`No question "${question}". Choose one of: ${QUESTIONS.map((x) => x.id).join(", ")}.`);
      return { description: q.title, messages: [{ role: "user", content: { type: "text", text: interviewPrompt(q) } }] };
    },
  );

  server.registerTool(
    "interview_questions",
    {
      title: "Interview questions",
      description: "The system design questions interview mode can ask (the interview prompt runs one).",
      annotations: { readOnlyHint: true },
    },
    () => guard(() => ok({ questions: QUESTIONS.map((q) => ({ id: q.id, title: q.title })), how: "Use the interview prompt with one of these ids." })),
  );

  server.registerTool(
    "interview_review",
    {
      title: "Review a design for an interview question",
      description: "What the current design covers of an interview question's rubric, item by item, with the evidence from the diagram. For the interviewer: ask about gaps without naming the answer.",
      inputSchema: { question: z.string().describe(`One of: ${QUESTIONS.map((q) => q.id).join(", ")}`) },
      annotations: { readOnlyHint: true },
    },
    ({ question }) =>
      guard(() => {
        const q = findQuestion(question);
        if (!q) throw new ToolError(`No question "${question}". interview_questions lists them.`);
        return ok(reviewDesign(q, project.system()));
      }),
  );

  server.registerTool(
    "list_challenges",
    {
      title: "Challenges",
      description: "Design challenges with automatic grading: a situation, a goal under load (and sometimes a fault), and a starting design that does not meet it yet. Fix the design, then grade_challenge.",
      annotations: { readOnlyHint: true },
    },
    () => guard(() => ok({ challenges: CHALLENGES.map((c) => ({ id: c.id, title: c.title, goal: c.goal })) })),
  );

  server.registerTool(
    "start_challenge",
    {
      title: "Start a challenge",
      description: "Write a challenge's starting design to system.yaml, and return its brief, goal and what will be measured. Only in a project with no design yet: an existing design is never replaced. Then generate and run it, and change the design until grade_challenge passes.",
      inputSchema: { id: challengeArg },
    },
    ({ id }) =>
      guard(() => {
        const c = challenge(id);
        project.start(c.starter);
        return ok({
          id: c.id,
          title: c.title,
          brief: c.brief,
          goal: c.goal,
          measured: { target: c.target, requests: c.requests.map((r) => `${r.method} ${r.path}${c.requests.length > 1 ? ` ×${r.weight}` : ""}`), rps: c.rate, phases: c.phases.map((p) => ({ name: p.name, seconds: p.seconds, ...(p.fault ? { fault: p.fault } : {}), targets: p.slos })) },
          ...(c.rules?.length ? { rules: c.rules.map((r) => r.why) } : {}),
          next: "generate, run, then grade_challenge to see where it stands. challenge_hint gives hints one at a time.",
        });
      }),
  );

  server.registerTool(
    "challenge_hint",
    {
      title: "A hint for a challenge",
      description: "Hints for a challenge, most general first: they point at the concept, not the answer.",
      inputSchema: { id: challengeArg, number: z.number().int().min(1).optional().describe("Which hint, from 1 (default)") },
      annotations: { readOnlyHint: true },
    },
    ({ id, number }) =>
      guard(() => {
        const c = challenge(id);
        const n = Math.min(number ?? 1, c.hints.length);
        return ok({ hint: c.hints[n - 1], number: n, of: c.hints.length });
      }),
  );

  server.registerTool(
    "grade_challenge",
    {
      title: "Grade a challenge",
      description: "Grade the running design against a challenge: sends the challenge's load phase by phase, injecting its faults, and checks every target. Takes about a minute; runs in the background, poll load_status (its grade field). The result is saved in .covise/challenges/.",
      inputSchema: { id: challengeArg },
    },
    ({ id }) =>
      guard(async () => {
        const c = challenge(id);
        if (loads.running) throw new ToolError("A load test is already running. Check load_status, or stop_load.");
        if (await loadRunning(project.root)) throw new ToolError("A load test is already running for this system, started by another tool. stop_load stops it.");
        if (!(await runtime.live())) throw new ToolError("The system is not running under Covise. generate, then run it first.");
        const system = project.system();
        const analysis = await analyzeProject(project.root, system);
        if (!analysis.available || !analysis.facts) throw new ToolError(`Grading needs code analysis: ${analysis.runner}`);
        let s: Scenario;
        try {
          s = parseScenarioFile(challengeScenarioYaml(c), system, pythonSymbols(system), analysis.facts);
        } catch (e) {
          throw new ToolError(`The design does not serve this challenge's requests: ${(e as Error).message}`);
        }
        startLoad(() => loads.challenge(c, s, system, chaos));
        const seconds = c.phases.reduce((a, p) => a + p.seconds + 10, 0);
        return ok({ started: c.id, about_seconds: seconds, next: "Poll load_status: its grade field fills in phase by phase." });
      }),
  );

  server.registerTool(
    "load_status",
    {
      title: "Load test progress and result",
      description: "The running or last load test or benchmark: the step now, each finished step (asked and completed requests per second, p95, errors, verdict) and, when done, the report.",
      annotations: { readOnlyHint: true },
    },
    () => guard(() => ok(loadStatus())),
  );

  server.registerTool(
    "stop_load",
    {
      title: "Stop the load",
      description: "Stop the running load test or benchmark at once, also one started by another tool. Finished steps are kept in the report.",
    },
    () =>
      guard(async () => {
        if (loads.running) {
          await loads.cancel();
          return ok({ stopped: true });
        }
        // Started by another tool: its generator is found by label.
        if (await stopLoad(project.root)) return ok({ stopped: true, started_by: "another tool (VS Code or another agent)" });
        return ok({ stopped: false, reason: "No load test is running." });
      }),
  );

  const chaos = new ChaosRunner(project.root);
  // Faults whose time ran out while no tool was watching (one exited mid-fault) are reverted now.
  void chaos.reconcile().catch(() => undefined);
  chaos.watch();
  const faultOut = (f: Fault) => ({
    id: f.id,
    kind: f.kind,
    ...(f.node ? { block: f.node } : { from: f.from, to: f.to }),
    what: f.summary,
    seconds_left: Math.max(0, Math.round((f.expiresAt - Date.now()) / 1000)),
    ...(f.by !== process.pid ? { injected_by: "another tool (VS Code or another agent)" } : {}),
  });

  server.registerTool(
    "inject_fault",
    {
      title: "Break something on purpose",
      description:
        "Chaos testing on the running system. On a block: crash (kill one replica; it comes back when the fault ends), stop (all replicas), pause (freeze it: it accepts connections but answers nothing). On a connection from one block to another: latency (added delay on what the caller sends, so each request gains it once) or loss (share of packets dropped). Every fault reverts by itself after `seconds`; clear_faults takes it back sooner. Watch the effect with get_live_metrics, explain_bottleneck and load_test. Real third parties are refused.",
      inputSchema: {
        kind: z.enum(FAULT_KINDS as [string, ...string[]]).describe("crash, stop, pause (a block) or latency, loss (a connection)"),
        block: z.string().optional().describe("crash, stop, pause: the block"),
        from: z.string().optional().describe("latency, loss: the calling block"),
        to: z.string().optional().describe("latency, loss: the called block"),
        ms: z.number().int().optional().describe("latency: added delay, 1 to 5000 ms"),
        jitter_ms: z.number().int().optional().describe("latency: random spread, up to ms"),
        percent: z.number().int().optional().describe("loss: share of packets dropped, 1 to 100"),
        seconds: z.number().int().optional().describe("How long before it reverts, 5 to 600 (default 60; crash 10)"),
      },
    },
    ({ kind, block, from, to, ms, jitter_ms, percent, seconds }) =>
      guard(async () => {
        if (!(await runtime.live())) throw new ToolError("The system is not running under Covise. Start it with run first.");
        const f = await chaos.inject(project.system(), { kind: kind as Fault["kind"], block, from, to, ms, jitterMs: jitter_ms, percent, seconds });
        return ok({ injected: faultOut(f), next: "Watch get_live_metrics and explain_bottleneck; list_faults shows what is in effect, clear_faults takes it back." });
      }),
  );

  server.registerTool(
    "list_faults",
    {
      title: "Faults in effect",
      description: "Faults injected on the running system and still in effect, by any tool, with the seconds left. Expired ones are reverted first.",
      annotations: { readOnlyHint: true },
    },
    () => guard(async () => ok({ faults: (await chaos.list()).map(faultOut) })),
  );

  server.registerTool(
    "clear_faults",
    {
      title: "Take faults back",
      description: "Revert one fault (by id) or every fault, also ones another tool injected: restart what was crashed or stopped, unpause, remove network delay and loss.",
      inputSchema: { id: z.string().optional().describe("One fault's id; all when left out") },
    },
    ({ id }) => guard(async () => ok({ cleared: (await chaos.clear(id)).map((f) => ({ id: f.id, what: f.summary })) })),
  );

  const live = async () => {
    const reader = await runtime.live();
    if (!reader) throw new ToolError("The system is not running under Covise. Start it with run (or Run in the VS Code designer).");
    return reader;
  };

  server.registerTool(
    "get_live_metrics",
    {
      title: "Live metrics",
      description:
        "Per block: health, replicas, requests served, queue depth, Kafka lag, pool use. Per connection: rate, p50/p95/p99 latency, error rate. Over the last minute of real traffic. Pass block for one block and its connections.",
      inputSchema: { block: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ block }) =>
      guard(async () => {
        const reader = await live();
        return ok({ source: reader.owner, ...metrics(await reader.snapshot(), project.system(), block) });
      }),
  );

  server.registerTool(
    "get_trace",
    {
      title: "One request's trace",
      description:
        "Every span of one request across blocks, in order, with its own time (self_ms) and errors. Pass trace_id, or pick: slowest, latest or latest_error among recent requests.",
      inputSchema: {
        trace_id: z.string().optional(),
        pick: z.enum(["slowest", "latest", "latest_error"]).optional(),
        through: z.string().optional().describe("Only consider requests that reached this block"),
      },
      annotations: { readOnlyHint: true },
    },
    ({ trace_id, pick, through }) =>
      guard(async () => {
        const reader = await live();
        let id = trace_id;
        if (!id) {
          const recent = (await reader.summaries()).filter((t) => t.spanCount > 1 && (!through || t.nodes.includes(through)));
          const chosen =
            pick === "slowest"
              ? [...recent].sort((a, b) => b.durationMs - a.durationMs)[0]
              : pick === "latest_error"
                ? [...recent].reverse().find((t) => t.errorCount > 0)
                : recent.at(-1);
          if (!chosen) throw new ToolError(pick === "latest_error" ? "No recent request had an error." : "No requests traced yet. Send some traffic first.");
          id = chosen.traceId;
        }
        const spans = await reader.trace(id);
        if (!spans?.length) throw new ToolError(`No trace ${id} in the recent history.`);
        return ok(formatTrace(id, spans));
      }),
  );

  server.registerTool(
    "explain_bottleneck",
    {
      title: "Explain the bottleneck",
      description:
        "What limits the system now, from live evidence: where the slowest recent requests spend their own time (a block, or a connection it waits on), failing connections, saturated pools, growing backlogs, unhealthy blocks. Each finding has its numbers and example trace ids.",
      annotations: { readOnlyHint: true },
    },
    () =>
      guard(async () => {
        const reader = await live();
        const [snapshot, summaries] = await Promise.all([reader.snapshot(), reader.summaries()]);
        const slowest = summaries.filter((t) => t.spanCount > 1).sort((a, b) => b.durationMs - a.durationMs).slice(0, 20);
        const traces = new Map<string, TraceSpan[]>();
        await Promise.all(
          slowest.map(async (t) => {
            const spans = await reader.trace(t.traceId);
            if (spans) traces.set(t.traceId, spans);
          }),
        );
        return ok(explainBottleneck(snapshot, project.system(), summaries, traces));
      }),
  );

  void runtime.adopt().catch((error: Error) => process.stderr.write(`[covise-mcp] could not watch the running system: ${error.message}\n`));
  return {
    server,
    close: async () => {
      // Never leave a generator running after this server is gone.
      if (loads.running) await loads.cancel();
      // Faults this server injected end with it; network faults would end on time regardless.
      await chaos.releaseOwn().catch(() => undefined);
      chaos.dispose();
      await runtime.close();
    },
  };
}
