import { useEffect, useMemo, useState } from "react";
import { formatMs, type TraceSpan, type TraceSummary } from "@covise/core";
import { Icon } from "../components/Icon";
import { useLive } from "./liveStore";
import { clock } from "./Timeline";

export function TraceList({ traces, nodeFilter }: { traces: TraceSummary[]; nodeFilter?: string }) {
  const openTraceId = useLive((s) => s.openTraceId);
  const openTrace = useLive((s) => s.openTrace);
  if (!traces.length) {
    return (
      <p className="activity-empty">
        {nodeFilter ? `No requests through ${nodeFilter} yet.` : "No requests yet. Send one to your gateway and it appears here, hop by hop."}
      </p>
    );
  }
  return (
    <ol className="trace-list" aria-label="Recent requests">
      {traces.map((t) => (
        <li key={t.traceId}>
          <button
            type="button"
            className="trace-row"
            aria-current={openTraceId === t.traceId || undefined}
            data-error={t.errorCount > 0 || undefined}
            onClick={() => openTrace(openTraceId === t.traceId ? undefined : t.traceId)}
          >
            <span className="trace-time">{clock(t.start)}</span>
            <span className="trace-name">
              {t.errorCount > 0 && <span className="trace-error-mark" aria-label={`${t.errorCount} failed spans`} />}
              {t.name}
            </span>
            <span className="trace-path">{t.nodes.join(" → ")}</span>
            <span className="trace-duration">{formatMs(t.durationMs)}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}

interface Row {
  span: TraceSpan;
  depth: number;
}

function rowsOf(spans: TraceSpan[]): Row[] {
  const ids = new Set(spans.map((s) => s.spanId));
  const children = new Map<string, TraceSpan[]>();
  const roots: TraceSpan[] = [];
  for (const s of spans) {
    if (s.parentSpanId && ids.has(s.parentSpanId)) {
      const list = children.get(s.parentSpanId) ?? [];
      list.push(s);
      children.set(s.parentSpanId, list);
    } else roots.push(s);
  }
  const out: Row[] = [];
  const walk = (s: TraceSpan, depth: number) => {
    out.push({ span: s, depth });
    for (const c of (children.get(s.spanId) ?? []).sort((a, b) => a.start - b.start)) walk(c, depth + 1);
  };
  for (const r of roots.sort((a, b) => a.start - b.start)) walk(r, 0);
  return out;
}

const INTERESTING = [
  "http.route",
  "http.target",
  "http.status_code",
  "http.response.status_code",
  "db.statement",
  "db.query.text",
  "messaging.destination.name",
  "messaging.message.id",
  "covise.attempt",
  "covise.outcome",
  "aws.s3.bucket",
];

export function TraceDetail({ traceId }: { traceId: string }) {
  const spans = useLive((s) => s.traceSpans[traceId]);
  const replay = useLive((s) => (s.replay?.traceId === traceId ? s.replay : undefined));
  const startReplay = useLive((s) => s.startReplay);
  const stepReplay = useLive((s) => s.stepReplay);
  const setPlaying = useLive((s) => s.setReplayPlaying);
  const stopReplay = useLive((s) => s.stopReplay);
  const showLogs = useLive((s) => s.showLogsForTrace);
  const openTrace = useLive((s) => s.openTrace);
  const [expanded, setExpanded] = useState<string | null>(null);

  const rows = useMemo(() => (spans ? rowsOf(spans) : []), [spans]);
  const start = spans?.length ? Math.min(...spans.map((s) => s.start)) : 0;
  const end = spans?.length ? Math.max(...spans.map((s) => s.start + s.durationMs)) : 1;
  const total = Math.max(end - start, 0.001);
  const activeSpan = replay && replay.step >= 0 ? replay.hops[replay.step]?.spanId : undefined;

  useEffect(() => () => stopReplay(), [traceId, stopReplay]);

  if (spans === undefined) return <div className="trace-detail trace-detail-loading" aria-busy="true" />;
  if (spans === null) {
    return (
      <div className="trace-detail">
        <p className="activity-empty">This request is no longer in memory. The live view keeps the last 1,000 requests.</p>
      </div>
    );
  }

  const hops = replay?.hops ?? [];
  const playing = replay?.playing ?? false;

  return (
    <section className="trace-detail" aria-label="Request detail">
      <header className="trace-detail-head">
        <div className="trace-detail-title">
          <strong>{rows[0]?.span.name}</strong>
          <span className="muted">
            {formatMs(total)} · {spans.length} spans · {new Set(spans.map((s) => s.node)).size} blocks
          </span>
        </div>
        <div className="trace-actions" role="group" aria-label="Replay on the diagram">
          {replay ? (
            <>
              <button type="button" className="icon-button" aria-label="Previous hop" disabled={replay.step < 0} onClick={() => stepReplay(-1)}>
                <Icon name="stepBack" size={14} />
              </button>
              <button type="button" className="icon-button" aria-label={playing ? "Pause replay" : "Play replay"} onClick={() => setPlaying(!playing)}>
                <Icon name={playing ? "pause" : "play"} size={14} />
              </button>
              <button type="button" className="icon-button" aria-label="Next hop" disabled={replay.step >= hops.length - 1} onClick={() => stepReplay(1)}>
                <Icon name="stepForward" size={14} />
              </button>
              <span className="replay-progress" aria-live="polite">
                {replay.step < 0 ? `${hops.length} hops` : `Hop ${replay.step + 1} of ${hops.length}: ${hops[replay.step]!.from} → ${hops[replay.step]!.to}`}
              </span>
              <button type="button" className="button button-quiet" onClick={stopReplay}>
                Done
              </button>
            </>
          ) : (
            <button type="button" className="button button-secondary" onClick={() => startReplay(traceId)}>
              <Icon name="replay" size={14} />
              Replay on diagram
            </button>
          )}
          <button type="button" className="button button-quiet" onClick={() => showLogs(traceId)}>
            <Icon name="logs" size={14} />
            Logs
          </button>
          <button type="button" className="icon-button" aria-label="Close request" onClick={() => openTrace(undefined)}>
            <Icon name="close" size={12} />
          </button>
        </div>
      </header>
      <ol className="waterfall">
        {rows.map(({ span, depth }) => {
          const left = ((span.start - start) / total) * 100;
          const width = Math.max(0.4, (span.durationMs / total) * 100);
          const open = expanded === span.spanId;
          const attrs = INTERESTING.filter((k) => span.attributes[k] !== undefined);
          return (
            <li key={span.spanId} data-error={span.error || undefined} data-active={activeSpan === span.spanId || undefined}>
              <button type="button" className="span-row" aria-expanded={open} onClick={() => setExpanded(open ? null : span.spanId)}>
                <span className="span-label" style={{ paddingInlineStart: `${Math.min(depth, 8) * 12}px` }}>
                  <span className="span-node">{span.node}</span>
                  <span className="span-name">{span.name}</span>
                </span>
                <span className="span-bar-track" aria-hidden="true">
                  <span className="span-bar" data-kind={span.kind} style={{ left: `${left}%`, width: `${width}%` }} />
                </span>
                <span className="span-duration">{formatMs(span.durationMs)}</span>
              </button>
              {open && (
                <dl className="span-attrs">
                  <div className="span-attr">
                    <dt>kind</dt>
                    <dd>
                      {span.kind}
                      {span.hop ? ` · ${span.hop.from} → ${span.hop.to}` : ""}
                    </dd>
                  </div>
                  {span.statusMessage && (
                    <div className="span-attr">
                      <dt>error</dt>
                      <dd>{span.statusMessage}</dd>
                    </div>
                  )}
                  {attrs.map((k) => (
                    <div key={k} className="span-attr">
                      <dt>{k}</dt>
                      <dd>{String(span.attributes[k])}</dd>
                    </div>
                  ))}
                  {span.events?.map((e, i) => (
                    <div key={i} className="span-attr">
                      <dt>event</dt>
                      <dd>
                        {e.name}
                        {e.attributes?.["exception.message"] ? `: ${String(e.attributes["exception.message"])}` : ""}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
