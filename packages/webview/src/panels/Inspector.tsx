import { useEffect, useId, useMemo, useState } from "react";
import { EDGE_CONFIG, NODE_ID, PROTOCOL_INFO, channelOf, isMessaging, isMessagingEdge, type Diagnostic, type NormalizedEdge, type NormalizedNode } from "@covise/core";
import { Icon, ProtocolGlyph, type IconName } from "../components/Icon";
import { getBridge } from "../bridge";
import { diagnosticsFor, useStore } from "../store";
import { DiagnosticList } from "./DiagnosticList";
import { SchemaForm } from "./SchemaForm";
import { SystemOverview } from "./SystemOverview";
import { EdgeLiveSection, NodeLivePanel } from "../live/LiveInspector";
import { useLive } from "../live/liveStore";
import { isLive } from "../live/summary";

/** Blocks whose service has code the person writes; the rest open their generated configuration. */
const CODE_BLOCKS = ["fastapi-service", "websocket-service", "worker", "nextjs", "saga", "read-model"];

export function Inspector() {
  const selection = useStore((s) => s.selection);
  const system = useStore((s) => s.system);
  const node = selection?.kind === "node" ? system.nodes.find((n) => n.id === selection.id) : undefined;
  const edge = selection?.kind === "edge" ? system.edges.find((e) => e.index === selection.index) : undefined;

  return (
    <aside className="inspector" aria-label="Inspector">
      {node ? <NodeInspector key={node.id} node={node} /> : edge ? <EdgeInspector key={edge.index} edge={edge} /> : <SystemOverview />}
    </aside>
  );
}

