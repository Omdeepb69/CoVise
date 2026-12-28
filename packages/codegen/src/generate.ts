import { lint, normalize, type BlockRegistry, type Diagnostic, type NormalizedNode, type NormalizedSystem, type SystemModel } from "@covise/core";
import { stringify } from "yaml";
import { cassandraBlock, elasticsearchBlock, kafkaBlock, mongodbBlock, qdrantBlock, mysqlBlock, natsBlock, nginxBlock, objectStorageBlock, pgbouncerBlock, postgresBlock, postgresReplicaBlock, rabbitmqBlock, redisBlock } from "./infra.js";
import { GENERATED_HEADER } from "./naming.js";
import { externalApiBlock } from "./external.js";
import { pythonBlock } from "./python/index.js";
import { nextjsBlock } from "./web/nextjs.js";
import { collectorBlock, OTEL_COLLECTOR } from "./telemetry.js";
import type { BlockOutput, ComposeService, GeneratedFile } from "./types.js";

/**
 * A container reads some generated files through a bind mount (nginx.conf, the collector's config).
 * Compose recreates a running container only when its definition changes, not when a mounted file
 * does: without this, a changed gateway setting would not take effect until the system was stopped.
 * A label with the files' fingerprint makes their change a change of the definition.
 */
function fingerprintMounts(services: Record<string, ComposeService>, files: GeneratedFile[]): void {
  for (const service of Object.values(services)) {
    const hosts = (service.volumes ?? []).filter((v) => v.startsWith("./")).map((v) => v.slice(2).split(":")[0]!);
    const mounted = files.filter((f) => hosts.some((h) => f.path === h || f.path.startsWith(`${h}/`))).sort((a, b) => a.path.localeCompare(b.path));
    if (!mounted.length) continue;
    service.labels = { ...service.labels, "dev.covise.config": fingerprint(mounted.map((f) => `${f.path}\0${f.content}`).join("\0")) };
  }
}

/** A short content fingerprint (cyrb53). Runs in the browser too, so no node:crypto. */
function fingerprint(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}

type BlockGenerator = (system: NormalizedSystem, node: NormalizedNode) => BlockOutput;

export const GENERATORS: Record<string, BlockGenerator> = {
  nginx: nginxBlock,
  nextjs: nextjsBlock,
  "fastapi-service": (s, n) => pythonBlock(s, n, "service"),
  "websocket-service": (s, n) => pythonBlock(s, n, "service"),
  worker: (s, n) => pythonBlock(s, n, "worker"),
  saga: (s, n) => pythonBlock(s, n, "saga"),
  "read-model": (s, n) => pythonBlock(s, n, "projection"),
  postgres: postgresBlock,
  mysql: mysqlBlock,
  mongodb: mongodbBlock,
  elasticsearch: elasticsearchBlock,
  cassandra: cassandraBlock,
  qdrant: qdrantBlock,
  nats: natsBlock,
  pgbouncer: pgbouncerBlock,
  "postgres-replica": postgresReplicaBlock,
  redis: redisBlock,
  rabbitmq: rabbitmqBlock,
  kafka: kafkaBlock,
  "object-storage": objectStorageBlock,
  "external-api": externalApiBlock,
};

export interface GenerateResult {
  ok: boolean;
  files: GeneratedFile[];
  diagnostics: Diagnostic[];
}

function prune<T>(value: T): T {
  if (Array.isArray(value)) return value.map(prune) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, prune(v)]),
    ) as T;
  }
  return value;
}

