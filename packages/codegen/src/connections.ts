import type { NormalizedEdge, NormalizedNode, NormalizedSystem, Protocol } from "@covise/core";
import { envPrefix, pascal, pyIdent } from "./naming.js";

export const SERVICE_PORT = 8000;
export const S3_PORT = 8333;

export interface Dependency {
  target: NormalizedNode;
  protocol: Protocol;
  edges: NormalizedEdge[];
  ident: string;
  pascal: string;
  env: string;
}

export function dependencies(system: NormalizedSystem, node: NormalizedNode): Dependency[] {
  const deps = new Map<string, Dependency>();
  for (const edge of system.edges) {
    if (edge.from !== node.id) continue;
    const key = `${edge.to}:${edge.protocol}`;
    const existing = deps.get(key);
    if (existing) {
      existing.edges.push(edge);
      continue;
    }
    const target = system.nodes.find((n) => n.id === edge.to);
    if (!target) continue;
    deps.set(key, {
      target,
      protocol: edge.protocol,
      edges: [edge],
      ident: pyIdent(target.id),
      pascal: pascal(target.id),
      env: envPrefix(target.id),
    });
  }
  return [...deps.values()].sort((a, b) => a.target.id.localeCompare(b.target.id));
}

function str(node: NormalizedNode, key: string): string {
  const value = node.config[key];
  if (typeof value !== "string") throw new Error(`${node.id}.${key} must be a string`);
  return value;
}

export function clientEnv(dep: Dependency): Record<string, string> {
  const { target, env } = dep;
  switch (dep.protocol) {
    case "sql":
      return {
        [`${env}_URL`]: `postgresql+asyncpg://${str(target, "user")}:${str(target, "password")}@${target.id}:5432/${str(target, "database")}`,
      };
    case "redis":
      return { [`${env}_URL`]: `redis://${target.id}:6379/0` };
    case "amqp":
      return { [`${env}_URL`]: `amqp://${str(target, "user")}:${str(target, "password")}@${target.id}:5672/` };
    case "kafka":
      return { [`${env}_BOOTSTRAP_SERVERS`]: `${target.id}:9092` };
    case "s3":
      return {
        [`${env}_ENDPOINT`]: `http://${target.id}:${S3_PORT}`,
        [`${env}_ACCESS_KEY`]: str(target, "accessKey"),
        [`${env}_SECRET_KEY`]: str(target, "secretKey"),
        [`${env}_REGION`]: "us-east-1",
      };
    case "http": {
      if (!isExternal(target)) return { [`${env}_BASE_URL`]: `http://${target.id}:${SERVICE_PORT}` };
      const keyVar = str(target, "apiKeyEnv");
      const real = target.config.mode === "real";
      return {
        [`${env}_BASE_URL`]: real ? str(target, "baseUrl") : `http://${target.id}:${SERVICE_PORT}`,
        // Compose interpolation: the key is read from the environment or .env at start, never written to disk by Covise.
        [`${env}_API_KEY`]: real ? `\${${keyVar}:?Set ${keyVar} in .env to call ${target.id}}` : `\${${keyVar}:-mock-key}`,
      };
    }
  }
}

export const isExternal = (node: NormalizedNode) => node.type === "external-api";

export function settingsFields(dep: Dependency): string[] {
  const p = dep.ident;
  switch (dep.protocol) {
    case "sql":
    case "redis":
    case "amqp":
      return [`${p}_url: str`];
    case "kafka":
      return [`${p}_bootstrap_servers: str`];
    case "s3":
      return [`${p}_endpoint: str`, `${p}_access_key: str`, `${p}_secret_key: str`, `${p}_region: str = "us-east-1"`];
    case "http":
      return isExternal(dep.target) ? [`${p}_base_url: str`, `${p}_api_key: str = ""`] : [`${p}_base_url: str`];
  }
}
