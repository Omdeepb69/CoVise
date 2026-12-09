import { useEffect, useState } from "react";
import { useReactFlow } from "@xyflow/react";
import { getBridge } from "../bridge";
import { autoLayout } from "../canvas/layout";
import { useStore } from "../store";
import { Icon, SeverityIcon } from "./Icon";
import { Logo } from "./Logo";
import { useLive } from "../live/liveStore";

function relative(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function Toolbar() {
  const system = useStore((s) => s.system);
  const diagnostics = useStore((s) => s.diagnostics);
  const generate = useStore((s) => s.generate);
  const generating = useStore((s) => s.generating);
  const runState = useStore((s) => s.runState);
  const requestGenerate = useStore((s) => s.requestGenerate);
  const dispatch = useStore((s) => s.dispatch);
  const select = useStore((s) => s.select);
  const parseError = useStore((s) => s.parseError);
  const flow = useReactFlow();
  const hasLive = useLive((s) => s.snapshot !== null);
  const telemetry = useLive((s) => s.snapshot?.telemetry);
  const panelOpen = useLive((s) => s.panelOpen);
  const unseen = useLive((s) => s.unseenErrors);
  const openPanel = useLive((s) => s.openPanel);
  const closePanel = useLive((s) => s.closePanel);
  const now = useNow(15_000);

  const errors = diagnostics.filter((d) => d.severity === "error").length;
  const warnings = diagnostics.filter((d) => d.severity === "warning").length;
  const running = runState === "running" || runState === "starting";
  const busyRun = runState === "starting" || runState === "stopping";
  const empty = system.nodes.length === 0;

  return (
    <header className="toolbar">
      <div className="toolbar-title">
        <Logo size={18} title="Covise" />
        <h1>{system.name}</h1>
        {generate && (
          <span className="toolbar-status" role="status" data-tone={generate.ok ? (generate.conflicts.length ? "warning" : "ok") : "error"}>
            {generate.ok
              ? generate.conflicts.length
                ? `${generate.conflicts.length} file${generate.conflicts.length === 1 ? "" : "s"} kept: edited by hand`
                : `Generated ${relative(generate.at, now)}`
              : (generate.message ?? "Generate failed")}
          </span>
        )}
      </div>

      <div className="toolbar-group" role="group" aria-label="View">
        <button
          type="button"
          className="icon-button"
          title="Tidy layout"
          aria-label="Tidy layout"
          disabled={empty}
          onClick={() => {
            dispatch([{ op: "moveNodes", positions: autoLayout(system) }], "Tidy layout");
            requestAnimationFrame(() => void flow.fitView({ padding: 0.08, maxZoom: 1, duration: 280 }));
          }}
        >
          <Icon name="layout" />
        </button>
        <button type="button" className="icon-button" title="Fit to view" aria-label="Fit to view" disabled={empty} onClick={() => void flow.fitView({ padding: 0.08, maxZoom: 1, duration: 280 })}>
          <Icon name="fit" />
        </button>
        <button type="button" className="icon-button" title="Open system.yaml as text" aria-label="Open system.yaml as text" onClick={() => getBridge().post({ type: "openText" })}>
          <Icon name="file" />
        </button>
      </div>

      <div className="toolbar-actions">
        {hasLive && (
          <button
            type="button"
            className="button button-quiet activity-toggle"
            aria-pressed={panelOpen}
            data-telemetry={telemetry}
            onClick={() => (panelOpen ? closePanel() : openPanel())}
            title="Requests, logs and events from the running system"
          >
            <Icon name="activity" size={14} />
            Activity
            {unseen > 0 && (
              <span className="badge-alert">
                {unseen}
                <span className="visually-hidden"> new problems</span>
              </span>
            )}
          </button>
        )}
        {(errors > 0 || warnings > 0) && (
          <button type="button" className="issue-summary" onClick={() => select(null)} title="Show design review">
            {errors > 0 && (
              <span>
                <SeverityIcon severity="error" size={13} />
                {errors}
              </span>
            )}
            {warnings > 0 && (
              <span>
                <SeverityIcon severity="warning" size={13} />
                {warnings}
              </span>
            )}
            <span className="visually-hidden">
              {errors} errors, {warnings} warnings
            </span>
          </button>
        )}
        <button
          type="button"
          className="button button-secondary"
          disabled={empty || busyRun || !!parseError}
          aria-busy={busyRun || undefined}
          onClick={() => getBridge().post({ type: running ? "stop" : "run" })}
        >
          {busyRun ? <Icon name="spinner" className="spin" size={14} /> : <Icon name={running ? "stop" : "play"} size={14} />}
          {runState === "starting" ? "Starting" : runState === "stopping" ? "Stopping" : running ? "Stop" : "Run"}
        </button>
        <button
          type="button"
          className="button button-primary"
          disabled={empty || generating || errors > 0 || !!parseError}
          aria-busy={generating || undefined}
          title={errors > 0 ? "Fix the errors in the design review first" : "Write code, Docker and config files for this design"}
          onClick={() => requestGenerate()}
        >
          {generating ? <Icon name="spinner" className="spin" size={14} /> : <Icon name="generate" size={14} />}
          {generating ? "Generating" : "Generate"}
        </button>
      </div>
    </header>
  );
}
