import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { formatRate, type TimelinePoint } from "@covise/core";
import { useLive } from "./liveStore";

export function clock(at: number, ms = false): string {
  const d = new Date(at);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${ms ? `.${pad(d.getMilliseconds(), 3)}` : ""}`;
}

const HEIGHT = 36;

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function area(points: TimelinePoint[], key: "rate" | "errors", x: (at: number) => number, y: (v: number) => number): string {
  if (!points.length) return "";
  const top = points.map((p) => `${x(p.at).toFixed(1)},${y(p[key]).toFixed(1)}`).join(" L");
  return `M${x(points[0]!.at).toFixed(1)},${HEIGHT} L${top} L${x(points[points.length - 1]!.at).toFixed(1)},${HEIGHT} Z`;
}

/** Requests per second over the whole session. Click or drag to look at a past moment. */
export function Timeline() {
  const timeline = useLive((s) => s.snapshot?.timeline);
  const at = useLive((s) => s.snapshot?.at ?? 0);
  const live = useLive((s) => s.snapshot?.live ?? true);
  const rewindAt = useLive((s) => s.rewindAt);
  const rewind = useLive((s) => s.rewind);
  const [ref, width] = useWidth<HTMLDivElement>();
  const dragging = useRef(false);

  const points = timeline ?? [];
  const first = points[0]?.at ?? at;
  const last = Math.max(points[points.length - 1]?.at ?? at, first + 1000);
  const max = Math.max(1, ...points.map((p) => p.rate));
  const x = (t: number) => ((t - first) / (last - first)) * width;
  const y = (v: number) => HEIGHT - 2 - (v / max) * (HEIGHT - 6);

  const paths = useMemo(
    () => (width ? { rate: area(points, "rate", x, y), errors: area(points, "errors", x, y) } : { rate: "", errors: "" }),
    [points, width, max, first, last],
  );

  const timeAt = (clientX: number) => {
    const rect = ref.current!.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return Math.round(first + ratio * (last - first));
  };
  const onPointer = (e: PointerEvent<HTMLDivElement>) => {
    if (e.type === "pointerdown") {
      dragging.current = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    if (!dragging.current) return;
    const t = timeAt(e.clientX);
    rewind(t >= last - 1500 ? null : t);
    if (e.type === "pointerup") dragging.current = false;
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const current = rewindAt ?? last;
    const step = e.shiftKey ? 30_000 : 5_000;
    if (e.key === "ArrowLeft") rewind(Math.max(first, current - step));
    else if (e.key === "ArrowRight") rewind(current + step >= last ? null : current + step);
    else if (e.key === "End" || e.key === "Escape") rewind(null);
    else if (e.key === "Home") rewind(first);
    else return;
    e.preventDefault();
  };

  const cursor = live ? width : x(rewindAt ?? at);
  const peak = points.reduce((a, p) => Math.max(a, p.rate), 0);

  return (
    <div className="timeline">
      <div
        ref={ref}
        className="timeline-track"
        role="slider"
        tabIndex={0}
        aria-label="Session timeline"
        aria-valuemin={first}
        aria-valuemax={last}
        aria-valuenow={rewindAt ?? last}
        aria-valuetext={live ? "Live" : `Viewing ${clock(rewindAt ?? at)}`}
        onPointerDown={onPointer}
        onPointerMove={onPointer}
        onPointerUp={onPointer}
        onKeyDown={onKey}
      >
        <svg width={width} height={HEIGHT} aria-hidden="true">
          <path d={paths.rate} className="timeline-rate" />
          <path d={paths.errors} className="timeline-errors" />
          {width > 0 && <line x1={cursor} x2={cursor} y1={0} y2={HEIGHT} className="timeline-cursor" data-live={live || undefined} />}
        </svg>
      </div>
      <div className="timeline-legend">
        <span>{clock(first)}</span>
        <span className="muted">peak {formatRate(peak)}</span>
        <span>{live ? "now" : clock(rewindAt ?? at)}</span>
      </div>
    </div>
  );
}
