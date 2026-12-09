import { create } from "zustand";
import type { LiveEvent, LiveSnapshot, LogEntry, LogLevel, TraceSpan, TraceSummary } from "@covise/core";
import { getBridge } from "../bridge";

export type ActivityTab = "traces" | "logs" | "events";

export interface Hop {
  from: string;
  to: string;
  edge?: string;
  error: boolean;
  spanId: string;
}

export interface Replay {
  traceId: string;
  hops: Hop[];
  /** Index of the hop being shown; -1 before the first. */
  step: number;
  playing: boolean;
}

export interface LogFilter {
  level: "all" | "warning" | "error";
  query: string;
  traceId?: string;
}

const MAX_TRACES = 300;
const MAX_LOGS = 3000;
const MAX_EVENTS = 300;
const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warning: 2, error: 3 };

interface LiveState {
  snapshot: LiveSnapshot | null;
  traces: TraceSummary[];
  logs: LogEntry[];
  events: LiveEvent[];
  unseenErrors: number;
  panelOpen: boolean;
  tab: ActivityTab;
  openTraceId?: string;
  traceSpans: Record<string, TraceSpan[] | null | undefined>;
  errorsOnly: boolean;
  logFilter: LogFilter;
  replay?: Replay;
  rewindAt: number | null;

  setSnapshot(snapshot: LiveSnapshot | null): void;
  feed(feed: { reset?: boolean; traces?: TraceSummary[]; logs?: LogEntry[]; events?: LiveEvent[] }): void;
  setTrace(traceId: string, spans: TraceSpan[] | null): void;
  openPanel(tab?: ActivityTab): void;
  closePanel(): void;
  setTab(tab: ActivityTab): void;
  openTrace(traceId: string | undefined): void;
  setErrorsOnly(value: boolean): void;
  setLogFilter(filter: Partial<LogFilter>): void;
  showLogsForTrace(traceId: string): void;
  startReplay(traceId: string): void;
  stepReplay(delta: number): void;
  setReplayPlaying(playing: boolean): void;
  stopReplay(): void;
  rewind(at: number | null): void;
}