function RenameField({ id }: { id: string }) {
  const dispatch = useStore((s) => s.dispatch);
  const select = useStore((s) => s.select);
  const taken = useStore((s) => s.model.nodes);
  const [draft, setDraft] = useState(id);
  const [error, setError] = useState<string>();
  const errId = useId();
  useEffect(() => setDraft(id), [id]);

  const commit = () => {
    const next = draft.trim();
    if (next === id) return setError(undefined);
    if (!NODE_ID.test(next)) return setError("Lowercase letters, digits and “-”, starting with a letter.");
    if (taken[next]) return setError(`“${next}” is already used.`);
    setError(undefined);
    dispatch([{ op: "renameNode", from: id, to: next }], "Rename");
    select({ kind: "node", id: next });
  };

  return (
    <div className="rename">
      <input
        className="rename-input"
        value={draft}
        aria-label="Block name"
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errId : undefined}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => setDraft(e.target.value.toLowerCase())}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") {
            setDraft(id);
            setError(undefined);
          }
        }}
      />
      {error && (
        <p className="field-error" id={errId} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function Tabs({ tabs, value, onChange }: { tabs: { id: string; label: string }[]; value: string; onChange: (id: string) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t, i) => (
        <button
          key={t.id}
          id={`tab-${t.id}`}
          role="tab"
          type="button"
          aria-selected={value === t.id}
          aria-controls={`panel-${t.id}`}
          tabIndex={value === t.id ? 0 : -1}
          onClick={() => onChange(t.id)}
          onKeyDown={(e) => {
            if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
            const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
            onChange(next.id);
            requestAnimationFrame(() => document.getElementById(`tab-${next.id}`)?.focus());
          }}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

function NodeInspector({ node }: { node: NormalizedNode }) {
  const live = useLive((s) => isLive(s.snapshot));
  const [chosen, setTab] = useState<string | null>(null);
  const tab = chosen === "live" && !live ? "configure" : (chosen ?? (live ? "live" : "configure"));
  const dispatch = useStore((s) => s.dispatch);
  const select = useStore((s) => s.select);
  const raw = useStore((s) => s.model.nodes[node.id]);
  const allDiagnostics = useStore((s) => s.diagnostics);
  const allEdges = useStore((s) => s.system.edges);
  const diagnostics = useMemo(() => diagnosticsFor(allDiagnostics, { kind: "node", id: node.id }), [allDiagnostics, node.id]);
  const edges = useMemo(() => allEdges.filter((e) => e.from === node.id || e.to === node.id), [allEdges, node.id]);
  const { manifest } = node;
  const hasCode = CODE_BLOCKS.includes(node.type);

  return (
    <div className="inspector-body">
      <header className="inspector-head" data-category={manifest.category}>
        <span className="inspector-icon">
          <Icon name={manifest.icon as IconName} size={18} />
        </span>
        <div className="inspector-titles">
          <RenameField id={node.id} />
          <p className="inspector-subtitle">
            {manifest.label} <span aria-hidden="true">·</span> {manifest.technology}
          </p>
        </div>
      </header>

      <Tabs
        tabs={[
          ...(live ? [{ id: "live", label: "Live" }] : []),
          { id: "configure", label: "Configure" },
          { id: "learn", label: "Learn" },
        ]}
        value={tab}
        onChange={setTab}
      />

      {tab === "live" ? (
        <div className="inspector-scroll" role="tabpanel" id="panel-live" aria-labelledby="tab-live">
          <NodeLivePanel node={node} />
        </div>
      ) : tab === "configure" ? (
        <div className="inspector-scroll" role="tabpanel" id="panel-configure" aria-labelledby="tab-configure">
          {diagnostics.length > 0 && <DiagnosticList diagnostics={diagnostics} />}
          <p className="inspector-lede">{manifest.description}</p>
          <SchemaForm
            schema={manifest.config}
            values={node.config}
            overrides={raw?.config}
            hidden={NODE_HIDDEN_FIELDS[node.type]?.(node.config)}
            onChange={(key, value) => dispatch([{ op: "setNodeConfig", id: node.id, key, value }], "Configure")}
          />
          <ConnectionList node={node} edges={edges} />
          <NotesField id={node.id} notes={raw?.notes ?? ""} />
          <div className="inspector-actions">
            <button
              type="button"
              className="button button-secondary"
              title={hasCode ? "Open this block's code beside the diagram (or double-click the block)" : "Open the generated configuration for this block (or double-click the block)"}
              onClick={() => getBridge().post({ type: "openCode", target: { kind: "node", id: node.id } })}
            >
              <Icon name="code" size={14} />
              {hasCode ? "Open code" : "Open config"}
            </button>
            <button
              type="button"
              className="button button-quiet button-danger"
              onClick={() => {
                dispatch([{ op: "removeNode", id: node.id }], "Delete");
                select(null);
              }}
            >
              <Icon name="trash" size={14} />
              Delete block
            </button>
          </div>
        </div>
      ) : (
        <div className="inspector-scroll learn" role="tabpanel" id="panel-learn" aria-labelledby="tab-learn">
          <p className="learn-summary">{manifest.learn.summary}</p>
          <LearnList title="Use it when" items={manifest.learn.useWhen} tone="good" />
          <LearnList title="Avoid it when" items={manifest.learn.avoidWhen} tone="bad" />
          <LearnList title="Pitfalls" items={manifest.learn.pitfalls} tone="warn" />
          <section className="learn-section">
            <h3>How it scales</h3>
            <p>{manifest.learn.scaling}</p>
          </section>
        </div>
      )}
    </div>
  );
}

function LearnList({ title, items, tone }: { title: string; items: string[]; tone: "good" | "bad" | "warn" }) {
  if (!items.length) return null;
  return (
    <section className="learn-section" data-tone={tone}>
      <h3>{title}</h3>
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </section>
  );
}

function ConnectionList({ node, edges }: { node: NormalizedNode; edges: NormalizedEdge[] }) {
  const select = useStore((s) => s.select);
  if (!edges.length) {
    return (
      <section className="connections">
        <h3>Connections</h3>
        <p className="muted">
          {node.manifest.calls.length || node.manifest.serves.some(isMessaging)
            ? "Drag from the handle on the right edge of this block to another block."
            : "Other blocks connect to this one. Drag from their right handle onto it."}
        </p>
      </section>
    );
  }
  return (
    <section className="connections">
      <h3>Connections</h3>
      <ul>
        {edges.map((e) => {
          const outgoing = e.from === node.id;
          const other = outgoing ? e.to : e.from;
          const verb =
            isMessagingEdge(e)
              ? outgoing
                ? `${e.config.mode === "consume" ? "consumes" : "publishes"} ${channelOf(e)}`
                : `${e.config.mode === "consume" ? "consumed by" : "receives from"}`
              : outgoing
                ? "calls"
                : "called by";
          return (
            <li key={e.index}>
              <button type="button" className="connection-row" onClick={() => select({ kind: "edge", index: e.index })}>
                <ProtocolGlyph protocol={e.protocol} />
                <span className="connection-verb">{verb}</span>
                <span className="connection-other">{other}</span>
                <Icon name="chevron" size={12} />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function NotesField({ id, notes }: { id: string; notes: string }) {
  const dispatch = useStore((s) => s.dispatch);
  const [draft, setDraft] = useState(notes);
  const fieldId = useId();
  useEffect(() => setDraft(notes), [notes]);
  return (
    <div className="field notes">
      <label htmlFor={fieldId}>Design notes</label>
      <textarea
        id={fieldId}
        rows={3}
        value={draft}
        placeholder="Why this block, and what would make you change it?"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => draft !== notes && dispatch([{ op: "setNodeNotes", id, notes: draft }], "Notes")}
      />
    </div>
  );
}

/** Fields that do nothing in the block's current setup, hidden so the form only shows what matters. */
const NODE_HIDDEN_FIELDS: Record<string, (config: Record<string, unknown>) => string[]> = {
  "external-api": (config) => [
    ...(config.mode === "real" ? ["mockLatencyMs", "mockFailurePercent", "mockRateLimitRps"] : ["baseUrl"]),
    ...(config.authScheme === "header" ? [] : ["authHeader"]),
  ],
};

type EdgeSource = "gateway" | "web" | "pooler" | "replica" | "other";

const HIDDEN_FIELDS: Partial<Record<NormalizedEdge["protocol"], (source: EdgeSource, mode?: string, config?: Record<string, unknown>, targetType?: string) => string[]>> = {
  http: (source, _, config) =>
    source === "gateway"
      ? ["circuitBreaker", "failureThreshold", "openSeconds"]
      : source === "web"
        ? // The web app's client applies the timeout; retries and the breaker live in the Python services.
          ["path", "stripPrefix", "retries", "circuitBreaker", "failureThreshold", "openSeconds"]
        : ["path", "stripPrefix", ...(config?.circuitBreaker ? [] : ["failureThreshold", "openSeconds"])],
  // Delivery is how a publisher sends; prefetch is how a consumer receives.
  amqp: (_, mode) => (mode === "consume" ? ["delivery"] : ["prefetch"]),
  kafka: (_, mode) => (mode === "consume" ? ["delivery"] : []),
  nats: (_, mode) => (mode === "consume" ? [] : ["prefetch"]),
  // PgBouncer's pool size is a block setting, and a replica streams rather than pools; neither
  // runs migrations, and none run against a read-only replica.
  sql: (source, _, __, targetType) =>
    source === "pooler" || source === "replica" ? ["poolSize", "migrations"] : targetType === "postgres-replica" ? ["migrations"] : [],
};

function EdgeInspector({ edge }: { edge: NormalizedEdge }) {
  const dispatch = useStore((s) => s.dispatch);
  const select = useStore((s) => s.select);
  const raw = useStore((s) => s.model.edges[edge.index]);
  const source = useStore((s): EdgeSource => {
    const type = s.model.nodes[edge.from]?.type;
    return type === "nginx" ? "gateway" : type === "nextjs" ? "web" : type === "pgbouncer" ? "pooler" : type === "postgres-replica" ? "replica" : "other";
  });
  const targetType = useStore((s) => s.model.nodes[edge.to]?.type);
  const allDiagnostics = useStore((s) => s.diagnostics);
  const diagnostics: Diagnostic[] = useMemo(() => diagnosticsFor(allDiagnostics, { kind: "edge", index: edge.index }), [allDiagnostics, edge.index]);
  const info = PROTOCOL_INFO[edge.protocol];
  const schema = EDGE_CONFIG[edge.protocol];

  return (
    <div className="inspector-body">
      <header className="inspector-head edge-head">
        <span className="inspector-icon" data-protocol={edge.protocol}>
          <ProtocolGlyph protocol={edge.protocol} size={12} />
        </span>
        <div className="inspector-titles">
          <h2 className="edge-route">
            <button type="button" className="link-button" onClick={() => select({ kind: "node", id: edge.from })}>
              {edge.from}
            </button>
            <Icon name="arrow" size={14} />
            <button type="button" className="link-button" onClick={() => select({ kind: "node", id: edge.to })}>
              {edge.to}
            </button>
          </h2>
          <p className="inspector-subtitle">
            {info.label} <span aria-hidden="true">·</span> {info.style === "async" ? "asynchronous" : info.style === "sync" ? "synchronous" : "data access"}
          </p>
        </div>
      </header>
      <div className="inspector-scroll">
        <EdgeLiveSection edge={edge} />
        {diagnostics.length > 0 && <DiagnosticList diagnostics={diagnostics} />}
        <p className="inspector-lede">{info.description}</p>
        <SchemaForm
          schema={schema}
          values={edge.config as Record<string, unknown>}
          overrides={raw?.config}
          hidden={HIDDEN_FIELDS[edge.protocol]?.(source, "mode" in edge.config ? String(edge.config.mode) : undefined, edge.config, targetType)}
          onChange={(key, value) => dispatch([{ op: "setEdgeConfig", index: edge.index, key, value }], "Configure connection")}
        />
        <div className="inspector-actions">
          <button
            type="button"
            className="button button-secondary"
            title="Open the code that uses this connection (or double-click the connection)"
            onClick={() => getBridge().post({ type: "openCode", target: { kind: "edge", index: edge.index } })}
          >
            <Icon name="code" size={14} />
            Open code
          </button>
          <button
            type="button"
            className="button button-quiet button-danger"
            onClick={() => {
              dispatch([{ op: "removeEdge", index: edge.index }], "Delete connection");
              select(null);
            }}
          >
            <Icon name="trash" size={14} />
            Delete connection
          </button>
        </div>
      </div>
    </div>
  );
}