export function generate(model: SystemModel, registry: BlockRegistry): GenerateResult {
  const system = normalize(model, registry);
  const diagnostics = lint(system);
  const errors = diagnostics.filter((d) => d.severity === "error");
  if (errors.length) return { ok: false, files: [], diagnostics };

  const services: Record<string, ComposeService> = {};
  const volumes = new Set<string>();
  const files: GeneratedFile[] = [];
  for (const node of [...system.nodes].sort((a, b) => a.id.localeCompare(b.id))) {
    const generator = GENERATORS[node.type];
    if (!generator) {
      diagnostics.push({
        code: "no-generator",
        severity: "error",
        message: `${node.id}: Covise cannot generate ${node.manifest.label} yet.`,
        target: { kind: "node", id: node.id },
      });
      continue;
    }
    const out = generator(system, node);
    for (const [name, service] of Object.entries(out.services)) {
      if (services[name]) {
        diagnostics.push({
          code: "name-collision",
          severity: "error",
          message: `Two blocks generate a container named "${name}". Rename one of them.`,
          target: { kind: "node", id: node.id },
        });
      }
      services[name] = service;
    }
    for (const v of out.volumes ?? []) volumes.add(v);
    files.push(...out.files);
  }
  const reserved = system.nodes.find((n) => n.id === OTEL_COLLECTOR || n.id.startsWith(`${OTEL_COLLECTOR}-`));
  if (reserved) {
    diagnostics.push({
      code: "name-collision",
      severity: "error",
      message: `"${reserved.id}" is reserved for the telemetry collector. Rename the block.`,
      target: { kind: "node", id: reserved.id },
    });
  }
  if (diagnostics.some((d) => d.severity === "error")) return { ok: false, files: [], diagnostics };

  const collector = collectorBlock(system);
  Object.assign(services, collector.services);
  files.push(...collector.files);

  fingerprintMounts(services, files);

  const compose = prune({
    name: system.name,
    services: Object.fromEntries(Object.entries(services).sort(([a], [b]) => a.localeCompare(b))),
    volumes: volumes.size ? Object.fromEntries([...volumes].sort().map((v) => [v, {}])) : undefined,
  });

  files.push({
    path: "docker-compose.yml",
    owner: "generated",
    content: `# ${GENERATED_HEADER}\n# Start everything: docker compose up -d --build --wait\n${stringify(compose, { lineWidth: 0, aliasDuplicateObjects: false })}`,
  });
  const example = envExample(files.at(-1)!.content);
  if (example) files.push({ path: ".env.example", owner: "generated", content: example });
  files.push({ path: "README.md", owner: "scaffold", content: readme(system) });
  files.push({ path: ".gitignore", owner: "scaffold", content: "__pycache__/\n*.pyc\n.venv/\n.env\n" });
  files.push({
    path: "ruff.toml",
    owner: "scaffold",
    content: `line-length = 120
target-version = "py312"

[lint]
select = ["E", "F", "W", "I", "UP", "B", "ASYNC"]

[lint.isort]
known-first-party = ["app", "gen"]
`,
  });

  files.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, files, diagnostics };
}

function readme(system: NormalizedSystem): string {
  const gateway = system.nodes.find((n) => n.manifest.entrypoint);
  const port = gateway ? Number(gateway.config.hostPort) : undefined;
  return `# ${system.name}

Designed in Covise. \`system.yaml\` is the source of truth: open it in VS Code to
see and edit the architecture, then run **Covise: Generate**.

## Run

\`\`\`sh
docker compose up -d --build --wait
\`\`\`
${port ? `\nThen open http://localhost:${port}.\n` : ""}
## Layout

| Path | Owner |
| --- | --- |
| \`services/<name>/gen/\`, \`docker-compose.yml\`, \`infra/\` | Generated. Rewritten on every generate. |
| \`services/<name>/app/\`, \`requirements.txt\`, \`migrations/versions/\` | Yours. Created once, never overwritten. |
| Web apps: \`services/<name>/app/\`, \`api/\`, \`package.json\`, \`next.config.ts\` | Yours. Created once, never overwritten. |

## Blocks

${system.nodes.map((n) => `- **${n.id}**: ${n.manifest.label} (${n.manifest.technology})`).join("\n")}
`;
}

/**
 * Every variable the compose file reads, with what it falls back to: copy to .env (git-ignored)
 * and set real values before anyone else can reach the system.
 */
function envExample(compose: string): string | undefined {
  const vars = new Map<string, { fallback?: string; required?: string }>();
  for (const m of compose.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*)|:\?([^}]*))\}/g)) {
    const [, name, fallback, required] = m;
    // Covise's own live-view wiring, set by the extension: not the project's to choose.
    if (!name || name.startsWith("COVISE_")) continue;
    vars.set(name, fallback !== undefined ? { fallback } : { required });
  }
  if (!vars.size) return undefined;
  const lines = [...vars].sort(([a], [b]) => a.localeCompare(b)).map(([name, v]) =>
    v.required !== undefined
      ? `# Required: ${v.required}\n${name}=`
      : /PASSWORD|SECRET|KEY/.test(name)
        ? `# Development default: ${v.fallback?.replace(/\$\$/g, "$") || "(empty)"}\n# ${name}=`
        : `# ${name}=${v.fallback ?? ""}`,
  );
  return `# ${GENERATED_HEADER}
# Variables docker-compose.yml reads. Copy this file to .env (git-ignored, never commit it),
# uncomment a line and set a real value: docker compose reads .env on every start.
# Unset, each falls back to the development default shown: fine on your laptop, not elsewhere.
# Generate a secret with: openssl rand -hex 32 (letters and digits only: passwords go into connection URLs)

${lines.join("\n\n")}
`;
}