export const useLive = create<LiveState>((set, get) => ({
  snapshot: null,
  traces: [],
  logs: [],
  events: [],
  unseenErrors: 0,
  panelOpen: false,
  tab: "traces",
  traceSpans: {},
  errorsOnly: false,
  logFilter: { level: "all", query: "" },
  rewindAt: null,

  setSnapshot(snapshot) {
    const previous = get().snapshot;
    const startedRunning = snapshot && snapshot.telemetry !== "off" && (!previous || previous.telemetry === "off");
    set({
      snapshot,
      ...(startedRunning ? { panelOpen: true } : {}),
      ...(snapshot?.live && get().rewindAt !== null ? { rewindAt: null } : {}),
    });
  },

  feed({ reset, traces = [], logs = [], events = [] }) {
    const state = get();
    let nextTraces = reset ? [] : state.traces;
    if (traces.length) {
      const byId = new Map(nextTraces.map((t) => [t.traceId, t]));
      for (const t of traces) byId.set(t.traceId, t);
      nextTraces = [...byId.values()].sort((a, b) => b.start - a.start).slice(0, MAX_TRACES);
    }
    const nextLogs = reset ? logs.slice(-MAX_LOGS) : logs.length ? [...state.logs, ...logs].slice(-MAX_LOGS) : state.logs;
    const nextEvents = reset ? events.slice(-MAX_EVENTS) : events.length ? [...state.events, ...events].slice(-MAX_EVENTS) : state.events;
    const newErrors = events.filter((e) => e.severity === "error").length;
    const looking = state.panelOpen && state.tab === "events";
    set({
      traces: nextTraces,
      logs: nextLogs,
      events: nextEvents,
      unseenErrors: reset ? 0 : looking ? 0 : state.unseenErrors + newErrors,
      ...(reset ? { traceSpans: {}, replay: undefined, openTraceId: undefined } : {}),
    });
  },

  setTrace(traceId, spans) {
    set({ traceSpans: { ...get().traceSpans, [traceId]: spans } });
    const replay = get().replay;
    if (replay && replay.traceId === traceId && !replay.hops.length && spans) {
      set({ replay: { ...replay, hops: hopsOf(spans), step: -1 } });
    }
  },

  openPanel(tab) {
    set({ panelOpen: true, ...(tab ? { tab } : {}), ...(tab === "events" || get().tab === "events" ? { unseenErrors: 0 } : {}) });
  },

  closePanel() {
    set({ panelOpen: false });
  },

  setTab(tab) {
    set({ tab, ...(tab === "events" ? { unseenErrors: 0 } : {}) });
  },

  openTrace(traceId) {
    set({ openTraceId: traceId });
    if (traceId && get().traceSpans[traceId] === undefined) getBridge().post({ type: "getTrace", traceId });
  },

  setErrorsOnly(errorsOnly) {
    set({ errorsOnly });
  },

  setLogFilter(filter) {
    set({ logFilter: { ...get().logFilter, ...filter } });
  },

  showLogsForTrace(traceId) {
    set({ panelOpen: true, tab: "logs", logFilter: { ...get().logFilter, traceId, level: "all", query: "" } });
  },

  startReplay(traceId) {
    const spans = get().traceSpans[traceId];
    if (spans === undefined) getBridge().post({ type: "getTrace", traceId });
    set({ replay: { traceId, hops: spans ? hopsOf(spans) : [], step: -1, playing: true } });
  },

  stepReplay(delta) {
    const replay = get().replay;
    if (!replay || !replay.hops.length) return;
    const step = Math.max(-1, Math.min(replay.hops.length - 1, replay.step + delta));
    set({ replay: { ...replay, step, playing: delta > 0 && step < replay.hops.length - 1 ? replay.playing : false } });
  },

  setReplayPlaying(playing) {
    const replay = get().replay;
    if (!replay) return;
    const restart = playing && replay.step >= replay.hops.length - 1;
    set({ replay: { ...replay, playing, step: restart ? -1 : replay.step } });
  },

  stopReplay() {
    set({ replay: undefined });
  },

  rewind(at) {
    set({ rewindAt: at });
    getBridge().post({ type: "liveAt", at });
  },
}));

/** The hops of a trace in the order they happened: what the replay walks through. */
export function hopsOf(spans: TraceSpan[]): Hop[] {
  return spans
    .filter((s) => s.hop)
    .sort((a, b) => a.start - b.start)
    .map((s) => ({ from: s.hop!.from, to: s.hop!.to, edge: s.hop!.edge, error: s.error, spanId: s.spanId }));
}

export function matchesLevel(entry: LogEntry, level: LogFilter["level"]): boolean {
  if (level === "all") return true;
  return LEVEL_RANK[entry.level] >= LEVEL_RANK[level];
}

/** Replay highlight for one block: "active" while a hop touches it, "visited" after. */
export function replayNodeState(replay: Replay | undefined, id: string): "active" | "visited" | "idle" | undefined {
  if (!replay || !replay.hops.length) return undefined;
  const current = replay.hops[replay.step];
  if (current && (current.from === id || current.to === id)) return "active";
  for (let i = 0; i < replay.step; i++) {
    const h = replay.hops[i]!;
    if (h.from === id || h.to === id) return "visited";
  }
  return "idle";
}

export function replayEdgeState(replay: Replay | undefined, edge: string): "active" | "visited" | "error" | "idle" | undefined {
  if (!replay || !replay.hops.length) return undefined;
  const current = replay.hops[replay.step];
  if (current?.edge === edge) return current.error ? "error" : "active";
  for (let i = 0; i < replay.step; i++) if (replay.hops[i]!.edge === edge) return "visited";
  return "idle";
}
