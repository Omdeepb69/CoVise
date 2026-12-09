import { useMemo } from "react";
import { CATEGORY_LABEL, type BlockCategory } from "@covise/core";
import { useStore } from "../store";
import { DiagnosticList } from "./DiagnosticList";

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 } as const;

export function SystemOverview() {
  const system = useStore((s) => s.system);
  const diagnostics = useStore((s) => s.diagnostics);
  const description = useStore((s) => s.model.description);
  const sorted = useMemo(() => [...diagnostics].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]), [diagnostics]);
  const counts = useMemo(() => {
    const byCategory = new Map<BlockCategory, number>();
    for (const n of system.nodes) byCategory.set(n.manifest.category, (byCategory.get(n.manifest.category) ?? 0) + 1);
    return [...byCategory];
  }, [system]);
  const errors = diagnostics.filter((d) => d.severity === "error").length;
  const warnings = diagnostics.filter((d) => d.severity === "warning").length;

  return (
    <div className="inspector-body">
      <header className="inspector-head overview-head">
        <div className="inspector-titles">
          <h2 className="overview-name">{system.name}</h2>
          <p className="inspector-subtitle">{description ?? "System overview"}</p>
        </div>
      </header>
      <div className="inspector-scroll">
        <dl className="stats">
          <div>
            <dt>Blocks</dt>
            <dd>{system.nodes.length}</dd>
          </div>
          <div>
            <dt>Connections</dt>
            <dd>{system.edges.length}</dd>
          </div>
          <div data-tone={errors ? "error" : warnings ? "warning" : "ok"}>
            <dt>Issues</dt>
            <dd>{errors + warnings}</dd>
          </div>
        </dl>
        {counts.length > 0 && (
          <ul className="category-counts">
            {counts.map(([category, n]) => (
              <li key={category} data-category={category}>
                <span className="category-dot" aria-hidden="true" />
                {CATEGORY_LABEL[category]}
                <span className="count">{n}</span>
              </li>
            ))}
          </ul>
        )}
        <section className="overview-section">
          <h3>Design review</h3>
          {sorted.length ? (
            <DiagnosticList diagnostics={sorted} navigable />
          ) : (
            <p className="muted">{system.nodes.length ? "No issues found in this design." : "Add blocks to get a design review."}</p>
          )}
        </section>
        <p className="overview-hint">Select a block or connection to configure it and learn how it behaves.</p>
      </div>
    </div>
  );
}
