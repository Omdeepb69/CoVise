import { circuitPy } from "./circuit.js";
import { idempotencyPy, usesIdempotency } from "./idempotency.js";
import { outboxChannels, outboxPy } from "./outbox.js";
import type { NormalizedNode, NormalizedSystem } from "@covise/core";
import { clientEnv, dependencies, SERVICE_PORT } from "../connections.js";
import type { BlockOutput, ComposeService } from "../types.js";
import { consumeChannels, publishChannels } from "./channels.js";
import { serviceFiles } from "./service.js";
import {
  alembicFiles,
  amqpPy,
  dbPy,
  DOCKERIGNORE,
  dockerfile,
  file,
  kafkaPy,
  loggingPy,
  messagingPy,
  requirements,
  resourcesPy,
  retryPy,
  settingsPy,
  storagePy,
  cqlPy,
  userRequirements,
  type PythonContext,
  type PythonKind,
} from "./shared.js";
import { natsPy } from "./nats.js";
import { HEARTBEAT_FILE, workerFiles } from "./worker.js";
import { sagaFiles } from "./saga.js";
import { projectionFiles } from "./projection.js";
import { telemetryPy } from "./telemetry.js";
import { authEnv, authPy, usesAuth } from "./auth.js";
import { OTEL_COLLECTOR, OTLP_HTTP_PORT } from "../telemetry.js";

export function pythonContext(system: NormalizedSystem, node: NormalizedNode, kind: PythonKind): PythonContext {
  const deps = dependencies(system, node);
  // Migrations run against a writable database: never a read replica.
  const sql = deps.find((d) => d.protocol === "sql" && d.target.type !== "postgres-replica" && d.edges.some((e) => e.protocol === "sql" && e.config.migrations));
  return {
    system,
    node,
    kind,
    dir: `services/${node.id}`,
    deps,
    publishes: publishChannels(system, node),
    consumes: consumeChannels(system, node),
    sql,
  };
}

/** A FastAPI service whose scaffold has the items routes (it has a database with migrations). */
export function hasItems(system: NormalizedSystem, id: string): boolean {
  const node = system.nodes.find((n) => n.id === id);
  return node?.type === "fastapi-service" && !!pythonContext(system, node, "service").sql;
}

