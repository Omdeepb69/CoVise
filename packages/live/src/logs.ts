import type { LogEntry, LogLevel } from "@covise/core";

const PREFIX = /^(?<service>[a-z0-9][a-z0-9_.-]*?)-(?<n>\d+)\s+\|\s(?<ts>\d{4}-\d\d-\d\dT[\d:.]+Z)\s?(?<rest>.*)$/;
const ANSI = /\u001b\[[0-9;]*m/g;
const QUIET_FIELDS = new Set(["event", "level", "logger", "timestamp", "service", "trace_id", "span_id", "request_id", "time"]);

function levelOf(raw: unknown): LogLevel | undefined {
  const v = String(raw ?? "").toLowerCase();
  if (v === "debug") return "debug";
  if (v === "info" || v === "notice") return "info";
  if (v === "warning" || v === "warn") return "warning";
  if (v === "error" || v === "critical" || v === "exception" || v === "fatal") return "error";
  return undefined;
}

function textLevel(text: string): LogLevel {
  if (/\b(FATAL|PANIC|ERROR|CRITICAL)\b|\[error\]|Traceback \(most recent call last\)|\bException\b/.test(text)) return "error";
  if (/\bWARN(ING)?\b|\[warning\]|\[warn\]/i.test(text)) return "warning";
  if (/\bDEBUG\b|\[debug\]/.test(text)) return "debug";
  return "info";
}

export interface ParsedLine {
  service: string;
  instance: string;
  entry: Omit<LogEntry, "id" | "node">;
}

/** One line of `docker compose logs --timestamps --no-color`. */
export function parseComposeLine(line: string): ParsedLine | undefined {
  const m = PREFIX.exec(line.replace(ANSI, "").trimEnd());
  if (!m?.groups) return undefined;
  const { service, n, ts, rest } = m.groups as { service: string; n: string; ts: string; rest: string };
  const at = Date.parse(ts);
  const instance = `${service}-${n}`;
  const text = rest.trim();
  if (text.startsWith("{")) {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      const fields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(json)) if (!QUIET_FIELDS.has(k)) fields[k] = v;
      let level = levelOf(json.level);
      let message = typeof json.event === "string" ? json.event : "";
      if (!message && typeof json.method === "string" && json.status !== undefined) {
        // nginx access log (covise_json format)
        const status = Number(json.status);
        level = status >= 500 ? "error" : status >= 400 ? "warning" : "info";
        message = `${json.method} ${String(json.path ?? "")} ${status}`;
      }
      return {
        service,
        instance,
        entry: {
          at,
          instance,
          level: level ?? "info",
          message: message || text,
          traceId: typeof json.trace_id === "string" ? json.trace_id : undefined,
          requestId: typeof json.request_id === "string" ? json.request_id : undefined,
          fields: Object.keys(fields).length ? fields : undefined,
        },
      };
    } catch {
      // not JSON after all
    }
  }
  return { service, instance, entry: { at, instance, level: textLevel(text), message: text } };
}
