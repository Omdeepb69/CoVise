import type { Diagnostic } from "@covise/core";
import { SeverityIcon } from "../components/Icon";
import { useStore } from "../store";

export function DiagnosticList({ diagnostics, navigable = false }: { diagnostics: Diagnostic[]; navigable?: boolean }) {
  const focus = useStore((s) => s.focus);
  return (
    <ul className="diagnostics">
      {diagnostics.map((d, i) => {
        const target = d.target.kind === "system" ? null : d.target.kind === "node" ? { kind: "node" as const, id: d.target.id } : { kind: "edge" as const, index: d.target.index };
        const body = (
          <>
            <SeverityIcon severity={d.severity} />
            <span className="diagnostic-text">
              <span className="diagnostic-message">{d.message}</span>
              {d.explain && (
                <details className="diagnostic-explain" onClick={(e) => e.stopPropagation()}>
                  <summary>Why it matters</summary>
                  <p>{d.explain}</p>
                </details>
              )}
            </span>
          </>
        );
        return (
          <li key={`${d.code}-${i}`} className="diagnostic" data-severity={d.severity}>
            {navigable && target ? (
              <div className="diagnostic-row">
                <button type="button" className="diagnostic-jump" onClick={() => focus(target)} aria-label={`Show ${d.message}`} />
                {body}
              </div>
            ) : (
              <div className="diagnostic-row">{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
