import { lint, normalize, type BlockRegistry, type Diagnostic, type NormalizedNode, type NormalizedSystem, type SystemModel } from "@covise/core";
import { stringify } from "yaml";
import { kafkaBlock, nginxBlock, objectStorageBlock, postgresBlock, rabbitmqBlock, redisBlock } from "./infra.js";
import { GENERATED_HEADER } from "./naming.js";
import { externalApiBlock } from "./external.js";
import { pythonBlock } from "./python/index.js";
import { nextjsBlock } from "./web/nextjs.js";
import { collectorBlock, OTEL_COLLECTOR } from "./telemetry.js";
import type { BlockOutput, ComposeService, GeneratedFile } from "./types.js";

type BlockGenerator = (system: NormalizedSystem, node: NormalizedNode) => BlockOutput;

export const GENERATORS: Record<string, BlockGenerator> = {
  nginx: nginxBlock,
  nextjs: nextjsBlock,
  "fastapi-service": (s, n) => pythonBlock(s, n, "service"),
  worker: (s, n) => pythonBlock(s, n, "worker"),
  saga: (s, n) => pythonBlock(s, n, "saga"),
  "read-model": (s, n) => pythonBlock(s, n, "projection"),
  postgres: postgresBlock,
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
