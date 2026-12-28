import type { NormalizedNode, NormalizedSystem } from "@covise/core";
import { stringify } from "yaml";
import { GENERATED_HEADER } from "./naming.js";
import type { BlockOutput } from "./types.js";
import { NATS_EXPORTER_PORT } from "./infra.js";
import { passwordRef, passwordVar } from "./connections.js";

export const OTEL_COLLECTOR = "otel-collector";
export const OTEL_COLLECTOR_IMAGE = "otel/opentelemetry-collector-contrib:0.166.0";
export const OTLP_HTTP_PORT = 4318;
export const OTLP_GRPC_PORT = 4317;
/** Where the collector forwards telemetry unless the Covise extension says otherwise. */
export const DEFAULT_LIVE_ENDPOINT = "http://host.docker.internal:4319";

const c = <T>(node: NormalizedNode, key: string) => node.config[key] as T;

interface InfraReceiver {
  name: string;
  config: Record<string, unknown>;
}

function infraReceiver(node: NormalizedNode, system: NormalizedSystem): InfraReceiver | undefined {
  switch (node.type) {
    case "rabbitmq":
      // The Prometheus plugin ships enabled in the official image, with or without the management UI.
      return {
        name: `prometheus/${node.id}`,
        config: {
          config: {
            scrape_configs: [
              {
                job_name: node.id,
                scrape_interval: "2s",
                metrics_path: "/metrics/detailed",
                params: { family: ["queue_coarse_metrics", "queue_consumer_count"] },
                static_configs: [{ targets: [`${node.id}:15692`] }],
              },
            ],
          },
        },
      };
    case "nats":
      // JetStream backlog per durable consumer, from the exporter beside the server.
      return {
        name: `prometheus/${node.id}`,
        config: {
          config: {
            scrape_configs: [
              {
                job_name: node.id,
                scrape_interval: "2s",
                static_configs: [{ targets: [`${node.id}-exporter:${NATS_EXPORTER_PORT}`] }],
                metric_relabel_configs: [
                  { source_labels: ["__name__"], regex: "jetstream_consumer_num_(pending|ack_pending|waiting)|jetstream_stream_total_messages", action: "keep" },
                ],
              },
            ],
          },
        },
      };
    case "kafka":
      return {
        name: `kafkametrics/${node.id}`,
        config: { brokers: [`${node.id}:9092`], scrapers: ["consumers", "topics"], collection_interval: "2s", initial_delay: "5s" },
      };
    case "postgres":
      return {
        name: `postgresql/${node.id}`,
        config: {
          endpoint: `${node.id}:5432`,
          username: c<string>(node, "user"),
          password: collectorPassword(node),
          databases: [c<string>(node, "database")],
          collection_interval: "5s",
          initial_delay: "5s",
          tls: { insecure: true },
        },
      };
    case "postgres-replica": {
      // Read with its primary's credentials (a replica is a copy, users included).
      const source = system.edges.find((e) => e.from === node.id && e.protocol === "sql");
      const primary = source ? system.nodes.find((n) => n.id === source.to) : undefined;
      if (primary?.type !== "postgres") return undefined;
      return {
        name: `postgresql/${node.id}`,
        config: {
          endpoint: `${node.id}:5432`,
          username: c<string>(primary, "user"),
          password: collectorPassword(primary),
          databases: [c<string>(primary, "database")],
          collection_interval: "5s",
          initial_delay: "5s",
          tls: { insecure: true },
        },
      };
    }
    case "mysql":
      return {
        name: `mysql/${node.id}`,
        config: {
          endpoint: `${node.id}:3306`,
          username: c<string>(node, "user"),
          password: collectorPassword(node),
          collection_interval: "5s",
          initial_delay: "5s",
          tls: { insecure: true },
        },
      };
    case "mongodb":
      return {
        name: `mongodb/${node.id}`,
        config: {
          hosts: [{ endpoint: `${node.id}:27017` }],
          username: c<string>(node, "user"),
          password: collectorPassword(node),
          collection_interval: "5s",
          initial_delay: "5s",
          tls: { insecure: true },
        },
      };
    case "redis":
      return { name: `redis/${node.id}`, config: { endpoint: `${node.id}:6379`, collection_interval: "2s" } };
    case "elasticsearch":
      return {
        name: `elasticsearch/${node.id}`,
        config: { endpoint: `http://${node.id}:9200`, nodes: ["_local"], indices: [], collection_interval: "5s", initial_delay: "5s" },
      };
    case "qdrant":
      // Qdrant serves Prometheus metrics on its REST port.
      return {
        name: `prometheus/${node.id}`,
        config: {
          config: {
            scrape_configs: [
              {
                job_name: node.id,
                scrape_interval: "5s",
                static_configs: [{ targets: [`${node.id}:6333`] }],
                metric_relabel_configs: [{ source_labels: ["__name__"], regex: "collection_points|memory_resident_bytes", action: "keep" }],
              },
            ],
          },
        },
      };
    default:
      return undefined;
  }
}

