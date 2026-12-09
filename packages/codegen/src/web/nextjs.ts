import type { NormalizedNode, NormalizedSystem } from "@covise/core";
import { clientEnv, dependencies, SERVICE_PORT, type Dependency } from "../connections.js";
import { GENERATED_HEADER, pascal, pyIdent } from "../naming.js";
import { pythonContext } from "../python/index.js";
import { OTEL_COLLECTOR, OTLP_HTTP_PORT } from "../telemetry.js";
import type { BlockOutput, GeneratedFile } from "../types.js";
import { starterPages } from "./starter.js";

/** Exact versions: every build of the generated app resolves the same packages. */
export const NEXT_VERSIONS = {
  next: "16.5.1",
  react: "19.3.1",
  "react-dom": "19.3.1",
  "openapi-fetch": "0.17.0",
  "@vercel/otel": "2.3.0",
  // @vercel/otel's peers. api stays below 1.10 because @opentelemetry/resources 2.x requires it.
  "@opentelemetry/api": "1.9.1",
  "@opentelemetry/api-logs": "0.223.2",
  "@opentelemetry/instrumentation": "0.223.2",
  "@opentelemetry/resources": "2.12.1",
  "@opentelemetry/sdk-logs": "0.223.2",
  "@opentelemetry/sdk-metrics": "2.12.1",
  "@opentelemetry/sdk-trace-base": "2.12.1",
} as const;

export const NEXT_DEV_VERSIONS = {
  typescript: "5.9.3",
  "@types/node": "24.19.4",
  "@types/react": "19.3.3",
  "@types/react-dom": "19.3.0",
  "openapi-typescript": "7.13.0",
} as const;

const NODE_IMAGE = "node:24-alpine";

export interface WebApi {
  dep: Dependency;
  /** camelCase name of the client in gen/server.ts and gen/browser.ts. */
  name: string;
  /** Path the browser uses through the gateway (no trailing slash, "" for the root), or undefined when the gateway does not route to it. */
  browserBase?: string;
  /** The Covise scaffold of this service has the items routes. */
  items: boolean;
  idempotency: boolean;
  timeoutMs: number;
}

export interface WebContext {
  system: NormalizedSystem;
  node: NormalizedNode;
  dir: string;
  basePath: string;
  apis: WebApi[];
  /** The gateway on the developer's machine, when one routes to this app, e.g. http://localhost:8080. */
  gatewayOrigin?: string;
}

export const jsIdent = (id: string) => {
  const p = pascal(pyIdent(id));
  return p[0]!.toLowerCase() + p.slice(1);
};

function gatewayRoute(system: NormalizedSystem, target: string) {
  for (const e of system.edges) {
    if (e.to !== target || e.protocol !== "http") continue;
    const from = system.nodes.find((n) => n.id === e.from);
    if (from?.manifest.entrypoint) return { gateway: from, path: e.config.path, strip: e.config.stripPrefix };
  }
  return undefined;
}

export function webContext(system: NormalizedSystem, node: NormalizedNode): WebContext {
  const route = gatewayRoute(system, node.id);
  const basePath = route && route.path !== "/" ? route.path.replace(/\/+$/, "") : "";
  const apis = dependencies(system, node)
    .filter((d) => d.protocol === "http" && d.target.manifest.category === "compute" && d.target.manifest.serves.includes("http"))
    .map((dep): WebApi => {
      const r = gatewayRoute(system, dep.target.id);
      // Without strip, the service sees the prefix in its paths, so the scaffold's /items would not match.
      const browserBase = r && (r.path === "/" ? "" : r.strip ? r.path.replace(/\/+$/, "") : undefined);
      const edge = dep.edges[0]!;
      return {
        dep,
        name: jsIdent(dep.target.id),
        browserBase,
        items: dep.target.type === "fastapi-service" && !!pythonContext(system, dep.target, "service").sql,
        idempotency: dep.target.config.idempotencyKeys === true,
        timeoutMs: edge.protocol === "http" ? edge.config.timeoutMs : 5000,
      };
    });
  const port = route ? Number(route.gateway.config.hostPort) : undefined;
  return {
    system,
    node,
    dir: `services/${node.id}`,
    basePath,
    apis,
    gatewayOrigin: port ? `http://localhost:${port}` : undefined,
  };
}

