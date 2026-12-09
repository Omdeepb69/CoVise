import { useMemo } from "react";
import { formatMs, formatRate, type LiveStats, type NodeLive, type NormalizedEdge, type NormalizedNode } from "@covise/core";
import { Icon } from "../components/Icon";
import { useLive } from "./liveStore";
import { errorLevel, HEALTH_LABEL, isLive, percent } from "./summary";
import { clock } from "./Timeline";

function StatGrid({ stats, unit }: { stats: LiveStats; unit: string }) {
  return (
    <dl className="stat-grid">
      <div>
        <dt>{unit}</dt>
        <dd>{formatRate(stats.rate)}</dd>
      </div>
      <div>
        <dt>p50</dt>
        <dd>{stats.count ? formatMs(stats.p50) : "–"}</dd>
      </div>
      <div>
        <dt>p95</dt>
        <dd>{stats.count ? formatMs(stats.p95) : "–"}</dd>
      </div>
      <div>
        <dt>p99</dt>
        <dd>{stats.count ? formatMs(stats.p99) : "–"}</dd>
      </div>
      <div data-level={stats.count ? errorLevel(stats) : undefined}>
        <dt>failed</dt>
        <dd>{stats.count ? percent(stats.errorRate) : "–"}</dd>
      </div>
    </dl>
  );
}

/** Plain-language reading of the numbers: what they suggest and what to try. */
function insights(node: NormalizedNode, live: NodeLive): { level: "warn" | "error" | "info"; text: string }[] {
  const out: { level: "warn" | "error" | "info"; text: string }[] = [];
  const s = live.inbound;
  const external = node.manifest.category === "external";
  if (external && s && s.count && (live.health === "down" || live.health === "degraded"))
    out.push({
      level: live.health === "down" ? "error" : "warn",
      text: `${percent(s.errorRate)} of calls to ${node.id} are failing. Open a failed request to see the status it returned: 429 means you are over its rate limit, 5xx or timeouts mean it is struggling. Retrying harder makes both worse.`,
    });
  else if (live.health === "down") out.push({ level: "error", text: `${node.id} is not running. Open its logs to see why it stopped; Docker restarts it if the restart policy allows.` });
  else if (live.health === "degraded")
    out.push({ level: "warn", text: `${live.replicas.healthy} of ${live.replicas.desired} replicas are healthy. The others get no traffic until their health check passes.` });
  if (s && s.count >= 20 && s.p99 > s.p50 * 5 && s.p99 > 20)
    out.push({
      level: "warn",
      text: `Slow tail: p99 is ${Math.round(s.p99 / Math.max(s.p50, 0.01))}× the median. A few requests wait on something: a cold cache, a full connection pool, a lock, or a slow dependency. Open a slow request to see which hop.`,
    });
  if (s && s.errors > 0) out.push({ level: errorLevel(s) === "error" ? "error" : "warn", text: `${s.errors} of ${s.count} failed in the last ${s.count ? "window" : "moment"}. Failed requests are marked in the Requests tab; their logs are one click away.` });
  for (const q of live.queues ?? []) {
    if (q.consumers === 0 && q.ready > 0) out.push({ level: "error", text: `Nobody consumes ${q.name}: ${q.ready} messages are waiting. Is the worker running?` });
    else if (q.ready > 100) out.push({ level: "warn", text: `${q.name} is backing up (${q.ready} ready). Consumers are slower than publishers: add worker replicas or raise prefetch.` });
    if (q.dead > 0) out.push({ level: "error", text: `${q.dead} messages in ${q.name}.dlq: handlers failed on them after every retry. Fix the handler, then move them back.` });
  }
  for (const l of live.lag ?? []) {
    if (l.lag > 100) out.push({ level: "warn", text: `${l.group} is ${l.lag} records behind on ${l.topic}. Lag that keeps growing means the group cannot keep up: add partitions and consumers.` });
    if (l.dead > 0) out.push({ level: "error", text: `${l.dead} records in ${l.topic}.dlt failed every retry.` });
  }
  for (const g of live.gauges ?? []) if (g.level && g.level !== "ok" && g.hint) out.push({ level: g.level === "error" ? "error" : "warn", text: `${g.label} ${g.value}: ${g.hint}` });
  return out;
}

function summarizeFields(fields: Record<string, unknown>): string {
  return Object.entries(fields)
    .filter(([k]) => k !== "exception")
    .slice(0, 4)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" ");
}

