# Chaos testing

Break part of your running system on purpose and watch what happens: does the gateway route
around a crashed replica, how slow does a page get when the database is slow, do requests fail
fast or hang when a dependency stops answering? Every fault reverts by itself after a set time,
and is marked on the diagram while it lasts, so its effects never look like a bug.

## Faults

| Fault | On | What it does |
| --- | --- | --- |
| **crash** | a block | Kills one replica (container). It comes back when the fault ends, counted as a restart. Docker does not restart a killed container by itself, so Covise does. Default 10 s. |
| **stop** | a block | Stops every replica. |
| **pause** | a block | Freezes every replica: it still accepts connections but answers nothing, like a hung process or a stop-the-world pause. Callers wait until their timeouts. |
| **latency** | a connection | Adds delay, with optional random spread (jitter), to the packets the calling block sends the called one. Each request and its answer gain it once. |
| **loss** | a connection | Drops a share of the packets the calling block sends the called one. At 100% the connection is cut. |

Faults last 60 seconds unless you say otherwise (5 to 600). Latency is at most 5000 ms.

Only one fault per block at a time. Only one network fault per calling block at a time: network
faults share the caller's network interface.

## From VS Code

- **Covise: Inject a Fault (Chaos Test)**. Pick what goes wrong, then the block or connection,
  then how much and for how long. The notification has a **Take it back** button.
- **Covise: Clear Injected Faults** takes back every fault, including ones an AI agent injected.

The faulted block or connection gets a red badge on the diagram ("paused", "+200 ms latency")
with the time left. The Events tab shows when each fault starts and ends.

## From an AI agent (MCP)

| Tool | Does |
| --- | --- |
| `inject_fault` | `{kind, block}` for crash, stop and pause. `{kind, from, to, ms, jitter_ms}` for latency. `{kind, from, to, percent}` for loss. Optional `seconds`. |
| `list_faults` | The faults in effect, from any tool, with the seconds left. |
| `clear_faults` | Takes back one fault (`id`) or all of them. |

`get_live_metrics` lists the faults in effect next to the numbers they affect.

For example, a slow database under load:

```
inject_fault {kind: "latency", from: "api", to: "db", ms: 200}
load_test {rps: 50, seconds: 30}
explain_bottleneck
```

## Safety

- **Only your own blocks.** Faults go on blocks of this project's stack, found by their labels.
  The telemetry collector, migrations, the load generator and other projects are never touched.
- **No real third parties.** A real third-party API is someone else's system, so faults on it,
  and on connections to it, are refused. Switch it to mock mode to break it.
- **Everything reverts.**
  - A network fault is held by a small helper container that removes it when its time is up,
    even if VS Code or the MCP server has gone.
  - VS Code and the MCP server take back the faults they injected when they close.
  - Stopping the system takes back every fault first.
  - A fault whose time ran out while no tool was running is reverted by the next tool to start.
- **Shared.** Faults are recorded in `.covise/chaos.json`. Every tool sees them and can take
  them back.

## How network faults work

Covise adds a Linux traffic-control rule (`tc netem`) to the calling block's network interface,
for the called block's addresses only. Other connections from the same block are untouched. A
helper container with the `tc` tool joins the caller's network namespace to add the rule, waits,
and removes it.

The helper image, `covise-netem:1`, is built on this machine the first time it is needed. It
starts from `nginx:1.29-alpine` and adds Alpine's `iproute2-tc` package. That one package is the
only download, from Alpine's package mirrors. No image is pulled.

Covise uses this rather than a proxy such as toxiproxy. A proxy would sit in every connection:
it changes the generated addresses, needs a regenerate and a restart to switch on, and shows up
as the peer of every call in the live view. A traffic rule changes nothing in the design or the
code, and switches on and off while the system runs.

## Limits

- The addresses are resolved when the fault starts. A called block that restarts with a new
  address is no longer slowed. A calling replica that restarts loses the fault.
- Delay and loss apply to what the caller sends. Packets coming back are not touched.
- Tested with Docker on Linux only, not with Docker Desktop on macOS or Windows.
