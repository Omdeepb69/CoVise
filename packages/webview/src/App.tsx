import { Component, useEffect, type ReactNode } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import { getBridge } from "./bridge";
import { Canvas } from "./canvas/Canvas";
import { Toolbar } from "./components/Toolbar";
import { Icon } from "./components/Icon";
import { Inspector } from "./panels/Inspector";
import { Palette } from "./panels/Palette";
import { useStore } from "./store";
import { useLive } from "./live/liveStore";
import { ActivityPanel } from "./live/ActivityPanel";
import { clock } from "./live/Timeline";

function useHostMessages() {
  useEffect(() => {
    const bridge = getBridge();
    const unsubscribe = bridge.subscribe((message) => {
      const store = useStore.getState();
      switch (message.type) {
        case "document":
          store.setDocument(message.text);
          break;
        case "generated":
          store.setGenerated(message.summary);
          if (!message.summary.ok && message.summary.message) store.pushToast("error", message.summary.message);
          break;
        case "runState":
          store.setRunState(message.state);
          break;
        case "error":
          store.pushToast("error", message.message);
          if (store.generating) useStore.setState({ generating: false });
          break;
        case "focus":
          store.focus(message.target);
          break;
        case "live":
          useLive.getState().setSnapshot(message.snapshot);
          break;
        case "liveFeed":
          useLive.getState().feed(message);
          break;
        case "trace":
          useLive.getState().setTrace(message.traceId, message.spans);
          break;
      }
    });
    bridge.post({ type: "ready" });
    return unsubscribe;
  }, []);
}

function ParseErrorBanner() {
  const error = useStore((s) => s.parseError);
  if (!error) return null;
  return (
    <div className="banner" role="alert">
      <strong>system.yaml can’t be read{error.line ? ` (line ${error.line})` : ""}.</strong>
      <span>{error.message.split("\n")[0]}</span>
      <button type="button" className="button button-secondary" onClick={() => getBridge().post({ type: "openText" })}>
        Fix in text editor
      </button>
    </div>
  );
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  const dismiss = useStore((s) => s.dismissToast);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast" data-tone={t.tone} role={t.tone === "error" ? "alert" : "status"}>
          <span>{t.message}</span>
          <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
            <Icon name="close" size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

class PanelBoundary extends Component<{ children: ReactNode; label: string }, { error?: Error }> {
  override state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="panel-error" role="alert">
        <p>
          <strong>The {this.props.label} hit an unexpected error.</strong>
        </p>
        <p className="muted">{this.state.error.message}</p>
        <button
          type="button"
          className="button button-secondary"
          onClick={() => {
            useStore.getState().select(null);
            this.setState({ error: undefined });
          }}
        >
          Reload panel
        </button>
      </div>
    );
  }
}

function RewindBanner() {
  const at = useLive((s) => (s.snapshot && !s.snapshot.live ? s.snapshot.at : null));
  const rewind = useLive((s) => s.rewind);
  if (at === null) return null;
  return (
    <div className="rewind-banner" role="status">
      <Icon name="restart" size={12} />
      <span>
        Showing the system at <strong>{clock(at)}</strong>
      </span>
      <button type="button" className="link-button" onClick={() => rewind(null)}>
        Back to live
      </button>
    </div>
  );
}

export function App() {
  useHostMessages();
  const ready = useStore((s) => s.ready);
  return (
    <ReactFlowProvider>
      <div className="app" data-ready={ready || undefined}>
        <Toolbar />
        <ParseErrorBanner />
        <div className="workspace">
          <Palette />
          <main className="stage" aria-label="System diagram">
            <div className="stage-canvas">
              <PanelBoundary label="canvas">{ready ? <Canvas /> : <div className="canvas-skeleton" aria-hidden="true" />}</PanelBoundary>
              <RewindBanner />
            </div>
            <PanelBoundary label="activity panel">
              <ActivityPanel />
            </PanelBoundary>
          </main>
          <PanelBoundary label="inspector">
            <Inspector />
          </PanelBoundary>
        </div>
        <Toasts />
      </div>
    </ReactFlowProvider>
  );
}