export function NodeLivePanel({ node }: { node: NormalizedNode }) {
  const live = useLive((s) => (isLive(s.snapshot) ? s.snapshot.nodes[node.id] : undefined));
  const windowSec = useLive((s) => s.snapshot?.windowSec ?? 10);
  const logs = useLive((s) => s.logs);
  const openPanel = useLive((s) => s.openPanel);
  const problems = useMemo(() => logs.filter((l) => l.node === node.id && (l.level === "error" || l.level === "warning")).slice(-4).reverse(), [logs, node.id]);

  if (!live) return <p className="inspector-lede">Run the system to see {node.id} live.</p>;
  const notes = insights(node, live);

  return (
    <div className="live-panel">
      <section className="live-health" data-health={live.health}>
        <span className="health-dot" aria-hidden="true" />
        <strong>{HEALTH_LABEL[live.health]}</strong>
        <span className="muted">
          {live.replicas.desired === 0 ? (
            "Not run by Covise: judged by how calls to it are going"
          ) : (
            <>
              {live.replicas.healthy}/{live.replicas.desired} replicas healthy
              {live.restarts ? ` · ${live.restarts} restart${live.restarts === 1 ? "" : "s"}` : ""}
            </>
          )}
        </span>
      </section>

      {live.inbound && (
        <section className="live-section">
          <h3>{node.type === "worker" ? "Messages handled" : node.manifest.category === "external" ? "Calls made to it" : "Requests served"} · last {windowSec}s</h3>
          <StatGrid stats={live.inbound} unit={node.type === "worker" ? "msg/s" : node.manifest.category === "external" ? "calls/s" : "req/s"} />
        </section>
      )}

      {live.queues && (
        <section className="live-section">
          <h3>Queues</h3>
          <table className="live-table">
            <thead>
              <tr>
                <th scope="col">Queue</th>
                <th scope="col">Ready</th>
                <th scope="col">In flight</th>
                <th scope="col">Consumers</th>
                <th scope="col">Dead</th>
              </tr>
            </thead>
            <tbody>
              {live.queues.map((q) => (
                <tr key={q.name}>
                  <th scope="row">{q.name}</th>
                  <td data-level={q.ready > 100 ? "warn" : undefined}>{q.ready}</td>
                  <td>{q.unacked}</td>
                  <td data-level={q.consumers === 0 ? "error" : undefined}>{q.consumers}</td>
                  <td data-level={q.dead ? "error" : undefined}>{q.dead}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {live.lag && (
        <section className="live-section">
          <h3>Consumer lag</h3>
          <table className="live-table">
            <thead>
              <tr>
                <th scope="col">Topic</th>
                <th scope="col">Group</th>
                <th scope="col">Behind</th>
                <th scope="col">Dead</th>
              </tr>
            </thead>
            <tbody>
              {live.lag.map((l) => (
                <tr key={`${l.topic}/${l.group}`}>
                  <th scope="row">{l.topic}</th>
                  <td>{l.group}</td>
                  <td data-level={l.lag > 100 ? "warn" : undefined}>{l.lag}</td>
                  <td data-level={l.dead ? "error" : undefined}>{l.dead}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {live.gauges && (
        <section className="live-section">
          <h3>Resources</h3>
          <dl className="gauge-list">
            {live.gauges.map((g) => (
              <div key={g.label} data-level={g.level} title={g.hint}>
                <dt>{g.label}</dt>
                <dd>{g.value}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      {notes.length > 0 && (
        <section className="live-section">
          <h3>What this means</h3>
          <ul className="insights">
            {notes.map((n, i) => (
              <li key={i} data-level={n.level}>
                {n.text}
              </li>
            ))}
          </ul>
        </section>
      )}

      {problems.length > 0 && (
        <section className="live-section">
          <h3>Recent problems</h3>
          <ul className="problem-list">
            {problems.map((l) => (
              <li key={l.id} data-level={l.level}>
                <span className="log-time">{clock(l.at)}</span>
                <span>
                  {l.message}
                  {l.fields && <span className="log-fields"> {summarizeFields(l.fields)}</span>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="inspector-actions">
        <button type="button" className="button button-secondary" onClick={() => openPanel("traces")}>
          <Icon name="trace" size={14} />
          Requests
        </button>
        <button type="button" className="button button-quiet" onClick={() => openPanel("logs")}>
          <Icon name="logs" size={14} />
          Logs
        </button>
      </div>
    </div>
  );
}

export function EdgeLiveSection({ edge }: { edge: NormalizedEdge }) {
  const stats = useLive((s) => (isLive(s.snapshot) ? s.snapshot.edges[`e${edge.index}`] : undefined));
  const windowSec = useLive((s) => s.snapshot?.windowSec ?? 10);
  if (!stats) return null;
  const async = edge.protocol === "amqp" || edge.protocol === "kafka";
  const unit = async ? "msg/s" : "calls/s";
  return (
    <section className="live-section live-edge">
      <h3>Live · last {windowSec}s</h3>
      <StatGrid stats={stats} unit={unit} />
      {!stats.count && <p className="muted">No traffic over this connection right now.</p>}
      {async && stats.count > 0 && (
        <p className="muted">
          {"mode" in edge.config && edge.config.mode === "consume"
            ? "Time to handle each message, including the handler's own calls."
            : "Time to hand each message to the broker. The consumer works later, on its own time."}
        </p>
      )}
    </section>
  );
}