const f = (ctx: WebContext, path: string, content: string, owner: "generated" | "scaffold" = "generated"): GeneratedFile => ({
  path: `${ctx.dir}/${path}`,
  content: content.endsWith("\n") ? content : `${content}\n`,
  owner,
});

const header = `// ${GENERATED_HEADER}`;

function packageJson(ctx: WebContext): string {
  return `${JSON.stringify(
    {
      name: ctx.node.id,
      private: true,
      scripts: {
        dev: "next dev",
        build: "next build",
        start: "next start",
        typecheck: "tsc --noEmit",
        "gen:api": "node gen/openapi.mjs",
      },
      dependencies: NEXT_VERSIONS,
      devDependencies: NEXT_DEV_VERSIONS,
    },
    null,
    2,
  )}\n`;
}

const TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["dom", "dom.iterable", "esnext"],
    "skipLibCheck": true,
    "strict": true,
    "noEmit": true,
    "esModuleInterop": true,
    "module": "esnext",
    "moduleResolution": "bundler",
    "resolveJsonModule": true,
    "isolatedModules": true,
    "jsx": "react-jsx",
    "incremental": true,
    "plugins": [{ "name": "next" }],
    "paths": { "@/*": ["./*"] }
  },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx", "**/*.mts", ".next/types/**/*.ts", ".next/dev/types/**/*.ts"],
  "exclude": ["node_modules"]
}
`;

function dockerfile(): string {
  return `# ${GENERATED_HEADER}
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
# With a lockfile (commit one after your first npm install) the build is reproducible.
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

FROM ${NODE_IMAGE} AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN mkdir -p public && npm run build

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=${SERVICE_PORT} HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
USER node
EXPOSE ${SERVICE_PORT}
CMD ["node", "server.js"]
`;
}

const DOCKERIGNORE = `node_modules
.next
.env*.local
Dockerfile
.dockerignore
`;

function nextTs(ctx: WebContext): string {
  return `${header}
import type { NextConfig } from "next";

/**
 * Settings the rest of the system depends on. next.config.ts passes your own options through this.
 * - output "standalone": the Docker image ships only the server and the files it needs.
 * - basePath: the route prefix the gateway sends to this app (${ctx.basePath ? `"${ctx.basePath}"` : "none: it serves /"}).
 */
export function withCovise(config: NextConfig = {}): NextConfig {
  return {
    ...config,
    output: "standalone",
    basePath: ${JSON.stringify(ctx.basePath)},
  };
}
`;
}

function telemetryTs(ctx: WebContext): string {
  const urls = ctx.apis.map((a) => `/^http:\\/\\/${a.dep.target.id.replace(/[.-]/g, (c) => `\\${c}`)}:${SERVICE_PORT}(\\/|$)/`);
  return `${header}
import { context, SpanKind, type Context } from "@opentelemetry/api";
import { BatchSpanProcessor, type ReadableSpan, type Span, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { OTLPHttpProtoTraceExporter, registerOTel } from "@vercel/otel";

/**
 * Next.js records a span for every module it loads and every step of a render. They say nothing
 * about the system and bury the spans that do, so they are dropped. Kept: the request itself,
 * the render or route handler that runs your code, and every fetch your code makes.
 */
const NOISE = new Set([
  "Instrumentation.loadModule",
  "Instrumentation.register",
  "LoadComponents.loadRouteModule",
  "NextNodeServer.findPageComponents",
  "NextNodeServer.getLayoutOrPageModule",
  "NextNodeServer.createComponentTree",
  "NextNodeServer.startResponse",
  "NextNodeServer.clientComponentLoading",
  "RouteModule.prepare",
  "AppRouteRouteModule.loadUserland",
]);

class DropNextInternals implements SpanProcessor {
  constructor(private readonly inner: SpanProcessor) {}
  onStart(span: Span, parent: Context): void {
    this.inner.onStart(span, parent ?? context.active());
  }
  onEnd(span: ReadableSpan): void {
    if (span.kind === SpanKind.INTERNAL && NOISE.has(String(span.attributes["next.span_type"]))) return;
    this.inner.onEnd(span);
  }
  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }
  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
}

