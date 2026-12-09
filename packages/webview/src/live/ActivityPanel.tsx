import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { LiveEvent, LogEntry, TelemetryStatus } from "@covise/core";
import { Icon, SeverityIcon } from "../components/Icon";
import { useStore } from "../store";
import { matchesLevel, useLive, type ActivityTab } from "./liveStore";
import { clock, Timeline } from "./Timeline";
import { TraceDetail, TraceList } from "./TraceView";

const TABS: { id: ActivityTab; label: string }[] = [
  { id: "traces", label: "Requests" },
  { id: "logs", label: "Logs" },
  { id: "events", label: "Events" },
];

const STATUS_TEXT: Record<TelemetryStatus, string> = {
  off: "Not running",
  waiting: "Waiting for the first telemetry",
  flowing: "Live",
  silent: "No telemetry arriving",
};

function useReplayClock() {
  const playing = useLive((s) => s.replay?.playing && s.replay.hops.length > 0);
  const step = useLive((s) => s.replay?.step);
  const stepReplay = useLive((s) => s.stepReplay);
  useEffect(() => {
    if (!playing) return;
    const t = window.setTimeout(() => stepReplay(1), step === -1 ? 250 : 900);
    return () => window.clearTimeout(t);
  }, [playing, step, stepReplay]);
}

/** While rewound, lists end at the moment being viewed so they agree with the diagram. */
function useViewEnd(): number {
  return useLive((s) => (s.snapshot && !s.snapshot.live ? s.snapshot.at : Infinity));
}

function StatusLine() {
  const telemetry = useLive((s) => s.snapshot?.telemetry ?? "off");
  const live = useLive((s) => s.snapshot?.live ?? true);
  const at = useLive((s) => s.snapshot?.at ?? 0);
  const rewind = useLive((s) => s.rewind);
  if (!live) {
    return (
      <div className="activity-status" data-status="rewound" role="status">
        <span>Viewing {clock(at)}</span>
        <button type="button" className="link-button" onClick={() => rewind(null)}>
          Back to live
        </button>
      </div>
    );
  }
  return (
    <div className="activity-status" data-status={telemetry} role="status" title={telemetry === "silent" ? "The collector is not reaching VS Code. If you started the system outside Covise, stop it and press Run here." : undefined}>
      <span className="status-dot" aria-hidden="true" />
      <span>{STATUS_TEXT[telemetry]}</span>
    </div>
  );
}

function NodeFilterChip({ node }: { node: string }) {
  const select = useStore((s) => s.select);
  return (
    <span className="filter-chip">
      {node}
      <button type="button" className="icon-button" aria-label={`Stop filtering by ${node}`} onClick={() => select(null)}>
        <Icon name="close" size={10} />
      </button>
    </span>
  );
}

function TracesTab({ node }: { node?: string }) {
  const traces = useLive((s) => s.traces);
  const errorsOnly = useLive((s) => s.errorsOnly);
  const setErrorsOnly = useLive((s) => s.setErrorsOnly);
  const openTraceId = useLive((s) => s.openTraceId);
  const until = useViewEnd();
  const visible = useMemo(
    () => traces.filter((t) => t.start <= until && (!errorsOnly || t.errorCount > 0) && (!node || t.nodes.includes(node))).slice(0, 200),
    [traces, errorsOnly, node, until],
  );
  return (
    <div className="traces-tab" data-split={openTraceId ? true : undefined}>
      <div className="activity-list">
        <div className="activity-toolbar">
          <label className="check">
            <input type="checkbox" checked={errorsOnly} onChange={(e) => setErrorsOnly(e.target.checked)} />
            Failed only
          </label>
          {node && <NodeFilterChip node={node} />}
        </div>
        <TraceList traces={visible} nodeFilter={node} />
      </div>
      {openTraceId && <TraceDetail traceId={openTraceId} />}
    </div>
  );
}

