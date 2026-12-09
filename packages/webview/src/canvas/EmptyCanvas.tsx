import { useStore } from "../store";
import { TEMPLATES } from "../templates";
import { Icon } from "../components/Icon";
import { Logo } from "../components/Logo";

export function EmptyCanvas() {
  const dispatch = useStore((s) => s.dispatch);
  return (
    <section className="empty-canvas" aria-labelledby="empty-title">
      <Logo size={64} animated />
      <h2 id="empty-title">Design a system</h2>
      <p>Drag blocks from the library, or start from a pattern and take it apart.</p>
      <ul className="template-list">
        {TEMPLATES.map((t) => (
          <li key={t.id}>
            <button type="button" className="template" onClick={() => dispatch(t.ops, `Start from ${t.title}`)}>
              <span className="template-title">{t.title}</span>
              <span className="template-summary">{t.summary}</span>
              <span className="template-lesson">
                <Icon name="arrow" size={12} />
                {t.lesson}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
