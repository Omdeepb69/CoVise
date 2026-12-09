# Code ⇄ design: code analysis

Covise reads the Python code you write in `services/<block>/app/` and checks it against
`system.yaml`. It parses the code with [libcst](https://libcst.readthedocs.io/); it never imports
or runs it.

## What it finds

It maps your code back to the diagram through the names the generated code gives you:
dependencies from `gen.deps` (`LlmClient`, `DbSession`, `CacheRedis`, `UploadsBucket`), resources
from `gen.resources` (`resources.llm`, `resources.db_sessions`), publishers from `gen.messaging`
(`publish_<queue>`, `send_<topic>`), and handlers in `app/handlers.py` (`handle_<queue>`).
Aliased imports (`from gen.deps import LlmClient as Upstream`, `import gen.messaging as m`) are
followed.

| Finding | Severity | Means |
| --- | --- | --- |
| `code-unknown-name` | error | The code uses a generated name the design no longer provides (a connection was removed or renamed). The next generate removes it and the code breaks. |
| `code-missing-handler` | error | A worker consumes a queue or topic but `app/handlers.py` has no `handle_<name>`: the worker fails at startup. |
| `code-unused-connection` | warning | A connection on the diagram that no code in that block's `app/` uses. Info only for workers, whose fresh handlers use nothing yet. |
| `code-unknown-route` | warning | A call with a literal path to another FastAPI block that no route in that block's code serves (it would get 404 or 405). Path parameters and f-string fields match anything. |
| `code-bypass` | warning | The code calls a block it is connected to with its own HTTP client instead of the generated one, so it skips timeouts, retries, the circuit breaker and tracing. |
| `code-undeclared-call` | warning | The code calls a block or an outside host (a literal URL) that it is not connected to on the diagram. |
| `code-raw-client` | warning | The code opens its own client or driver (`httpx`, `requests`, `aiohttp`, `asyncpg`, `redis`, `boto3`, `aio_pika`, `aiokafka`...) whose target Covise cannot tell. |
| `code-stub-handler` | info | A handler is still the generated stub that only logs. |
| `code-parse-error` | info | A file does not parse (you are mid-edit). It is skipped, and no `code-unused-connection` is reported for that block until it parses. |

A freshly generated project has no errors or warnings.

## Where it shows

- **VS Code:** in the Problems panel, at the line in your code, or on the connection in
  `system.yaml`. It runs when the extension starts, after every generate, and when you save
  `system.yaml` or a Python file under `services/*/app/`.
- **AI agents:** the MCP tool `analyze_code` returns the findings and, per block, the routes,
  calls, publishers and own clients it found, each with file and line.

## Code lenses

In VS Code, a line above each function in `services/<block>/app/*.py` says what it is on the
diagram:

- above a route: its method and path, and who calls it (`GET /items · ← gateway, web`). Blocks whose
  code is analyzed are listed only on the routes their code calls; the gateway and a Next.js app on
  every route;
- above a function that uses a connection: where it goes (`→ llm`, `→ mq (tasks)`), one lens per
  connection;
- above a worker handler or a read model's `apply`: where its messages come from
  (`← mq (tasks)`).

While the system runs, each lens adds live numbers over the last 10 seconds: a route's own rate,
p95 and errors, or the connection's, with queue backlog and dead letters for handlers. A
connection's numbers are for every call over it from that block, not just the call below the
lens, so the lens says whose they are (`api→llm 5.0 req/s · p95 312 ms`). `idle` means running but
no traffic. Click a lens to open the diagram with that connection selected.

Lenses come from the last analysis (on save) and follow the function while you edit. A function
added since the last save gets its lens when you save. Without uv or a Python with libcst there is
no analysis, so there are no lenses either.

## Limits

- Only Python blocks (`fastapi-service`, `worker`, `saga`, `read-model`) are analyzed. The Next.js
  app, the gateway and infrastructure blocks are not, so a `web → api` connection is never
  reported as unused.
- Code the generated runtime uses for you is not expected in `app/`: consumers (the worker's main
  loop calls your handlers), a saga's or read model's database and topic, the outbox and
  idempotency keys.
- A block whose code mounts routers with `include_router`, or declares a route whose path is not a
  literal, has its routes treated as unknown: calls to it are not checked.
- Only what is certain from the source is reported. A URL built at runtime, a client passed
  through several functions, or a path that is not a literal cannot be resolved and is not
  guessed at.

## Requirements

[uv](https://docs.astral.sh/uv/) on your `PATH`: Covise runs the analyzer with
`uv run --isolated --no-project --with libcst==1.8.6`, which downloads libcst once into uv's own
cache. It never installs anything into your Python. Without uv, a `python3` that already has
libcst is used, or set `COVISE_PYTHON` to a Python with libcst. If none is found, the Covise
output channel says so and nothing else changes.