function LogRow({ entry }: { entry: LogEntry }) {
  const openTrace = useLive((s) => s.openTrace);
  const setTab = useLive((s) => s.setTab);
  const fields = entry.fields
    ? Object.entries(entry.fields)
        .filter(([k]) => k !== "exception")
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" ")
    : "";
  const exception = typeof entry.fields?.exception === "string" ? entry.fields.exception : undefined;
  return (
    <li className="log-row" data-level={entry.level}>
      <span className="log-time">{clock(entry.at, true)}</span>
      <span className="log-node" title={entry.instance}>
        {entry.node}
      </span>
      <span className="log-level">{entry.level === "warning" ? "warn" : entry.level}</span>
      <span className="log-message">
        {entry.message}
        {fields && <span className="log-fields"> {fields}</span>}
        {exception && <pre className="log-exception">{exception}</pre>}
      </span>
      {entry.traceId ? (
        <button
          type="button"
          className="log-trace"
          aria-label="Open this request"
          title="Open this request"
          onClick={() => {
            setTab("traces");
            openTrace(entry.traceId);
          }}
        >
          <Icon name="trace" size={12} />
        </button>
      ) : (
        <span />
      )}
    </li>
  );
}

function LogsTab({ node }: { node?: string }) {
  const logs = useLive((s) => s.logs);
  const filter = useLive((s) => s.logFilter);
  const setFilter = useLive((s) => s.setLogFilter);
  const list = useRef<HTMLOListElement>(null);
  const pinned = useRef(true);
  const query = filter.query.trim().toLowerCase();
  const until = useViewEnd();

  const visible = useMemo(() => {
    const out = logs.filter(
      (l) =>
        l.at <= until &&
        matchesLevel(l, filter.level) &&
        (!node || l.node === node) &&
        (!filter.traceId || l.traceId === filter.traceId) &&
        (!query || l.message.toLowerCase().includes(query) || (l.fields && JSON.stringify(l.fields).toLowerCase().includes(query))),
    );
    // Containers flush at different moments: order by when the line was written.
    return out.slice(-500).sort((a, b) => a.at - b.at);
  }, [logs, filter.level, filter.traceId, query, node, until]);

  useLayoutEffect(() => {
    const el = list.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [visible]);

  return (
    <div className="logs-tab">
      <div className="activity-toolbar">
        <div className="segmented segmented-small" role="radiogroup" aria-label="Minimum level">
          {(["all", "warning", "error"] as const).map((level) => (
            <button
              key={level}
              type="button"
              role="radio"
              aria-checked={filter.level === level}
              tabIndex={filter.level === level ? 0 : -1}
              onClick={() => setFilter({ level })}
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
                const order = ["all", "warning", "error"] as const;
                const next = order[(order.indexOf(filter.level) + (e.key === "ArrowRight" ? 1 : 2)) % 3]!;
                setFilter({ level: next });
                const group = e.currentTarget.parentElement;
                requestAnimationFrame(() => group?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus());
              }}
            >
              {level === "all" ? "All" : level === "warning" ? "Warnings" : "Errors"}
            </button>
          ))}
        </div>
        <input
          type="search"
          className="log-search"
          placeholder="Filter logs"
          aria-label="Filter logs"
          value={filter.query}
          onChange={(e) => setFilter({ query: e.target.value })}
          spellCheck={false}
          autoComplete="off"
        />
        {node && <NodeFilterChip node={node} />}
        {filter.traceId && (
          <span className="filter-chip">
            request {filter.traceId.slice(0, 8)}
            <button type="button" className="icon-button" aria-label="Show logs of every request" onClick={() => setFilter({ traceId: undefined })}>
              <Icon name="close" size={10} />
            </button>
          </span>
        )}
      </div>
      {visible.length ? (
        <ol
          ref={list}
          className="log-list"
          aria-label="Log lines"
          tabIndex={0}
          onScroll={(e) => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {visible.map((l) => (
            <LogRow key={l.id} entry={l} />
          ))}
        </ol>
      ) : (
        <p className="activity-empty">{logs.length ? "No log lines match." : "Logs from every container appear here as they are written."}</p>
      )}
    </div>
  );
}

function EventRow({ event }: { event: LiveEvent }) {
  const focus = useStore((s) => s.focus);
  const openTrace = useLive((s) => s.openTrace);
  const setTab = useLive((s) => s.setTab);
  return (
    <li className="event-row" data-severity={event.severity}>
      <SeverityIcon severity={event.severity === "error" ? "error" : event.severity === "warning" ? "warning" : "info"} size={13} />
      <span className="event-time">{clock(event.at)}</span>
      <span className="event-message">{event.message}</span>
      <span className="event-actions">
        {event.node && (
          <button type="button" className="link-button" onClick={() => focus({ kind: "node", id: event.node! })}>
            Show {event.node}
          </button>
        )}
        {event.traceId && (
          <button
            type="button"
            className="link-button"
            onClick={() => {
              setTab("traces");
              openTrace(event.traceId);
            }}
          >
            Open request
          </button>
        )}
      </span>
    </li>
  );
}

