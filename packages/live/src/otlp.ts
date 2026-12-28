import type { SpanKindName } from "@covise/core";

/** OTLP/JSON as the collector's otlphttp exporter sends it (encoding: json). */
type AnyValue =
  | { stringValue: string }
  | { intValue: string | number }
  | { doubleValue: number }
  | { boolValue: boolean }
  | { arrayValue: { values?: AnyValue[] } }
  | { kvlistValue: { values?: KeyValue[] } }
  | Record<string, never>;

interface KeyValue {
  key: string;
  value?: AnyValue;
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind?: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes?: KeyValue[];
  events?: { timeUnixNano: string; name: string; attributes?: KeyValue[] }[];
  status?: { code?: number; message?: string };
}

interface OtlpTraces {
  resourceSpans?: { resource?: { attributes?: KeyValue[] }; scopeSpans?: { spans?: OtlpSpan[] }[] }[];
}

interface NumberPoint {
  attributes?: KeyValue[];
  timeUnixNano?: string;
  asDouble?: number;
  asInt?: string | number;
}

interface OtlpMetric {
  name: string;
  gauge?: { dataPoints?: NumberPoint[] };
  sum?: { dataPoints?: NumberPoint[] };
}

interface OtlpMetrics {
  resourceMetrics?: { resource?: { attributes?: KeyValue[] }; scopeMetrics?: { metrics?: OtlpMetric[] }[] }[];
}

export type Attr = string | number | boolean;
export type Attrs = Record<string, Attr>;

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  /** The diagram node that emitted it (covise.node, else service.name). */
  node: string;
  name: string;
  kind: SpanKindName;
  start: number;
  end: number;
  error: boolean;
  statusMessage?: string;
  attributes: Attrs;
  events?: { name: string; at: number; attributes?: Attrs }[];
}

export interface MetricPoint {
  node: string;
  name: string;
  attributes: Record<string, string>;
  value: number;
  at: number;
}

const KINDS: SpanKindName[] = ["internal", "internal", "server", "client", "producer", "consumer"];

function value(v: AnyValue | undefined): Attr | undefined {
  if (!v) return undefined;
  if ("stringValue" in v) return v.stringValue;
  if ("intValue" in v) return Number(v.intValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("boolValue" in v) return v.boolValue;
  if ("arrayValue" in v) return (v.arrayValue.values ?? []).map((x) => String(value(x) ?? "")).join(",");
  return undefined;
}

export function attrs(list: KeyValue[] | undefined): Attrs {
  const out: Attrs = {};
  for (const kv of list ?? []) {
    const v = value(kv.value);
    if (v !== undefined) out[kv.key] = v;
  }
  return out;
}

/** OTLP JSON ids are hex; some producers send base64. Normalize to lowercase hex. */
export function hexId(id: string | undefined): string | undefined {
  if (!id) return undefined;
  if (/^[0-9a-f]+$/i.test(id)) return /^0+$/.test(id) ? undefined : id.toLowerCase();
  const hex = Buffer.from(id, "base64").toString("hex");
  return /^0*$/.test(hex) ? undefined : hex;
}

const nanosToMs = (n: string | number | undefined) => (n === undefined ? 0 : Number(BigInt(String(n)) / 1000n) / 1000);

function nodeOf(resource: Attrs): string {
  return String(resource["covise.node"] ?? resource["service.name"] ?? "unknown");
}

export function parseTraces(body: unknown): Span[] {
  const out: Span[] = [];
  for (const rs of (body as OtlpTraces).resourceSpans ?? []) {
    const node = nodeOf(attrs(rs.resource?.attributes));
    for (const ss of rs.scopeSpans ?? []) {
      for (const s of ss.spans ?? []) {
        const traceId = hexId(s.traceId);
        const spanId = hexId(s.spanId);
        if (!traceId || !spanId) continue;
        const a = attrs(s.attributes);
        const status = Number(a["http.response.status_code"] ?? a["http.status_code"] ?? 0);
        const declared = KINDS[s.kind ?? 1] ?? "internal";
        // The Elasticsearch client marks its own request spans internal: each is a call to the cluster.
        const kind = declared === "internal" && (a["db.system.name"] ?? a["db.system"]) === "elasticsearch" ? "client" : declared;
        out.push({
          traceId,
          spanId,
          parentSpanId: hexId(s.parentSpanId),
          node,
          name: s.name,
          kind,
          start: nanosToMs(s.startTimeUnixNano),
          end: nanosToMs(s.endTimeUnixNano),
          // A 5xx is the server's failure. A 4xx is the caller's mistake, not an error of this span.
          error: s.status?.code === 2 || (kind === "server" && status >= 500),
          statusMessage: s.status?.message || undefined,
          attributes: a,
          events: s.events?.length
            ? s.events.map((e) => ({ name: e.name, at: nanosToMs(e.timeUnixNano), attributes: attrs(e.attributes) }))
            : undefined,
        });
      }
    }
  }
  return out;
}

export function parseMetrics(body: unknown): MetricPoint[] {
  const out: MetricPoint[] = [];
  for (const rm of (body as OtlpMetrics).resourceMetrics ?? []) {
    const node = nodeOf(attrs(rm.resource?.attributes));
    for (const sm of rm.scopeMetrics ?? []) {
      for (const m of sm.metrics ?? []) {
        for (const p of (m.gauge ?? m.sum)?.dataPoints ?? []) {
          const v = p.asDouble ?? (p.asInt !== undefined ? Number(p.asInt) : undefined);
          if (v === undefined || !Number.isFinite(v)) continue;
          const a: Record<string, string> = {};
          for (const [k, val] of Object.entries(attrs(p.attributes))) a[k] = String(val);
          out.push({ node, name: m.name, attributes: a, value: v, at: nanosToMs(p.timeUnixNano) });
        }
      }
    }
  }
  return out;
}
