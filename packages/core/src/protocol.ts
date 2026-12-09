import type { Op } from "./document.js";
import type { LiveEvent, LiveSnapshot, LogEntry, TraceSpan, TraceSummary } from "./live.js";

export type RunState = "stopped" | "starting" | "running" | "stopping" | "unknown";

export interface GenerateSummary {
  at: number;
  ok: boolean;
  written: number;
  created: number;
  removed: number;
  conflicts: string[];
  message?: string;
}

export type HostMessage =
  | { type: "document"; text: string; version: number }
  | { type: "generated"; summary: GenerateSummary }
  | { type: "runState"; state: RunState }
  | { type: "error"; message: string }
  | { type: "focus"; target: { kind: "node"; id: string } | { kind: "edge"; index: number } }
  | { type: "live"; snapshot: LiveSnapshot | null }
  | { type: "liveFeed"; reset?: boolean; traces?: TraceSummary[]; logs?: LogEntry[]; events?: LiveEvent[] }
  | { type: "trace"; traceId: string; spans: TraceSpan[] | null };

export type WebviewMessage =
  | { type: "ready" }
  | { type: "ops"; ops: Op[]; label?: string }
  | { type: "generate"; force?: boolean }
  | { type: "run" }
  | { type: "stop" }
  | { type: "openText" }
  /** Open a block's code or configuration, or the line where a service uses a connection. */
  | { type: "openCode"; target: { kind: "node"; id: string } | { kind: "edge"; index: number } }
  | { type: "openUrl"; url: string }
  | { type: "getTrace"; traceId: string }
  /** Look at a past moment (epoch ms), or null to follow live again. */
  | { type: "liveAt"; at: number | null };