export function pythonBlock(system: NormalizedSystem, node: NormalizedNode, kind: PythonKind): BlockOutput {
  const ctx = pythonContext(system, node, kind);
  const has = (p: string) => ctx.deps.some((d) => d.protocol === p);
  const files = [
    file(ctx, "Dockerfile", dockerfile(ctx)),
    file(ctx, ".dockerignore", DOCKERIGNORE),
    file(ctx, "requirements.txt", userRequirements(), "scaffold"),
    file(ctx, "gen/__init__.py", ""),
    file(ctx, "gen/requirements.txt", requirements(ctx)),
    file(ctx, "gen/settings.py", settingsPy(ctx)),
    file(ctx, "gen/logging.py", loggingPy(ctx)),
    file(ctx, "gen/retry.py", retryPy()),
    file(ctx, "gen/resources.py", resourcesPy(ctx)),
    file(ctx, "gen/telemetry.py", telemetryPy(ctx)),
    ...(has("amqp") ? [file(ctx, "gen/amqp.py", amqpPy())] : []),
    ...(has("nats") ? [file(ctx, "gen/nats.py", natsPy())] : []),
    ...(has("kafka") ? [file(ctx, "gen/kafka.py", kafkaPy())] : []),
    ...(ctx.publishes.length ? [file(ctx, "gen/messaging.py", messagingPy(ctx))] : []),
    ...(has("s3") ? [file(ctx, "gen/storage.py", storagePy())] : []),
    ...(has("cql") ? [file(ctx, "gen/cql.py", cqlPy())] : []),
    ...(ctx.sql ? [file(ctx, "gen/db.py", dbPy(ctx)), ...alembicFiles(ctx)] : []),
    ...(ctx.sql && outboxChannels(ctx).length ? [file(ctx, "gen/outbox.py", outboxPy(ctx))] : []),
    ...(usesIdempotency(ctx) ? [file(ctx, "gen/idempotency.py", idempotencyPy(ctx))] : []),
    ...(has("http") ? [file(ctx, "gen/circuit.py", circuitPy(ctx))] : []),
    ...(usesAuth(ctx) ? [file(ctx, "gen/auth.py", authPy(ctx))] : []),
    ...(kind === "service" ? serviceFiles(ctx) : kind === "saga"
          ? sagaFiles(ctx, (id) => hasItems(system, id))
          : kind === "projection"
            ? projectionFiles(ctx, (id) => hasItems(system, id))
            : workerFiles(ctx)),
  ];

  const environment: Record<string, string> = {
    SERVICE_NAME: node.id,
    LOG_LEVEL: String(node.config.logLevel ?? "INFO"),
    OTEL_SERVICE_NAME: node.id,
    OTEL_RESOURCE_ATTRIBUTES: `covise.node=${node.id},service.namespace=${system.name}`,
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://${OTEL_COLLECTOR}:${OTLP_HTTP_PORT}`,
    OTEL_TRACES_SAMPLER: "parentbased_always_on",
  };
  for (const dep of ctx.deps) Object.assign(environment, clientEnv(dep));
  Object.assign(environment, authEnv(node));

  const dependsOn: NonNullable<ComposeService["depends_on"]> = {};
  for (const dep of ctx.deps) {
    if (dep.protocol === "http") continue;
    dependsOn[dep.target.id] = { condition: "service_healthy" };
    if (dep.protocol === "kafka") dependsOn[`${dep.target.id}-init`] = { condition: "service_completed_successfully" };
  }

  const services: Record<string, ComposeService> = {};
  // The code runs with as little as it needs: a read-only filesystem (writes go to /tmp, in
  // memory), no Linux capabilities, and no way to gain privileges. Code that gets exploited can
  // then neither change the service's files nor escalate inside the container.
  const hardened: Partial<ComposeService> = {
    read_only: true,
    tmpfs: ["/tmp"],
    cap_drop: ["ALL"],
    security_opt: ["no-new-privileges:true"],
  };
  const memory = `${Number(node.config.memoryMb ?? 256)}m`;
  const labels = { "dev.covise.node": node.id, "dev.covise.type": node.type };

  if (ctx.sql) {
    services[`${node.id}-migrate`] = {
      build: { context: `./${ctx.dir}` },
      command: ["alembic", "upgrade", "head"],
      environment,
      depends_on: { [ctx.sql.target.id]: { condition: "service_healthy" } },
      restart: "no",
      labels: { ...labels, "dev.covise.role": "migrate" },
      ...hardened,
    };
    dependsOn[`${node.id}-migrate`] = { condition: "service_completed_successfully" };
  }

  services[node.id] = {
    build: { context: `./${ctx.dir}` },
    environment,
    depends_on: Object.keys(dependsOn).length ? dependsOn : undefined,
    healthcheck:
      kind !== "worker"
        ? {
            test: [
              "CMD",
              "python",
              "-c",
              `import sys, urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:${SERVICE_PORT}/readyz', timeout=3).status == 200 else 1)`,
            ],
            interval: "5s",
            timeout: "5s",
            retries: 12,
            start_period: "10s",
          }
        : {
            test: [
              "CMD",
              "python",
              "-c",
              `import os, sys, time; sys.exit(0 if time.time() - os.path.getmtime('${HEARTBEAT_FILE}') < 30 else 1)`,
            ],
            interval: "10s",
            timeout: "5s",
            retries: 6,
            start_period: "15s",
          },
    restart: "unless-stopped",
    stop_grace_period: "25s",
    labels,
    deploy: { replicas: Number(node.config.replicas ?? 1), resources: { limits: { memory } } },
    ...hardened,
  };

  return { services, files };
}
