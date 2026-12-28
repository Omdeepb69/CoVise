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
  /** For SQL through a pooler: the database behind it, whose name and credentials the client uses. */
  backend?: NormalizedNode;
}

/** PgBouncer listens here; Postgres on 5432. */
export const PGBOUNCER_PORT = 6432;

/** Blocks that pass SQL on to another: a pooler, or a replica (a copy of its primary). */
const SQL_RELAYS = new Set(["pgbouncer", "postgres-replica"]);

/**
 * The PostgreSQL primary a SQL connection ends at, through any poolers and replicas: its
 * database name and credentials are the ones every client uses.
 */
export function sqlBackend(system: NormalizedSystem, node: NormalizedNode): NormalizedNode | undefined {
  const seen = new Set<string>();
  let current: NormalizedNode | undefined = node;
  while (current && SQL_RELAYS.has(current.type) && !seen.has(current.id)) {
    seen.add(current.id);
    const next = system.edges.find((e) => e.from === current!.id && e.protocol === "sql");
    current = next ? system.nodes.find((n) => n.id === next.to) : undefined;
  }
  return current?.type === "postgres" ? current : undefined;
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
      ...(edge.protocol === "sql" && SQL_RELAYS.has(target.type) ? { backend: sqlBackend(system, target) } : {}),
    });
  }
  return [...deps.values()].sort((a, b) => a.target.id.localeCompare(b.target.id));
}

/**
 * A block's password as compose reads it: <ID>_PASSWORD from the environment or the project's
 * .env, else the password set on the diagram. Real deployments override it there, without
 * editing generated files or committing the value. $ is doubled: compose reads it literally.
 */
export function passwordRef(node: NormalizedNode): string {
  const value = str(node, "password");
  // A } would end the default early: such a password is used as written.
  if (value.includes("}")) return value.replace(/\$/g, "$$$$");
  return `\${${passwordVar(node)}:-${value.replace(/\$/g, "$$$$")}}`;
}

export const passwordVar = (node: NormalizedNode) => `${envPrefix(node.id)}_PASSWORD`;

function str(node: NormalizedNode, key: string): string {
  const value = node.config[key];
  if (typeof value !== "string") throw new Error(`${node.id}.${key} must be a string`);
  return value;
}

export function clientEnv(dep: Dependency): Record<string, string> {
  const { target, env } = dep;
  switch (dep.protocol) {
    case "sql": {
      if (target.type === "mysql") {
        return { [`${env}_URL`]: `mysql+aiomysql://${str(target, "user")}:${passwordRef(target)}@${target.id}:3306/${str(target, "database")}?charset=utf8mb4` };
      }
      // Through PgBouncer: its address, and the database's name and credentials (it passes them on).
      const db = dep.backend ?? target;
      if (SQL_RELAYS.has(target.type) && !dep.backend) throw new Error(`${target.id} has no PostgreSQL primary behind it: connect it to a PostgreSQL block`);
      const port = target.type === "pgbouncer" ? PGBOUNCER_PORT : 5432;
      return {
        [`${env}_URL`]: `postgresql+asyncpg://${str(db, "user")}:${passwordRef(db)}@${target.id}:${port}/${str(db, "database")}`,
      };
    }
    case "redis":
      return { [`${env}_URL`]: `redis://${target.id}:6379/0` };
    case "mongo":
      return { [`${env}_URL`]: `mongodb://${str(target, "user")}:${passwordRef(target)}@${target.id}:27017/?authSource=admin` };
    case "nats":
      return { [`${env}_URL`]: `nats://${target.id}:4222` };
    case "search":
      return { [`${env}_URL`]: `http://${target.id}:9200` };
    case "vector":
      return { [`${env}_URL`]: `http://${target.id}:6333` };
    case "cql":
      return { [`${env}_HOSTS`]: target.id };
    case "ws":
      // Only the gateway opens WebSockets to a service: nothing for a Python client to configure.
      return {};
    case "amqp":
      return { [`${env}_URL`]: `amqp://${str(target, "user")}:${passwordRef(target)}@${target.id}:5672/` };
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
    case "mongo":
    case "nats":
    case "search":
    case "vector":
      return [`${p}_url: str`];
    case "cql":
      return [`${p}_hosts: str`];
    case "kafka":
      return [`${p}_bootstrap_servers: str`];
    case "s3":
      return [`${p}_endpoint: str`, `${p}_access_key: str`, `${p}_secret_key: str`, `${p}_region: str = "us-east-1"`];
    case "http":
      return isExternal(dep.target) ? [`${p}_base_url: str`, `${p}_api_key: str = ""`] : [`${p}_base_url: str`];
    case "ws":
      return [];
  }
}
