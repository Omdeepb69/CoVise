<p align="center"><img src="docs/images/logo.png" width="128" height="128" alt="The Covise logo: an open ring around two blocks whose connections converge on a third"></p>

# Covise: a system design studio for VS Code

Draw a system on a canvas in VS Code. Covise then:
- generates real Python services, Docker Compose and gateway config for it;
- runs the system on your machine;
- shows the running system live on the same diagram.

Then put it under pressure: send it load, break parts of it on purpose, and take graded
challenges. Every block and connection explains how it behaves, so you learn system design by
building and breaking real systems, not by reading about them.

![The live view: request rates and latencies on every block and connection, with one request's waterfall below](docs/images/live-view.png)

<sub>The live view during a run. This picture comes from the canvas's development harness, which
feeds it simulated traffic, including two injected faults (the paused cache and the extra 200 ms on
api → db). A real run shows your system's own traffic the same way.</sub>

## Contents

- [Why Covise](#why-covise)
- [Install](#install)
- [Quick start](#quick-start)
- [Features](#features)
- [The design file: system.yaml](#the-design-file-systemyaml)
- [Blocks](#blocks)
- [Commands](#commands)
- [Working with an AI agent (MCP)](#working-with-an-ai-agent-mcp)
- [Troubleshooting](#troubleshooting)
- [Develop](#develop)
- [Roadmap](#roadmap)
- [License](#license)

## Why Covise

System design is usually learnt from diagrams that never run. Covise closes that gap:

- **The diagram is the code's source of truth.** `system.yaml` describes blocks and connections.
  The canvas edits that file, keeping your comments, and the generator turns it into a project
  that runs.
- **What you draw is what runs.** A connection from `api` to `cache` becomes a typed Redis client
  in `api`'s generated code. A queue becomes a publisher, a consumer and a dead-letter queue.
- **You see the consequences.** While the system runs, every block and connection on the diagram
  shows its live rate, latency and failures, measured from real OpenTelemetry traces.
- **You test your understanding.** Benchmarks find the system's limit and what breaks first.
  Chaos tests show what a crash or a slow dependency does. Challenges grade your design under
  real load.

## Install

### Requirements

| Requirement | Needed for |
| --- | --- |
| [VS Code](https://code.visualstudio.com) 1.100 or newer, with its `code` command on your PATH | Installing and using Covise. On macOS, open VS Code and run "Shell Command: Install 'code' command in PATH" from the Command Palette. |
| [Node.js](https://nodejs.org) 20 or newer, and [Git](https://git-scm.com) | Building it from source. Not needed to install a ready-built release. |
| [Docker](https://docs.docker.com/get-docker/) with Compose v2 | Running a design. Designing and generating code work without it. |
| [uv](https://docs.astral.sh/uv/getting-started/installation/) (or a Python with `libcst`) | Code analysis: findings in your code, code lenses, and finding routes for load tests. |

Covise runs on Linux, macOS and Windows; on Windows, run the setup script from Git Bash or WSL.
It is tested on Linux. Docker Desktop on macOS and Windows has not been tested yet.

### Option 1: the setup script (recommended)

```sh
git clone https://github.com/Omdeepb69/CoVise.git
cd CoVise
./scripts/setup.sh
```

The script:
1. Checks the requirements, and says what is missing and where to get it.
2. Installs dependencies and builds `covise.vsix`.
3. Installs it into VS Code.
4. Downloads the two Docker images that load tests and network faults use: the k6 load
   generator, pinned by digest, and `nginx:1.29-alpine`.

| Option | Does |
| --- | --- |
| `--skip-images` | Skips step 4. |
| `--build-only` | Builds `covise.vsix` without installing it. |
| `CODE=/path/to/code ./scripts/setup.sh` | Uses a `code` command that is not on your PATH. |

To update later, run `git pull`, then `./scripts/setup.sh` again.

### Option 2: a ready-built release

Download `covise.vsix` from the latest release on the
[Releases page](https://github.com/Omdeepb69/CoVise/releases), then either:
- run `code --install-extension covise.vsix`; or
- in VS Code, open the Extensions view, click **⋯** at its top right, choose **Install from
  VSIX…** and pick the file.

### Option 3: by hand

```sh
npm ci
npm run package                     # builds covise.vsix
code --install-extension covise.vsix
```

## Quick start

1. **Open an empty folder** in VS Code (File → Open Folder).
2. **Create a design:** run **Covise: New System** from the Command Palette (Ctrl+Shift+P, or
   Cmd+Shift+P on a Mac). It creates `system.yaml` and opens the designer.
3. **Add blocks:** drag them from the library on the left, or pick a starter pattern on the
   empty canvas.
4. **Connect them:** drag from one block's edge to another. Only connections that make sense are
   accepted, and each one says what it means.
5. **Read the design review** on the right. It flags things like a queue nobody consumes, a
   single replica, or more database connections than Postgres allows.
6. **Click Generate.** Covise writes the services, Dockerfiles, `docker-compose.yml` and gateway
   config. Your own code goes in `services/<name>/app/`, which is never overwritten.
7. **Click Run.** The stack starts with `docker compose up`, then the diagram comes alive. Open
   `http://localhost:8080` (the gateway's port) and watch requests flow.

New to system design, or to Covise? Follow the [tutorial](docs/tutorial.md). You build a link
shortener with a gateway, two API replicas, Postgres, Redis, RabbitMQ and a worker, watch it
live, and break it on purpose. The finished project is in
[`examples/shortlinks`](examples/shortlinks).

## Features

### Design on a canvas

![The designer: the block library, the canvas, and the inspector for the selected api block](docs/images/designer.png)

| Area | Included |
| --- | --- |
| Canvas | Drag from the library, drag to connect (only valid connections are accepted, and each one is explained), rename, configure, delete, tidy layout, minimap, starter patterns. Light and dark themes follow VS Code's. |
| Inspector | Settings generated from each block's schema, connection settings, design notes, and a list of the block's connections. |
| Learn tab | For every block: what it is, when to use it and when not to, pitfalls, and how it scales. |
| Jump to code | Double-click a block to open its code beside the diagram (for a gateway or data store, its generated configuration). Double-click a connection to open the line that uses it: the `upstream` in nginx.conf, the handler that consumes a queue, the first route that uses the database. If no code uses it yet, the generated name to use opens instead. The inspector has the same **Open code** button. |
| Design review | Live checks: a queue without a consumer, an idle worker, the connection-pool budget across replicas, a shared database, synchronous call cycles and deep chains, a single replica, duplicate routes. Findings appear on the canvas and in VS Code's Problems panel. |

![The Learn tab for RabbitMQ: use it when, avoid it when, pitfalls, how it scales](docs/images/learn-tab.png)

### Generate real code

For each service, Covise generates:
- settings and structured JSON logging;
- startup retries, and health and readiness checks;
- typed clients and publishers for every connection;
- request-id propagation and OpenTelemetry tracing;
- Alembic migrations, run as a one-shot job;
- RabbitMQ quorum queues with dead-lettering, and Kafka consumer groups with a dead-letter topic;
- multi-stage Dockerfiles that run as a non-root user, on a read-only filesystem, without Linux capabilities;
- optional logins: JSON Web Tokens your own `/login` issues, or an identity provider's (Keycloak, Auth0...);
- `.env.example`, listing every secret the system reads, so real values never go into generated files.

Connections can ask for production patterns, and the generated code implements them:
- timeouts and retries on HTTP calls, and a circuit breaker;
- idempotency keys on POST and PATCH;
- a transactional outbox for messages that must not be lost.

The generated Python passes ruff and compiles on Python 3.12.

#### Who owns which file

| Path | Owner |
| --- | --- |
| `services/<name>/gen/`, `docker-compose.yml`, `infra/` | Covise. Rewritten on every generate. Hand edits are detected and kept, never silently overwritten. |
| `services/<name>/app/`, `requirements.txt`, `migrations/versions/` | You. Created once and never overwritten. A new consume connection appends a handler stub. |

### Logins and security

Set **Authentication** on a FastAPI service, and routes that take `user: CurrentUser` require a
valid token: 401 without one, 403 without a role that `require_role` asks for. A service passes
its caller's token on to the services it calls. The code check warns about write routes anyone
can call. See [logins and security](docs/security.md) for the setup, secrets in `.env`, and what
Covise hardens by default.

### Run it and watch it live

Click **Run**, and the diagram becomes the dashboard:

- **Every block** shows its health, replicas and key number: request rate and p95, queue depth,
  consumer lag, pool use, or cache hit rate.
- **Every connection** shows its rate, latency and failure rate, with dots moving at the speed of
  the traffic. Calls your code makes that the diagram does not declare appear as dashed
  "not on diagram" connections.
- **The activity panel** shows recent requests with a waterfall. **Replay on diagram** plays one
  request back hop by hop.
- **Logs** from every container can be filtered by block, level, text and request.
- **Events** cover crashes, restarts, failing health checks, error spikes and dead letters.
- **A 15-minute timeline** can be dragged to rewind the whole view.

#### How the live view works

Generated services export OpenTelemetry traces to a collector container that is
part of every stack. The collector also scrapes RabbitMQ, Kafka, Postgres and
Redis, and forwards everything to the extension over OTLP/HTTP. The receiver
listens only on the Docker bridge address (never on all interfaces) and checks
a per-workspace bearer token. Logs are read from `docker compose logs`, and
container state from `docker compose ps` and `docker events`. Health checks
are excluded from tracing so an idle system really looks idle.

### Check your code against the design

Covise reads the Python in `services/*/app/` and compares it with the diagram. It finds:
- a connection your code still uses after you removed it;
- a connection no code uses;
- calls that go around the diagram.

Findings appear in the Problems panel when you save. **Code lenses** above each route and call
say which connection it implements, with its live latency while the system runs. Click one to
open the diagram on that connection; double-click a connection on the diagram to go the other
way, to the code. See [code analysis](docs/code-analysis.md).

### Load tests, benchmarks and capacity

- **Send Load** sends a fixed request rate through the gateway.
- **Benchmark** raises the rate step by step until the system stops keeping up, then reports the
  highest rate it sustained and what broke first.
- **Predict the Capacity** estimates the limit from the design before you benchmark. It shows
  each limit as a formula, so you can see why: for example "2 connections ÷ 104 ms each".

On a test stack built to hold about 20 requests per second, the prediction said 18 and the
benchmark measured 19, and both named the same database pool. Load runs in a small
[k6](https://k6.io) container on the stack's own network. See
[load tests and benchmarks](docs/load.md).

### Chaos testing

You can break parts of a running system on purpose:
- crash, stop or pause a block;
- add latency, jitter or packet loss to one connection.

Every fault has a time limit and is reverted when it ends. Faults are also taken back when you
stop the system or close VS Code. They show on the diagram while they last. See
[chaos testing](docs/chaos.md).

### Challenges and interview practice

- **Challenges** give you a situation, a starting design that fails, and a goal measured under
  real load, sometimes while something breaks. Change the design until grading passes. Three
  challenges are included:
  - a client flooding the front door;
  - losing an API replica under load;
  - a slow third-party API.
- **Interview mode** (through an AI agent) runs a mock system design interview. It has four
  questions, and reviews your design on the canvas against a rubric.

See [challenges and interview mode](docs/challenges.md).

### Light and dark

![The designer in VS Code's light theme](docs/images/light-theme.png)

## The design file: system.yaml

The canvas is a view of one file, so you can review diffs, edit it by hand, and keep the design
in git next to the code. This is the tutorial's design:

```yaml
version: 1
name: shortlinks
description: Short links with click counting.
nodes:
  gateway: { type: nginx, config: { hostPort: 8080 } }
  api:     { type: fastapi-service, config: { replicas: 2 } }
  db:      { type: postgres }
  cache:   { type: redis }
  mq:      { type: rabbitmq }
  worker:  { type: worker }
edges:
  - { from: gateway, to: api }
  - { from: api, to: db }
  - { from: api, to: cache }
  - { from: api, to: mq, config: { queue: clicks } }
  - { from: worker, to: mq, config: { mode: consume, queue: clicks } }
  - { from: worker, to: db }
```

Edits made on the canvas keep your comments and formatting. Invalid edits are refused with an
explanation, whether they come from the canvas, the text or an AI agent.

## Blocks

| Category | Block | Type | Notes |
| --- | --- | --- | --- |
| Edge & ingress | Nginx gateway | `nginx` | Routes by path, load-balances replicas, optional per-client rate limit. |
| Frontend | Next.js web app | `nextjs` | Server-rendered pages calling your services through a typed client. |
| Compute | FastAPI service | `fastapi-service` | HTTP service; replicas, processes, idempotency keys, logins with JWT (your own tokens or an identity provider's), API docs switch. |
| Compute | WebSocket service | `websocket-service` | Long-lived sockets in rooms behind the gateway (a new `ws` connection). With Redis, `hub.publish` reaches sockets on every replica; open sockets show live. |
| Compute | Background worker | `worker` | Consumes RabbitMQ queues and Kafka topics. |
| Compute | Saga orchestrator | `saga` | Multi-step workflows with compensations, retries and leases. |
| Compute | Read model (CQRS) | `read-model` | Projects Kafka events into its own tables, exactly once, with rebuilds. |
| Databases | PostgreSQL | `postgres` | Each service gets its own schema and migrations. |
| Databases | MySQL | `mysql` | MySQL 8.4 with the aiomysql driver; each service gets its own database and migrations. Idempotency keys, the outbox, sagas and read models need PostgreSQL, and the design review says so. |
| Databases | MongoDB | `mongodb` | Document database (MongoDB 8.0, PyMongo's async client). Each service gets its own database and a typed dependency (`DocsDb`); queries are traced onto the diagram. |
| Databases | Elasticsearch | `elasticsearch` | Full-text search engine (Elasticsearch 9.6, one node). Services get the async client as a typed dependency (`SearchElastic`) and name their own indices; requests are traced onto the diagram, and cluster health and heap show live. |
| Databases | Cassandra | `cassandra` | Wide-column database for heavy writes (Cassandra 5.0, one node). Each service gets its own keyspace and an `EventsCql` dependency that awaits queries from asyncio, with the consistency level set on the connection. |
| Databases | Qdrant | `qdrant` | Vector database (Qdrant 1.21) for nearest-neighbour search. Services get the async client (`VectorsQdrant`) and name their own collections; calls are traced, and stored points and memory show live. |
| Databases | PostgreSQL read replica | `postgres-replica` | A hot standby streaming from its primary. Services read from it through their own session (`ReplicaSession`); writes and migrations stay on the primary. An optional replication delay makes stale reads visible. |
| Databases | PgBouncer | `pgbouncer` | Connection pooler in front of PostgreSQL (transaction or session mode): many client connections share a few database connections. Put it between the services and the database. |
| Cache | Redis | `redis` | Cache-aside clients. |
| Messaging | RabbitMQ | `rabbitmq` | Quorum queues, dead-lettering, optional outbox. |
| Messaging | NATS | `nats` | Subjects kept in JetStream streams (a new `nats` connection). Each consuming block shares one durable consumer across its replicas; retries with backoff, then `<subject>.dlq`; the backlog is read from the server. |
| Messaging | Apache Kafka | `kafka` | KRaft mode, consumer groups, dead-letter topic, optional outbox. |
| Storage | S3 object storage | `object-storage` | SeaweedFS locally, any S3 API in production. |
| Third-party services | External API | `external-api` | A local mock with latency, failures and rate limits, or a real URL with its key read from `.env`. |

More blocks are planned: see the [roadmap](ROADMAP.md).

## Commands

All commands are in the Command Palette under **Covise:**.

| Command | Does |
| --- | --- |
| New System | Creates `system.yaml` in the open folder and opens the designer. |
| Open in Designer | Opens a `system.yaml` on the canvas (also a button in the editor's title bar). |
| Generate Code | Generates the project from the design. |
| Run System / Stop System | Starts or stops the stack in Docker. |
| Send Load to the Running System / Stop the Load | Sends a steady request rate. |
| Benchmark the Running System | Finds the highest sustained rate and what breaks first. |
| Predict the Capacity from the Design | Estimates the limit, with the formula behind it. |
| Inject a Fault (Chaos Test) / Clear Injected Faults | Breaks a block or connection for a while, or undoes it now. |
| Start a Challenge / Grade a Challenge / Show a Challenge Hint | Graded design challenges. |
| Connect an AI Agent (MCP) | Copies the command that connects an AI agent to this project. |

## Working with an AI agent (MCP)

Covise includes an [MCP](https://modelcontextprotocol.io) server, so an AI agent such as Claude
Code can work on the same design you see. Run **Covise: Connect an AI Agent (MCP)**. It copies a
command like:

```sh
claude mcp add covise -- node <extension>/dist/covise-mcp.mjs --root <your project>
```

The agent can then:
- edit the design: add, connect and configure blocks;
- generate and run the system;
- read live metrics and traces, and explain the bottleneck;
- run load tests and benchmarks, and inject faults;
- start and grade challenges;
- interview you.

Its edits appear on your canvas as it makes them. See [Covise for AI agents](docs/mcp.md).

## Troubleshooting

| Problem | What to do |
| --- | --- |
| `code: command not found` when running the setup script | Install VS Code's command: on macOS, run "Shell Command: Install 'code' command in PATH" from VS Code's Command Palette. Or run `CODE=/path/to/code ./scripts/setup.sh`. |
| Run fails with "permission denied" on the Docker socket (Linux) | Add yourself to the `docker` group (`sudo usermod -aG docker $USER`), then log out and in again. |
| Run fails because a port is already in use | Change the gateway's **Public port** (8080 by default), or another block's host port, in the inspector. |
| Run refuses to start a design with a real third-party API | Put the key in a `.env` file next to `system.yaml`, under the name shown in the block's settings (`EXTERNAL_API_KEY` by default). |
| No code findings or code lenses | Install [uv](https://docs.astral.sh/uv/getting-started/installation/), or set `COVISE_PYTHON` to a Python that has `libcst`. If neither is found, the Covise output channel says so. |
| Load tests or network faults say an image is missing | Run `./scripts/setup.sh` again without `--skip-images`. Covise never downloads images by itself. |
| Something else | Open **View → Output** and choose **Covise** in the dropdown. Then [open an issue](https://github.com/Omdeepb69/CoVise/issues) with what it says. |

## Develop

```sh
npm ci
npm run typecheck
npm test                 # unit tests: document ops, lint, codegen, writer safety
npm run test:ui          # drives the canvas in headless Chrome, plus an axe audit
npm run test:vscode      # loads the extension in an isolated VS Code instance (COVISE_TEST_RUN=1 also runs the stack in Docker)
npm run e2e              # generates a full 8-block system, boots it in Docker, checks data flows end to end
npm run e2e:load         # benchmarks a stack with a known capacity, and checks nothing is left running
npm run e2e:pooler       # the tutorial system with PgBouncer in front of Postgres: pooling under load
npm run e2e:replica      # the tutorial system reading stats from a streaming replica: lag, read-only, stale reads
npm run e2e:mysql        # a service built through MCP on MySQL: migrations, rows, live queries
npm run e2e:mongodb      # a service built through MCP on MongoDB: documents, live queries, quiet health checks
npm run e2e:websocket    # chat on 2 replicas: a message crosses replicas through Redis, open sockets live
npm run e2e:nats         # jobs on NATS: shared by 2 workers, backlog while they are down, retry then dead-letter
npm run e2e:datastores   # one service on Elasticsearch, Cassandra and Qdrant: fuzzy search, ordered rows, nearest vector, live calls and gauges
npm run e2e:auth         # logins: own tokens and an identity provider's, roles, forwarding, per-user idempotency, .env secrets, hardened containers
npm run e2e:chaos        # injects every kind of fault into a real stack, measures its effect, checks it reverts
npm run e2e:challenges   # each challenge's starter fails and a known solution passes, on real stacks
npm run e2e:mcp          # the MCP server over stdio against a real stack: design, generate, run, metrics, traces, bottleneck, restart
npm run e2e:tutorial     # runs the tutorial project (examples/shortlinks) and checks every step of docs/tutorial.md
npm run dev:webview      # canvas in a browser: http://localhost:5199/harness.html (?theme=light, ?empty, ?live&history=90 for a simulated running system)
```

Tests run against real Docker stacks, a real VS Code and a real browser, not mocks. Each item on
the [roadmap](ROADMAP.md) says how it was verified.

### Releasing a new version

Releases are automatic:
1. Change `"version"` in `packages/extension/package.json`, for example from `0.1.0` to `0.2.0`.
2. Commit and push to `main`.

The [release workflow](.github/workflows/release.yml) then:
1. typechecks and runs the unit tests;
2. builds `covise.vsix`;
3. tags the commit `v0.2.0`;
4. publishes a GitHub release with the file attached and notes listing the changes since the last
   release.

A version that already has a release is skipped. You can also run the workflow by hand from the
repository's **Actions** tab.

### Repository layout

```
packages/core       model schema, document ops (comment-preserving YAML), normalization, lint rules, host↔webview protocol
packages/blocks     block manifests: config schemas, protocols, learning content
packages/codegen    Python, Docker and nginx generators; safe file writer with an ownership manifest
packages/live       OTLP receiver, span→edge mapping, rolling aggregation and rewind, container logs and events
packages/webview    React + React Flow canvas (VS Code-themed), live overlays and activity panel
packages/extension  VS Code custom editor, diagnostics, and every command
packages/mcp        MCP server for AI agents (bundled into the extension)
packages/analysis   libcst analyzer that maps your Python code back to the diagram
packages/load       load tests, benchmarks, capacity estimates, challenges and interview rubrics
packages/chaos      fault injection: crash, stop, pause, latency, jitter, packet loss
e2e/                end-to-end tests on real Docker stacks, and the UI test runner
examples/           the tutorial project
scripts/            setup.sh, and the example generator
```

The screenshots in this README come from the canvas's development harness:
`npm run dev:webview`, then open
`http://localhost:5199/harness.html?example=shortlinks`. Add `&live&history=120` for simulated
traffic, or `&theme=light` for the light theme.

## Roadmap

Phases 1 to 4 are done: design, generate and run; the live view; AI agents and code analysis;
and the learning layer (load, capacity, chaos, challenges and interviews). Next:
- Terraform for AWS;
- a catalog of about 40 blocks.

See [ROADMAP.md](ROADMAP.md).

## License

[MIT](LICENSE)
