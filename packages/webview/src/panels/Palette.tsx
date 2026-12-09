import { useEffect, useMemo, useRef, useState } from "react";
import { registry } from "@covise/blocks";
import { CATEGORY_LABEL, type BlockCategory } from "@covise/core";
import { Icon, type IconName } from "../components/Icon";
import { BLOCK_DRAG_TYPE } from "../canvas/Canvas";

const ORDER: BlockCategory[] = ["edge", "frontend", "compute", "database", "cache", "messaging", "storage", "external"];

export function Palette() {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.key !== "/" || target?.closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      search.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = registry
      .all()
      .filter((m) => !q || [m.label, m.technology, m.description, m.type].some((s) => s.toLowerCase().includes(q)));
    return ORDER.map((category) => ({ category, blocks: matches.filter((m) => m.category === category) })).filter((g) => g.blocks.length);
  }, [query]);

  const add = (type: string) => window.dispatchEvent(new CustomEvent("covise:add-block", { detail: type }));

  return (
    <aside className="palette" aria-label="Block library">
      <div className="palette-search">
        <Icon name="search" size={14} />
        <input
          ref={search}
          type="search"
          placeholder="Search blocks"
          aria-label="Search blocks"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setQuery("");
              (e.target as HTMLInputElement).blur();
            }
            if (e.key === "Enter" && groups[0]?.blocks[0]) add(groups[0].blocks[0].type);
          }}
          spellCheck={false}
          autoComplete="off"
        />
        <kbd aria-hidden="true">/</kbd>
      </div>
      <div className="palette-groups">
        {groups.length === 0 && <p className="palette-empty">No block matches “{query}”.</p>}
        {groups.map((group) => (
          <section key={group.category} className="palette-group" aria-labelledby={`cat-${group.category}`}>
            <h2 id={`cat-${group.category}`}>{CATEGORY_LABEL[group.category]}</h2>
            <ul>
              {group.blocks.map((block) => (
                <li key={block.type}>
                  <button
                    type="button"
                    className="palette-item"
                    data-category={block.category}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(BLOCK_DRAG_TYPE, block.type);
                      e.dataTransfer.effectAllowed = "copy";
                    }}
                    onClick={() => add(block.type)}
                    title={block.description}
                  >
                    <span className="palette-item-icon">
                      <Icon name={block.icon as IconName} size={14} />
                    </span>
                    <span className="palette-item-text">
                      <span className="palette-item-label">{block.label}</span>
                      <span className="palette-item-tech">{block.technology}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <p className="palette-hint">Drag onto the canvas, or press Enter to add at the center.</p>
    </aside>
  );
}
