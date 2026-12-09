import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import { gunzipSync } from "node:zlib";
import { parseMetrics, parseTraces, type MetricPoint, type Span } from "../otlp.js";

/** What containers use to reach the host; Compose maps it with extra_hosts: host-gateway. */
export const CONTAINER_HOST = "host.docker.internal";
const MAX_BODY = 16 * 1024 * 1024;

function docker(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn("docker", args);
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(out.trim()));
  });
}

/**
 * The address to listen on so containers can reach us, and nothing else can.
 *
 * Docker Desktop forwards host.docker.internal to the host's loopback, so
 * 127.0.0.1 works there. On Linux, host-gateway is the docker0 bridge address,
 * which only the host and its containers can reach. Never 0.0.0.0: that would
 * expose the receiver to the network.
 */
export async function resolveBindHost(): Promise<string> {
  const os = await docker(["info", "--format", "{{.OperatingSystem}}"]);
  if (/docker desktop/i.test(os) || process.platform !== "linux") return "127.0.0.1";
  const gateway = await docker(["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"]);
  return /^\d+\.\d+\.\d+\.\d+$/.test(gateway) ? gateway : "127.0.0.1";
}

export interface ReceiverOptions {
  token: string;
  host?: string;
  /** Port to try first; falls back to any free port. */
  port?: number;
  onTraces: (spans: Span[]) => void;
  onMetrics: (points: MetricPoint[]) => void;
}

export interface Receiver {
  host: string;
  port: number;
  /** The URL containers send to. */
  endpoint: string;
  close(): Promise<void>;
}

function authorized(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const got = Buffer.from(header ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** OTLP/HTTP receiver for JSON-encoded traces and metrics from the Covise collector. */
export async function startReceiver(options: ReceiverOptions): Promise<Receiver> {
  const host = options.host ?? (await resolveBindHost());
  const server = http.createServer((req, res) => {
    const reply = (status: number, body = "{}") => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    };
    if (req.method !== "POST") return reply(405);
    if (!authorized(req.headers.authorization, options.token)) return reply(401);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reply(413);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (res.writableEnded) return;
      try {
        let raw = Buffer.concat(chunks);
        if (req.headers["content-encoding"] === "gzip") raw = gunzipSync(raw);
        const body = JSON.parse(raw.toString("utf8")) as unknown;
        if (req.url?.startsWith("/v1/traces")) options.onTraces(parseTraces(body));
        else if (req.url?.startsWith("/v1/metrics")) options.onMetrics(parseMetrics(body));
        reply(200);
      } catch {
        reply(400, JSON.stringify({ message: "expected OTLP JSON" }));
      }
    });
  });

  const listen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (e: Error) => reject(e);
      server.once("error", onError);
      server.listen(port, host, () => {
        server.off("error", onError);
        resolve((server.address() as { port: number }).port);
      });
    });
  let port: number;
  try {
    port = await listen(options.port ?? 0);
  } catch {
    port = await listen(0);
  }
  return {
    host,
    port,
    endpoint: `http://${CONTAINER_HOST}:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        // The collector keeps its connection alive between exports: without this, close() can wait forever.
        server.closeAllConnections();
      }),
  };
}
