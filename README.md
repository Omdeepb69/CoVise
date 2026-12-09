# Covise: system design studio for VS Code

Draw a system on a canvas inside VS Code, and Covise generates the
production-shaped Python services, Docker setup and wiring for it. Every block
and connection also explains how it behaves, so you learn system design by
building real systems.

`system.yaml` is the single source of truth. The canvas is a view of that file,
so you can review diffs, edit by hand, and keep the design in git next to the
code.

## What works today (Phases 1 and 2)

| Area | Included |
| --- | --- |
| Blocks | Nginx gateway, FastAPI service, background worker, PostgreSQL, Redis, RabbitMQ, Kafka (KRaft), S3 object storage (SeaweedFS locally) |
| Canvas | Drag from the library, drag to connect (only valid connections are accepted, and each one is explained), rename, configure, delete, tidy layout, minimap, starter patterns |
| Inspector | Configuration generated from each block's schema, connection settings, a Learn tab (use it when, avoid it when, pitfalls, how it scales), design notes |
| Design review | Live lint: queue without consumer, idle worker, connection-pool budget across replicas, shared database, synchronous call cycles and deep chains, single replica, duplicate routes. Findings appear on the canvas and in VS Code's Problems panel. |
| Code generation | Per service: settings, structured JSON logging, startup retries, typed clients and publishers, health and readiness checks, request-id propagation, Alembic migrations as a one-shot job, quorum queues with dead-lettering, Kafka consumer groups with a dead-letter topic, multi-stage non-root Dockerfiles |
| Run | `docker compose up --build --wait` from the toolbar, with healthchecks and dependency ordering |
| Live view | While the system runs, the diagram is the dashboard. Every block shows health, replicas and its key number (rate and p95, queue depth, consumer lag, pool use, cache hit rate). Every connection shows its rate, latency and failure rate, with dots moving at the speed of the traffic. Calls the diagram does not declare appear as dashed "not on diagram" edges. |
| Activity panel | Recent requests with a waterfall, and **Replay on diagram** to watch one request hop block by block. Logs from every container, filterable by block, level, text and request. Events for crashes, restarts, failing health checks, error spikes and dead letters. A 15-minute timeline you can drag to rewind the whole view. |
| Live inspector | Per block: p50/p95/p99, failures, queues, lag and gauges, with a plain-language reading of what the numbers mean and what to try. |

### Generated code ownership

| Path | Owner |
| --- | --- |
| `services/<name>/gen/`, `docker-compose.yml`, `infra/` | Covise. Rewritten on every generate. Hand edits are detected and kept, never silently overwritten. |
| `services/<name>/app/`, `requirements.txt`, `migrations/versions/` | You. Created once and never overwritten. New consume connections append a handler stub. |

## Install

You need:

| Requirement | Needed for |
| --- | --- |
| [VS Code](https://code.visualstudio.com) 1.100 or newer, with its `code` command on your PATH | Installing and using Covise. On macOS, open VS Code and run "Shell Command: Install 'code' command in PATH" from the Command Palette. |
| [Node.js](https://nodejs.org) 20 or newer, and [Git](https://git-scm.com) | Building it from source. |
| [Docker](https://docs.docker.com/get-docker/) with Compose v2 | Running a design. Designing and generating code work without it. |
| [uv](https://docs.astral.sh/uv/getting-started/installation/) (or a Python with `libcst`) | Code analysis: findings in your code, code lenses, and finding routes for load tests. |

Then:

```sh
git clone https://github.com/Omdeepb69/CoVise.git
cd CoVise
./scripts/setup.sh
```

The script does the following:
1. Checks the requirements, and says what is missing and where to get it.
2. Installs dependencies and builds `covise.vsix`.
3. Installs it into VS Code.
4. Downloads the two Docker images that load tests and network faults use: the k6 load
   generator, pinned by digest, and `nginx:1.29-alpine`.

Options:
- `--skip-images` skips step 4.
- `--build-only` builds `covise.vsix` without installing it.

On Windows, run the script from Git Bash or WSL.

To install by hand instead:

```sh
npm ci
npm run package                     # builds covise.vsix
code --install-extension covise.vsix
```

To update later, run `git pull`, then `./scripts/setup.sh` again.

## Use it

Open an empty folder in VS Code and run **Covise: New System**, or open any `system.yaml` and
click **Open in Designer**.

Working with an AI agent? Connect it with **Covise: Connect an AI Agent (MCP)**:
it can then edit the design, generate, run, and read live metrics and traces.
See [Covise for AI agents](docs/mcp.md).

Covise also checks your Python code against the design (a removed connection the code still uses, a
connection no code uses, calls around the diagram): see [code analysis](docs/code-analysis.md).

To see what traffic does to your system, benchmark it: Covise finds the highest rate it sustains and
what breaks first. See [load tests and benchmarks](docs/load.md). To see what failures do,
crash, pause or slow parts of it on purpose: see [chaos testing](docs/chaos.md). To practise,
take a graded challenge or a mock system design interview: see [challenges and interview
mode](docs/challenges.md).

New here? Follow the [tutorial](docs/tutorial.md): you build a link shortener
with a gateway, two API replicas, Postgres, Redis, RabbitMQ and a worker,
watch it live, and break it on purpose.

### How the live view works

Generated services export OpenTelemetry traces to a collector container that is
part of every stack. The collector also scrapes RabbitMQ, Kafka, Postgres and
Redis, and forwards everything to the extension over OTLP/HTTP. The receiver
listens only on the Docker bridge address (never on all interfaces) and checks
a per-workspace bearer token. Logs are read from `docker compose logs`, and
container state from `docker compose ps` and `docker events`. Health checks
are excluded from tracing so an idle system really looks idle.

## Develop

```sh
npm run typecheck
npm test                 # unit tests: document ops, lint, codegen, writer safety
npm run test:ui          # drives the canvas in headless Chrome, plus an axe audit
npm run test:vscode      # loads the extension in an isolated VS Code instance (COVISE_TEST_RUN=1 also runs the stack in Docker)
npm run e2e              # generates a full 8-block system, boots it in Docker, checks data flows end to end
npm run e2e:load         # benchmarks a stack with a known capacity, and checks nothing is left running
npm run e2e:chaos        # injects every kind of fault into a real stack, measures its effect, checks it reverts
npm run e2e:challenges   # each challenge's starter fails and a known solution passes, on real stacks
npm run e2e:mcp          # the MCP server over stdio against a real stack: design, generate, run, metrics, traces, bottleneck, restart
npm run e2e:tutorial     # runs the tutorial project (examples/shortlinks) and checks every step of docs/tutorial.md
npm run dev:webview      # canvas in a browser: http://localhost:5199/harness.html (?theme=light, ?empty, ?live&history=90 for a simulated running system)
```

## Layout

```
packages/core       model schema, document ops (comment-preserving YAML), normalization, lint rules, host↔webview protocol
packages/blocks     block manifests: config schemas, protocols, learning content
packages/codegen    Python, Docker and nginx generators; safe file writer with an ownership manifest
packages/live       OTLP receiver, span→edge mapping, rolling aggregation and rewind, container logs and events
packages/webview    React + React Flow canvas (VS Code-themed), live overlays and activity panel
packages/extension  VS Code custom editor, diagnostics, generate and run commands
e2e/                Docker end-to-end test and UI test runner
```
