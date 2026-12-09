# Covise for AI agents (MCP)

Covise ships an MCP server, so an agent such as Claude Code can do what you do in
the designer: read and change the design, review it, generate the code, run the
system, and read its live metrics and traces.

## Connect it

In VS Code, run **Covise: Connect an AI Agent (MCP)**. It copies a command like
this one; run it in a terminal, in the folder where you start Claude Code (the
server is registered for that folder only, Claude Code's default "local"
scope):

```sh
claude mcp add covise -- node '<extension folder>/dist/covise-mcp.mjs' --root '/path/to/your/project'
```

`--root` is the folder that holds `system.yaml`. The path includes the
extension's version, so run the command again after updating the extension. Without VS Code, build the
server from this repository (`npm run build -w @covise/mcp`) and point the
command at `packages/mcp/dist/covise-mcp.mjs`. It needs Node.js 20 or later,
and Docker for `run`.

## Tools

| Tool | What it does |
| --- | --- |
| `list_blocks` | Block types with their settings (types, defaults, limits) and every connection option. With `type`, one block's full guidance. |
| `get_system` | Blocks, connections with their settings, and the design review. |
| `add_block`, `remove_block`, `rename_block` | Change the blocks. New blocks get a free spot on the canvas. |
| `connect`, `disconnect` | Change the connections. A connection is named by its ends, plus the queue or topic when there are several. |
| `configure` | Set one setting of a block or connection; `null` restores the default. |
| `lint` | Every design review finding, with its explanation. |
| `estimate_capacity` | Predict the requests per second the design holds and what limits it first, as formulas over config and measured route times. See [predicting the capacity](load.md#predicting-the-capacity). |
| `benchmark`, `load_test`, `load_status`, `stop_load` | Send real traffic to the running system: find the highest rate it sustains and what breaks first, or send one rate to watch what it does. Runs in the background; poll `load_status`. See [load tests and benchmarks](load.md). |
| `list_challenges`, `start_challenge`, `challenge_hint`, `grade_challenge` | Graded design challenges: a starting design, a goal under load and faults, and automatic grading. See [challenges](challenges.md). |
| `interview` (prompt), `interview_questions`, `interview_review` | A mock system design interview: the agent asks a question and reviews your design against a rubric. See [interview mode](challenges.md#interview-mode-mcp). |
| `inject_fault`, `list_faults`, `clear_faults` | Chaos testing: crash, stop or pause a block, or add latency or packet loss to a connection. Every fault reverts by itself; any tool can list and take back any fault. See [chaos testing](chaos.md). |
| `analyze_code` | Check the Python code in `services/<block>/app` against the design, and list its routes, calls, publishers and own clients with file and line. See [code analysis](code-analysis.md). |
| `generate` | Write the code. Your files (`app/`) are never overwritten; hand-edited generated files are kept unless `force`. |
| `run`, `status`, `stop` | Start the system in Docker (returns once healthy, or after `wait_seconds`; then poll `status`), follow it, stop it. |
| `get_live_metrics` | Per block: health, replicas, requests, queue depth, Kafka lag, pool use. Per connection: rate, p50/p95/p99, error rate. |
| `get_trace` | One request across blocks, span by span, with each span's own time. By id, or the slowest, latest or latest failing request. |
| `explain_bottleneck` | What limits the system now, ranked, with numbers and example traces: unhealthy blocks, failing connections, where the slowest requests spend their time, saturated pools, growing backlogs. Says so when there is too little traffic to tell. |

Every edit goes through the same code as the designer: comments in
`system.yaml` are kept, and values the designer would refuse (out of range, an
unknown type, a connection that cannot exist) are refused without touching the
file. Each edit returns the design review, so the agent sees what it broke.

The agent edits `system.yaml` on disk. If it is open in VS Code with saved
changes, the designer follows each edit. If you have unsaved changes, VS Code
does not reload the file and saving later conflicts with the agent's edits:
save before you let an agent change the design.

## Live data while VS Code runs the system

A running system sends its telemetry to one place: whoever started it, or last
attached to it. That process records itself in `.covise/live.json` (readable by
you only, and ignored by git) and serves its live data read-only on 127.0.0.1
with a token. Everyone else reads through it. So when you press Run in VS Code,
the agent's `get_live_metrics` reads the same numbers the canvas shows, and
`run` from the agent reports that VS Code already runs it instead of starting
a second copy.

If the agent's server started the system and then exits (the agent session
ended), the system keeps running. The next server listens on the same address
as soon as it starts, so nothing is restarted. Telemetry sent while no server
or VS Code window is listening is dropped.
