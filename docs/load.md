# Load tests and benchmarks

Covise sends real traffic to your running system and shows what it does: on the diagram
while it runs, and in a report afterwards. It needs Docker, the system running (**Run**), and the
load generator image:

```
docker pull grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e
```

(k6 v2.4.0. Covise turns off k6's usage reporting.)

## Two ways to send load

- **Benchmark** (VS Code: *Covise: Benchmark the Running System*; MCP: `benchmark`) finds the
  highest request rate the system sustains. It sends steps of fixed-rate load, 5 s of warm-up and
  12 s measured each, growing until a step fails, then narrows in between the last step that held
  and the one that failed. A step fails when:
  - p95 latency passes the limit (default 500 ms), or the error share passes it (default 1%);
  - requests are refused with 429 (a rate limit);
  - fewer requests complete than were sent, or requests cannot even be sent because every
    connection is still waiting on the system;
  - a queue's backlog or a topic's consumer lag keeps growing: HTTP looks fine, but the work behind
    it is falling behind.
- **Load test** (*Covise: Send Load to the Running System*; MCP: `load_test`) sends one rate for a
  while. Watch the canvas, or ask an agent for `get_live_metrics` and `explain_bottleneck`.

Requests arrive at a fixed rate whether or not the system keeps up (an open model). A slow system
cannot slow the generator down, so its latency is never hidden.

## The report

- The highest sustained rate, and what broke first, with numbers.
- What the live view showed at that moment: where the slowest requests spent their time, failing
  connections, saturated pools, growing backlogs.
- CPU and memory per block when it broke (100% = one core; replicas added up), the generator's
  included.
- Every step: asked and completed requests per second, p50, p95, p99, errors.
- A comparison with the last benchmark of the same request mix, saying whether the design changed
  since. Change the design (a replica, a cache, a queue), benchmark again, and compare.

Results are saved in `.covise/benchmarks/`. In VS Code the report is in the Covise output channel;
through MCP, `load_status` returns it.

## Predicting the capacity

**Covise: Predict the Capacity from the Design** (or the `estimate_capacity` MCP tool) works out
how many requests per second the design should hold, and which part gives out first.

1. It sends a light calibration load (5 requests per second for 15 seconds) with the same mix
   as a benchmark.
2. It measures how long each route takes when nothing is queueing.
3. It works out each limit as a formula, from the diagram's settings and those measured times.

| Limit | Formula |
| --- | --- |
| Gateway rate limit | `rateLimitRps`. All generated load comes from one client. |
| Database connection pool | (replicas × processes × pool size × 2) ÷ request time. The generated code allows as many overflow connections as the pool size. A connection is held for the whole request, not just the query: a route that runs a 100 ms query and then waits 100 ms elsewhere allowed 10 requests per second with 2 connections, not 20. |
| Python processes | replicas × processes ÷ the time a request spends in the process rather than waiting on what it calls. |
| Queue consumers | (replicas × prefetch for RabbitMQ, or one per partition for Kafka) ÷ handling time. This does not slow requests down: past it, the queue grows. |

Every input is labelled as coming from the config, measured, or assumed. Anything the estimate
cannot know is listed as not modelled instead of guessed: the database's own CPU and disk,
Redis, third parties.

Give an expected rate to see how loaded each limit would be at that rate.

A benchmark includes the same prediction, made at its first step, and says whether the measured
limit agrees (within 30%). If they disagree, the limit is something the estimate does not model.

On the stack in `e2e:load`, the design predicts 18 requests per second and the benchmark
measures 19.

## What gets requested

By default: every `GET` route without path parameters that the target reaches. Through a gateway,
its path prefixes are applied (`/api` + `/items`). Left out, and listed in the report with the
reason:

- routes that change data or need a body (POST, PUT, DELETE);
- routes with path parameters;
- routes whose code calls a third-party API. A mock's latency and failures would dominate the
  result, and a real API is someone else's system, billed per call.

To choose the requests yourself, put `load.yaml` next to `system.yaml`:

```yaml
target: gateway          # or a Python service, reached directly on the internal network
requests:
  - GET /api/items
  - { method: POST, path: /api/items, body: { name: load }, weight: 2 }
```

Paths only: load never goes to another host. A request whose route calls a third-party API in
real mode is refused unless you add `allowRealThirdParties: true`.

## Things to know

- **The gateway's rate limit.** A gateway allows 100 requests per second per client by default,
  and all generated load comes from one client. A benchmark through it measures that limit, and
  the report says so. Raise it or turn it off on the gateway to measure past it, or send load to a
  service directly (`target: api`).
- **One machine.** The stack, the telemetry pipeline and the generator share this machine's CPU and
  memory. Results compare designs on this machine; they do not predict production capacity. If the
  generator itself runs out of CPU, the report says the system's limit is unknown instead of
  blaming the system.
- **Stopping.** Stopping the system, cancelling the progress notification, `stop_load`, closing VS
  Code or ending the MCP server all remove the generator at once. Steps already finished stay in
  the report.
- One load run at a time per system.