/** Sends traces to the Covise collector. Without OTEL_EXPORTER_OTLP_ENDPOINT (next dev on your machine) nothing is traced. */
export function registerTelemetry(): void {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return;
  registerOTel({
    serviceName: process.env.OTEL_SERVICE_NAME ?? ${JSON.stringify(ctx.node.id)},
    spanProcessors: [new DropNextInternals(new BatchSpanProcessor(new OTLPHttpProtoTraceExporter({ url: \`\${endpoint}/v1/traces\` })))],
    instrumentationConfig: {
      // traceparent goes to your own services only: never leak trace ids to third parties.
      fetch: { propagateContextUrls: [${urls.join(", ")}] },
    },
  });
}
`;
}

const INSTRUMENTATION = `${header}
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { registerTelemetry } = await import("./gen/telemetry");
    registerTelemetry();
  }
}
`;

function errorsTs(): string {
  return `${header}

/** A failed call to one of your services, with what a person can be told about it. */
export class ApiError extends Error {
  constructor(
    readonly service: string,
    readonly status: number,
    readonly detail: unknown,
    /** Seconds, from Retry-After: set when the service is overloaded or its circuit breaker is open. */
    readonly retryAfter?: number,
  ) {
    super(\`\${service} answered \${status}\`);
    this.name = "ApiError";
  }
}

interface Result<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

/** Returns the data of a successful call, or throws ApiError. */
export async function unwrap<T>(service: string, call: Promise<Result<T>>): Promise<T> {
  let result: Result<T>;
  try {
    result = await call;
  } catch (error) {
    throw new ApiError(service, 0, error);
  }
  if (result.response.ok) return result.data as T;
  const retry = Number(result.response.headers.get("retry-after"));
  throw new ApiError(service, result.response.status, result.error, Number.isFinite(retry) && retry > 0 ? retry : undefined);
}

function validation(detail: unknown): string | undefined {
  const list = (detail as { detail?: unknown } | undefined)?.detail;
  if (typeof list === "string") return list;
  if (!Array.isArray(list)) return undefined;
  const messages = list.map((d) => (d as { msg?: unknown }).msg).filter((m): m is string => typeof m === "string");
  return messages.length ? messages.join(". ") : undefined;
}

/** A sentence for the user: what happened and what to do. */
export function describeError(error: unknown): string {
  if (!(error instanceof ApiError)) return "Something went wrong. Try again.";
  const cause = error.detail as { name?: string } | undefined;
  if (error.status === 0) {
    return cause?.name === "TimeoutError" ? \`\${error.service} did not answer in time. Try again.\` : \`Could not reach \${error.service}. Try again.\`;
  }
  if (error.status === 422 || error.status === 400) return validation(error.detail) ?? "Check what you entered and try again.";
  if (error.status === 409) return "This request is still being processed. Try again in a moment.";
  if (error.status === 404) return "That no longer exists.";
  if (error.retryAfter) return \`\${error.service} is busy. Try again in \${Math.ceil(error.retryAfter)} s.\`;
  if (error.status >= 500) return \`\${error.service} had a problem (\${error.status}). Try again.\`;
  return validation(error.detail) ?? \`\${error.service} refused the request (\${error.status}).\`;
}

/** fetch with the connection's timeout from system.yaml, keeping any signal the caller passed. */
export function fetchWithTimeout(timeoutMs: number): (request: Request) => Promise<Response> {
  return (request) => globalThis.fetch(request, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]) });
}

/**
 * A key for one logical request. Create it once per submission and send the same key on every
 * retry of that submission: the service then does the work once. Works without a secure context.
 */
export function newIdempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
`;
}

function typeImport(api: WebApi): string {
  return `import type { paths as ${pascal(api.name)}Paths } from "../api/${api.dep.target.id}";`;
}

function serverTs(ctx: WebContext): string {
  return `${header}
// Clients for server components, route handlers and Server Actions. They call each service
// directly on the internal network: never import this file from a "use client" component.
import createClient from "openapi-fetch";
${ctx.apis.map(typeImport).join("\n")}
import { fetchWithTimeout } from "./errors";
${ctx.apis
  .map((a) => {
    const env = Object.keys(clientEnv(a.dep))[0]!;
    return `
/** ${a.dep.target.id} at ${env} (http://${a.dep.target.id}:${SERVICE_PORT} in Docker). Timeout ${a.timeoutMs} ms, from the connection in system.yaml. */
export const ${a.name} = createClient<${pascal(a.name)}Paths>({
  baseUrl: process.env.${env} ?? "http://${a.dep.target.id}:${SERVICE_PORT}",
  fetch: fetchWithTimeout(${a.timeoutMs}),
});`;
  })
  .join("\n")}
`;
}

function browserTs(ctx: WebContext): string | undefined {
  const routed = ctx.apis.filter((a) => a.browserBase !== undefined);
  if (!routed.length) return undefined;
  return `${header}
// Clients for "use client" components. They go through the gateway, on the page's own origin,
// so there is no CORS to configure. Prefer a Server Action or a server component when you can:
// the browser then never needs to reach the API at all.
import createClient from "openapi-fetch";
${routed.map(typeImport).join("\n")}
import { fetchWithTimeout } from "./errors";
${routed
  .map(
    (a) => `
/** ${a.dep.target.id}, routed by the gateway at "${a.browserBase || "/"}". */
export const ${a.name} = createClient<${pascal(a.name)}Paths>({ baseUrl: ${JSON.stringify(a.browserBase)}, fetch: fetchWithTimeout(${a.timeoutMs}) });`,
  )
  .join("\n")}
`;
}

function openapiScript(ctx: WebContext): string {
  const targets = ctx.apis.map((a) => ({ id: a.dep.target.id, file: `api/${a.dep.target.id}.d.ts` }));
  return `${header}
// npm run gen:api: replace the types in api/ with the real OpenAPI schema of each running service.
// Start the system first (docker compose up -d --wait). The schema is read from inside the
// ${ctx.node.id} container, which can reach every service it calls.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const compose = ["compose", "-f", join(import.meta.dirname, "..", "..", "..", "docker-compose.yml")];
const targets = ${JSON.stringify(targets)};
const dir = mkdtempSync(join(tmpdir(), "covise-openapi-"));
try {
  for (const { id, file } of targets) {
    const script = \`fetch("http://\${id}:${SERVICE_PORT}/openapi.json").then(async (r) => { if (!r.ok) throw new Error(String(r.status)); process.stdout.write(await r.text()); })\`;
    const schema = execFileSync("docker", [...compose, "exec", "-T", ${JSON.stringify(ctx.node.id)}, "node", "-e", script], { encoding: "utf8" });
    const input = join(dir, \`\${id}.json\`);
    writeFileSync(input, schema);
    execFileSync("npx", ["openapi-typescript", input, "-o", join(import.meta.dirname, "..", file)], { stdio: "inherit" });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
`;
}

/** openapi-typescript's own format, for the routes Covise scaffolds. npm run gen:api replaces it with the real schema. */
function starterTypes(api: WebApi): string {
  const none = `parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };`;
  const json = (status: number, type: string) => `${status}: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": ${type};
                };
            };`;
  const methods = (set: Record<string, string>) =>
    ["get", "put", "post", "delete", "options", "head", "patch", "trace"]
      .map((m) => (set[m] ? `        ${m}: operations["${set[m]}"];` : `        ${m}?: never;`))
      .join("\n");
  const paths = [
    `    "/": {
        ${none}
${methods({ get: "index__get" })}
    };`,
    ...(api.items
      ? [
          `    "/items": {
        ${none}
${methods({ get: "list_items_items_get", post: "create_item_items_post" })}
    };`,
          `    "/items/{item_id}": {
        ${none}
${methods({ get: "get_item_items__item_id__get" })}
    };`,
        ]
      : []),
  ];
  const invalid = json(422, 'components["schemas"]["HTTPValidationError"]');
  const ops = [
    `    index__get: {
        ${none}
        requestBody?: never;
        responses: {
            ${json(200, "{\n                        [key: string]: string;\n                    }")}
        };
    };`,
    ...(api.items
      ? [
          `    list_items_items_get: {
        parameters: {
            query?: {
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            ${json(200, 'components["schemas"]["ItemOut"][]')}
            ${invalid}
        };
    };`,
          `    create_item_items_post: {
        ${none}
        requestBody: {
            content: {
                "application/json": components["schemas"]["ItemIn"];
            };
        };
        responses: {
            ${json(201, 'components["schemas"]["ItemOut"]')}
            ${invalid}
        };
    };`,
          `    get_item_items__item_id__get: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                item_id: number;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            ${json(200, 'components["schemas"]["ItemOut"]')}
            ${invalid}
        };
    };`,
        ]
      : []),
  ];
  const schemas = api.items
    ? `        HTTPValidationError: {
            detail?: components["schemas"]["ValidationError"][];
        };
        ItemIn: {
            name: string;
        };
        ItemOut: {
            id: number;
            name: string;
            /** Format: date-time */
            created_at: string;
        };
        ValidationError: {
            loc: (string | number)[];
            msg: string;
            type: string;
            input?: unknown;
            ctx?: Record<string, never>;
        };`
    : "";
  return `/**
 * Types for ${api.dep.target.id}'s API, written by Covise for the routes it scaffolded.
 * When you change the service's routes, run npm run gen:api with the system running:
 * it replaces this file with types generated from the service's real OpenAPI schema.
 */

export interface paths {
${paths.join("\n")}
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
${schemas}
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
${ops.join("\n")}
}
`;
}

function envDevelopment(ctx: WebContext): string {
  const lines = ctx.apis.map((a) => {
    const env = Object.keys(clientEnv(a.dep))[0]!;
    return a.browserBase !== undefined && ctx.gatewayOrigin
      ? `${env}=${ctx.gatewayOrigin}${a.browserBase}`
      : `# ${a.dep.target.id} is not routed by a gateway, so next dev on your machine cannot reach it.\n# Route it, or run the app in Docker.\n# ${env}=`;
  });
  const routed = ctx.apis.some((a) => a.browserBase !== undefined) && ctx.gatewayOrigin;
  return `# Used by next dev only (the Docker image gets its URLs from docker-compose.yml).
${routed ? "# Run the system first, then npm run dev: server code reaches the APIs through the gateway.\n" : ""}${lines.join("\n")}
`;
}

const GITIGNORE = `node_modules/
.next/
next-env.d.ts
*.tsbuildinfo
.env*.local
`;

export function nextjsFiles(ctx: WebContext): GeneratedFile[] {
  const browser = browserTs(ctx);
  return [
    f(ctx, "Dockerfile", dockerfile()),
    f(ctx, ".dockerignore", DOCKERIGNORE),
    f(ctx, "instrumentation.ts", INSTRUMENTATION),
    f(ctx, "gen/next.ts", nextTs(ctx)),
    f(ctx, "gen/telemetry.ts", telemetryTs(ctx)),
    f(ctx, "gen/errors.ts", errorsTs()),
    ...(ctx.apis.length ? [f(ctx, "gen/server.ts", serverTs(ctx)), f(ctx, "gen/openapi.mjs", openapiScript(ctx))] : []),
    ...(browser ? [f(ctx, "gen/browser.ts", browser)] : []),
    f(ctx, "package.json", packageJson(ctx), "scaffold"),
    f(ctx, "tsconfig.json", TSCONFIG, "scaffold"),
    f(ctx, ".gitignore", GITIGNORE, "scaffold"),
    f(ctx, "next.config.ts", `import { withCovise } from "./gen/next";\n\nexport default withCovise({\n  // Your Next.js options go here.\n});\n`, "scaffold"),
    ...(ctx.apis.length ? [f(ctx, ".env.development", envDevelopment(ctx), "scaffold")] : []),
    ...ctx.apis.map((a) => f(ctx, `api/${a.dep.target.id}.d.ts`, starterTypes(a), "scaffold")),
    ...starterPages(ctx).map((p) => f(ctx, p.path, p.content, "scaffold")),
  ];
}

export function nextjsBlock(system: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const ctx = webContext(system, node);
  const environment: Record<string, string> = {
    OTEL_SERVICE_NAME: node.id,
    OTEL_RESOURCE_ATTRIBUTES: `covise.node=${node.id},service.namespace=${system.name}`,
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://${OTEL_COLLECTOR}:${OTLP_HTTP_PORT}`,
  };
  for (const a of ctx.apis) Object.assign(environment, clientEnv(a.dep));
  return {
    files: nextjsFiles(ctx),
    services: {
      [node.id]: {
        build: { context: `./${ctx.dir}` },
        environment,
        // A TCP probe: the standalone server listens once it can serve. An HTTP probe would
        // put a request every few seconds into the traces and the live view.
        healthcheck: {
          test: [
            "CMD",
            "node",
            "-e",
            `require("net").connect(${SERVICE_PORT}, "127.0.0.1").on("connect", () => process.exit(0)).on("error", () => process.exit(1))`,
          ],
          interval: "5s",
          timeout: "5s",
          retries: 12,
          start_period: "10s",
        },
        restart: "unless-stopped",
        stop_grace_period: "10s",
        labels: { "dev.covise.node": node.id, "dev.covise.type": node.type },
        deploy: { replicas: Number(node.config.replicas ?? 1), resources: { limits: { memory: `${Number(node.config.memoryMb ?? 256)}m` } } },
      },
    },
  };
}