function EventsTab({ node }: { node?: string }) {
  const events = useLive((s) => s.events);
  const until = useViewEnd();
  const visible = useMemo(() => events.filter((e) => e.at <= until && (!node || e.node === node)).slice().reverse(), [events, node, until]);
  return visible.length ? (
    <ol className="event-list" aria-label="Events">
      {visible.map((e) => (
        <EventRow key={e.id} event={e} />
      ))}
    </ol>
  ) : (
    <p className="activity-empty">
      {node ? `Nothing has happened to ${node}.` : "Crashes, restarts, failing health checks, error spikes and dead-lettered messages appear here."}
    </p>
  );
}

const MIN_HEIGHT = 140;

export function ActivityPanel() {
  const open = useLive((s) => s.panelOpen);
  const tab = useLive((s) => s.tab);
  const setTab = useLive((s) => s.setTab);
  const close = useLive((s) => s.closePanel);
  const traceCount = useLive((s) => s.traces.length);
  const unseen = useLive((s) => s.unseenErrors);
  const hasSnapshot = useLive((s) => s.snapshot !== null);
  const selection = useStore((s) => s.selection);
  const node = selection?.kind === "node" ? selection.id : undefined;
  const [height, setHeight] = useState(() => Math.round(window.innerHeight * 0.36));
  useReplayClock();

  if (!open || !hasSnapshot) return null;

  const resize = (delta: number) => setHeight((h) => Math.max(MIN_HEIGHT, Math.min(window.innerHeight * 0.75, h + delta)));

  return (
    <section className="activity" aria-label="Activity" style={{ height }}>
      <div
        className="activity-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize activity panel"
        aria-valuenow={height}
        aria-valuemin={MIN_HEIGHT}
        tabIndex={0}
        onPointerDown={(e) => {
          const startY = e.clientY;
          const startH = height;
          const target = e.currentTarget;
          target.setPointerCapture(e.pointerId);
          const move = (ev: PointerEvent) => setHeight(Math.max(MIN_HEIGHT, Math.min(window.innerHeight * 0.75, startH + startY - ev.clientY)));
          const up = () => {
            target.removeEventListener("pointermove", move);
            target.removeEventListener("pointerup", up);
            target.removeEventListener("pointercancel", up);
          };
          target.addEventListener("pointermove", move);
          target.addEventListener("pointerup", up);
          target.addEventListener("pointercancel", up);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowUp") resize(24);
          else if (e.key === "ArrowDown") resize(-24);
          else return;
          e.preventDefault();
        }}
      />
      <header className="activity-head">
        <div className="tabs tabs-compact" role="tablist" aria-label="Activity">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`activity-tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls="activity-panel"
              tabIndex={tab === t.id ? 0 : -1}
              onClick={() => setTab(t.id)}
              onKeyDown={(e) => {
                if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
                const i = TABS.findIndex((x) => x.id === tab);
                const next = TABS[(i + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length]!;
                setTab(next.id);
                requestAnimationFrame(() => document.getElementById(`activity-tab-${next.id}`)?.focus());
              }}
            >
              {t.label}
              {t.id === "traces" && traceCount > 0 && <span className="tab-count">{traceCount}</span>}
              {t.id === "events" && unseen > 0 && (
                <span className="tab-count tab-count-alert">
                  {unseen}
                  <span className="visually-hidden"> new problems</span>
                </span>
              )}
            </button>
          ))}
        </div>
        <StatusLine />
        <Timeline />
        <button type="button" className="icon-button" aria-label="Close activity panel" onClick={close}>
          <Icon name="close" size={12} />
        </button>
      </header>
      <div className="activity-body" id="activity-panel" role="tabpanel" aria-labelledby={`activity-tab-${tab}`}>
        {tab === "traces" && <TracesTab node={node} />}
        {tab === "logs" && <LogsTab node={node} />}
        {tab === "events" && <EventsTab node={node} />}
      </div>
    </section>
  );
}