/**
 * The OpenTelemetry collector: every service sends spans here, and it scrapes
 * brokers, databases and caches for queue depth, consumer lag and connections.
 * It forwards everything to the Covise live view. The endpoint and token come
 * from the environment at `docker compose up`, so no secret is written to disk.
 */
/**
 * A database password in the collector's config: read from the collector's environment, which
 * compose fills like the database's own (<ID>_PASSWORD, else the password on the diagram).
 */
function collectorPassword(node: NormalizedNode): string {
  const ref = passwordRef(node);
  return ref.startsWith("${") ? `\${env:${passwordVar(node)}}` : c<string>(node, "password");
}

/** The compose environment collectorPassword reads. */
function collectorPasswordEnv(system: NormalizedSystem): Record<string, string> {
  const out: Record<string, string> = {};
  for (const node of system.nodes) {
    const owner =
      node.type === "postgres-replica"
        ? system.nodes.find((n) => n.id === system.edges.find((e) => e.from === node.id && e.protocol === "sql")?.to)
        : node;
    if (!owner || !["postgres", "mysql", "mongodb"].includes(owner.type)) continue;
    const ref = passwordRef(owner);
    if (ref.startsWith("${")) out[passwordVar(owner)] = ref;
  }
  return out;
}

export function collectorBlock(system: NormalizedSystem): BlockOutput {
  const infra = system.nodes.flatMap((n) => {
    const r = infraReceiver(n, system);
    return r ? [{ node: n, receiver: r }] : [];
  });

  const receivers: Record<string, unknown> = {
    otlp: { protocols: { grpc: { endpoint: `0.0.0.0:${OTLP_GRPC_PORT}` }, http: { endpoint: `0.0.0.0:${OTLP_HTTP_PORT}` } } },
  };
  const processors: Record<string, unknown> = {
    memory_limiter: { check_interval: "1s", limit_mib: 160, spike_limit_mib: 40 },
    batch: { timeout: "500ms", send_batch_size: 512 },
  };
  const pipelines: Record<string, unknown> = {
    traces: { receivers: ["otlp"], processors: ["memory_limiter", "batch"], exporters: ["otlphttp/covise"] },
    // WebSocket services report their open connections as a metric.
    ...(system.nodes.some((n) => n.type === "websocket-service")
      ? { "metrics/services": { receivers: ["otlp"], processors: ["memory_limiter", "batch"], exporters: ["otlphttp/covise"] } }
      : {}),
  };
  for (const { node, receiver } of infra) {
    receivers[receiver.name] = receiver.config;
    processors[`resource/${node.id}`] = { attributes: [{ key: "covise.node", value: node.id, action: "upsert" }] };
    pipelines[`metrics/${node.id}`] = {
      receivers: [receiver.name],
      processors: ["memory_limiter", `resource/${node.id}`, "batch"],
      exporters: ["otlphttp/covise"],
    };
  }

  const config = {
    receivers,
    processors,
    exporters: {
      "otlphttp/covise": {
        endpoint: "${env:COVISE_OTLP_ENDPOINT}",
        encoding: "json",
        compression: "none",
        timeout: "2s",
        headers: { authorization: "Bearer ${env:COVISE_OTLP_TOKEN}" },
        // Live data is only useful now: drop it rather than queue it while nobody is watching.
        retry_on_failure: { enabled: false },
        sending_queue: { enabled: true, queue_size: 20 },
      },
    },
    service: {
      telemetry: { logs: { level: "warn" }, metrics: { level: "none" } },
      pipelines,
    },
  };

  const dependsOn = Object.fromEntries(
    infra.map(({ node }) => [node.id, { condition: "service_healthy" as const }]),
  );

  return {
    files: [
      {
        path: `infra/${OTEL_COLLECTOR}/config.yaml`,
        owner: "generated",
        content: `# ${GENERATED_HEADER}\n# Spans from every service and metrics from brokers, databases and caches, forwarded to the Covise live view.\n${stringify(config, { lineWidth: 0 })}`,
      },
    ],
    services: {
      [OTEL_COLLECTOR]: {
        image: OTEL_COLLECTOR_IMAGE,
        command: ["--config=/etc/otelcol-contrib/config.yaml"],
        volumes: [`./infra/${OTEL_COLLECTOR}/config.yaml:/etc/otelcol-contrib/config.yaml:ro`],
        environment: {
          COVISE_OTLP_ENDPOINT: `\${COVISE_OTLP_ENDPOINT:-${DEFAULT_LIVE_ENDPOINT}}`,
          COVISE_OTLP_TOKEN: "${COVISE_OTLP_TOKEN:-}",
          ...collectorPasswordEnv(system),
        },
        extra_hosts: ["host.docker.internal:host-gateway"],
        depends_on: Object.keys(dependsOn).length ? dependsOn : undefined,
        restart: "unless-stopped",
        labels: { "dev.covise.role": "telemetry" },
        deploy: { resources: { limits: { memory: "200m" } } },
      },
    },
  };
}
