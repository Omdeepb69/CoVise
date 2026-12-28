import { OTEL_COLLECTOR, OTLP_GRPC_PORT } from "./telemetry.js";
import type { NormalizedNode, NormalizedSystem } from "@covise/core";
import { PGBOUNCER_PORT, S3_PORT, SERVICE_PORT, passwordRef, sqlBackend } from "./connections.js";
import { GENERATED_HEADER } from "./naming.js";
import type { BlockOutput, ComposeService } from "./types.js";

const labels = (node: NormalizedNode) => ({ "dev.covise.node": node.id, "dev.covise.type": node.type });
const limit = (node: NormalizedNode) => ({ resources: { limits: { memory: `${Number(node.config.memoryMb)}m` } } });
const c = <T>(node: NormalizedNode, key: string) => node.config[key] as T;

/** Replicas that stream from this primary. */
const replicasOf = (system: NormalizedSystem, id: string) =>
  system.nodes.filter((n) => n.type === "postgres-replica" && system.edges.some((e) => e.from === n.id && e.to === id && e.protocol === "sql"));

/** Who may connect: everyone with the password, and replicas may stream the write-ahead log. */
const PG_HBA = `# ${GENERATED_HEADER}
local   all          all                 trust
host    all          all   127.0.0.1/32  trust
host    all          all   ::1/128       trust
host    all          all   all           scram-sha-256
host    replication  all   all           scram-sha-256
`;

export function postgresBlock(system: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const user = c<string>(node, "user");
  const db = c<string>(node, "database");
  const replicated = replicasOf(system, node.id).length > 0;
  const replication = replicated
    ? [
        "-c",
        "hba_file=/etc/postgresql/pg_hba.conf",
        // Keep enough write-ahead log for a replica that falls behind for a while to catch up.
        "-c",
        "wal_keep_size=512MB",
      ]
    : [];
  return {
    volumes: [`${node.id}-data`],
    files: replicated ? [{ path: `infra/${node.id}/pg_hba.conf`, content: PG_HBA, owner: "generated" }] : [],
    services: {
      [node.id]: {
        image: `postgres:${c<string>(node, "version")}-alpine`,
        environment: { POSTGRES_USER: user, POSTGRES_PASSWORD: passwordRef(node), POSTGRES_DB: db },
        command: [
          "postgres",
          "-c",
          `max_connections=${c<number>(node, "maxConnections")}`,
          "-c",
          `shared_buffers=${c<number>(node, "sharedBuffersMb")}MB`,
          "-c",
          "log_min_duration_statement=250",
          ...replication,
        ],
        volumes: [`${node.id}-data:/var/lib/postgresql/data`, ...(replicated ? [`./infra/${node.id}/pg_hba.conf:/etc/postgresql/pg_hba.conf:ro`] : [])],
        healthcheck: { test: ["CMD-SHELL", `pg_isready -U ${user} -d ${db}`], interval: "5s", timeout: "5s", retries: 20, start_period: "10s" },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

export function redisBlock(_: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const persistence = c<string>(node, "persistence");
  const command = [
    "redis-server",
    "--maxmemory",
    `${c<number>(node, "maxMemoryMb")}mb`,
    "--maxmemory-policy",
    c<string>(node, "evictionPolicy"),
    "--appendonly",
    persistence === "aof" ? "yes" : "no",
    "--save",
    persistence === "rdb" ? "300 10" : "",
  ];
  const durable = persistence !== "none";
  return {
    volumes: durable ? [`${node.id}-data`] : [],
    files: [],
    services: {
      [node.id]: {
        image: "redis:7.4-alpine",
        command,
        volumes: durable ? [`${node.id}-data:/data`] : undefined,
        healthcheck: { test: ["CMD", "redis-cli", "ping"], interval: "5s", timeout: "3s", retries: 20 },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

export function rabbitmqBlock(_: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const ui = c<boolean>(node, "managementUi");
  return {
    volumes: [`${node.id}-data`],
    files: [],
    services: {
      [node.id]: {
        image: ui ? "rabbitmq:4.1-management-alpine" : "rabbitmq:4.1-alpine",
        hostname: node.id,
        environment: {
          RABBITMQ_DEFAULT_USER: c<string>(node, "user"),
          RABBITMQ_DEFAULT_PASS: passwordRef(node),
        },
        // Your machine only: the admin UI can purge queues and read every message. Not your network.
        ports: ui ? [`127.0.0.1:${c<number>(node, "managementHostPort")}:15672`] : undefined,
        volumes: [`${node.id}-data:/var/lib/rabbitmq`],
        healthcheck: { test: ["CMD", "rabbitmq-diagnostics", "-q", "ping"], interval: "10s", timeout: "10s", retries: 18, start_period: "20s" },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

export function kafkaBlock(system: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const memory = c<number>(node, "memoryMb");
  const heap = Math.max(256, Math.floor(memory / 2));
  const topics = new Map<string, number>();
  for (const edge of system.edges) {
    if (edge.to !== node.id || edge.protocol !== "kafka") continue;
    topics.set(edge.config.topic, Math.max(topics.get(edge.config.topic) ?? 1, edge.config.partitions));
    if (edge.config.mode === "consume") topics.set(`${edge.config.topic}.dlt`, Math.max(topics.get(`${edge.config.topic}.dlt`) ?? 1, 1));
  }
  const create = [...topics]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([topic, partitions]) =>
        `/opt/kafka/bin/kafka-topics.sh --bootstrap-server ${node.id}:9092 --create --if-not-exists --topic ${topic} --partitions ${partitions} --replication-factor 1`,
    );
  return {
    volumes: [`${node.id}-data`],
    files: [],
    services: {
      [node.id]: {
        image: "apache/kafka:3.9.1",
        hostname: node.id,
        environment: {
          KAFKA_NODE_ID: "1",
          KAFKA_PROCESS_ROLES: "broker,controller",
          KAFKA_LISTENERS: "PLAINTEXT://:9092,CONTROLLER://:9093",
          KAFKA_ADVERTISED_LISTENERS: `PLAINTEXT://${node.id}:9092`,
          KAFKA_CONTROLLER_LISTENER_NAMES: "CONTROLLER",
          KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: "CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT",
          KAFKA_CONTROLLER_QUORUM_VOTERS: "1@localhost:9093",
          KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: "1",
          KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: "1",
          KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: "1",
          KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS: "0",
          KAFKA_AUTO_CREATE_TOPICS_ENABLE: "false",
          KAFKA_LOG_RETENTION_HOURS: String(c<number>(node, "retentionHours")),
          KAFKA_LOG_DIRS: "/var/lib/kafka/data",
          KAFKA_HEAP_OPTS: `-Xmx${heap}m -Xms${Math.floor(heap / 2)}m`,
        },
        volumes: [`${node.id}-data:/var/lib/kafka/data`],
        healthcheck: {
          test: ["CMD-SHELL", "nc -z localhost 9092 || exit 1"],
          interval: "5s",
          timeout: "5s",
          retries: 30,
          start_period: "15s",
        },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
      [`${node.id}-init`]: {
        image: "apache/kafka:3.9.1",
        entrypoint: ["/bin/sh", "-c"],
        command: [create.length ? `set -e; ${create.join("; ")}` : "true"],
        environment: { KAFKA_HEAP_OPTS: "-Xmx128m" },
        depends_on: { [node.id]: { condition: "service_healthy" } },
        restart: "no",
        labels: { ...labels(node), "dev.covise.role": "init" },
      },
    },
  };
}

export function objectStorageBlock(_: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const config = {
    identities: [
      {
        name: "app",
        credentials: [{ accessKey: c<string>(node, "accessKey"), secretKey: c<string>(node, "secretKey") }],
        actions: ["Admin", "Read", "Write", "List", "Tagging"],
      },
    ],
  };
  return {
    volumes: [`${node.id}-data`],
    files: [{ path: `infra/${node.id}/s3.json`, content: `${JSON.stringify(config, null, 2)}\n`, owner: "generated" }],
    services: {
      [node.id]: {
        image: "chrislusf/seaweedfs:3.97",
        command: ["server", "-dir=/data", "-s3", `-s3.port=${S3_PORT}`, "-s3.config=/etc/seaweedfs/s3.json", "-volume.max=0", "-master.volumeSizeLimitMB=256"],
        volumes: [`${node.id}-data:/data`, `./infra/${node.id}/s3.json:/etc/seaweedfs/s3.json:ro`],
        healthcheck: {
          test: ["CMD-SHELL", `wget -q -O /dev/null http://127.0.0.1:${S3_PORT}/healthz || exit 1`],
          interval: "5s",
          timeout: "5s",
          retries: 30,
          start_period: "10s",
        },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

export function nginxBlock(system: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const routes = system.edges
    .filter((e) => e.from === node.id && e.protocol === "http")
    .map((e) => (e.protocol === "http" ? { target: e.to, ...e.config } : null))
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path));
  const sockets = system.edges
    .flatMap((e) => (e.from === node.id && e.protocol === "ws" ? [{ target: e.to, ...e.config }] : []))
    .sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path));
  const upstreams = [...new Set([...routes, ...sockets].map((r) => r.target))].sort();
  const lb = c<string>(node, "loadBalancing");
  const rate = c<boolean>(node, "rateLimitEnabled");
  const cache = c<boolean>(node, "cacheEnabled");
  const headers = c<boolean>(node, "securityHeaders");
  const keepalive = c<number>(node, "keepaliveConnections");

  const addHeaders = [
    "add_header X-Request-ID $request_id always;",
    "add_header X-Upstream $upstream_addr always;",
    ...(headers
      ? [
          'add_header X-Content-Type-Options "nosniff" always;',
          'add_header X-Frame-Options "DENY" always;',
          'add_header Referrer-Policy "strict-origin-when-cross-origin" always;',
        ]
      : []),
    ...(cache ? ["add_header X-Cache-Status $upstream_cache_status always;"] : []),
  ];

  const locations = routes.map((r) => {
    const prefix = r.path.replace(/\/+$/, "");
    const location = r.path === "/" ? "/" : `${prefix}/`;
    // A web app under a prefix serves its home page at the bare prefix (Next.js basePath has no
    // trailing slash). Without an exact match nginx would redirect /shop to /shop/ and Next.js
    // straight back again.
    const exact = r.path !== "/" && system.nodes.find((n) => n.id === r.target)?.manifest.category === "frontend";
    const pass = r.stripPrefix && r.path !== "/" ? `http://up_${r.target}/` : `http://up_${r.target}`;
    const seconds = Math.max(1, Math.ceil(r.timeoutMs / 1000));
    const body = (loc: string) => `        location ${loc} {
${rate ? `            limit_req zone=per_ip burst=${c<number>(node, "rateLimitBurst")} nodelay;\n` : ""}            proxy_pass ${pass};
            proxy_http_version 1.1;
            proxy_set_header Connection "";
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $scheme;
            # Host with its port, as the browser sent it. Next.js compares it with Origin to accept Server Actions.
            proxy_set_header X-Forwarded-Host $http_host;
            proxy_set_header X-Request-ID $request_id;
            proxy_hide_header X-Request-ID;
            proxy_connect_timeout 2s;
            proxy_send_timeout ${seconds}s;
            proxy_read_timeout ${seconds}s;
            # Retry another replica only when this one could not be reached: the request never
            # ran, so retrying is safe. Not on 502/503/timeouts: those usually mean a dependency
            # behind the service is failing, and retrying would multiply the load on it.
            # nginx never retries POST/PATCH unless told to: repeating them can duplicate side effects.
            proxy_next_upstream error;
            proxy_next_upstream_tries ${r.retries + 1};
${
  cache
    ? `            proxy_cache edge_cache;
            proxy_cache_methods GET HEAD;
            proxy_cache_valid 200 ${c<number>(node, "cacheTtlSeconds")}s;
            proxy_cache_lock on;
            proxy_cache_use_stale error timeout updating http_500 http_502 http_503;
            # A response to a logged-in request may be that user's own data: never cache or serve it to others.
            proxy_no_cache $http_authorization;
            proxy_cache_bypass $http_authorization;
`
    : ""
}${addHeaders.map((h) => `            ${h}`).join("\n")}
        }`;
    return exact ? `${body(`= ${prefix}`)}\n\n${body(location)}` : body(location);
  });

  // WebSocket routes: the upgrade is passed on, and the connection stays open until the idle timeout.
  // No tracing here: the span would last as long as the socket. The service traces each connect
  // and message itself, and learns which gateway it sits behind from X-Covise-Caller.
  const socketLocations = sockets.map((r) => {
    const prefix = r.path.replace(/\/+$/, "");
    return `        location ${r.path === "/" ? "/" : `${prefix}/`} {
            otel_trace off;
${rate ? `            limit_req zone=per_ip burst=${c<number>(node, "rateLimitBurst")} nodelay;\n` : ""}            proxy_pass http://up_${r.target};
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection $connection_upgrade;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $scheme;
            proxy_set_header X-Request-ID $request_id;
            proxy_set_header X-Covise-Caller ${node.id};
            proxy_connect_timeout 2s;
            proxy_send_timeout ${r.idleTimeoutSeconds}s;
            proxy_read_timeout ${r.idleTimeoutSeconds}s;
            proxy_next_upstream error;
${addHeaders.filter((h) => !h.includes("X-Cache-Status")).map((h) => `            ${h}`).join("\n")}
        }`;
  });

  const conf = `# ${GENERATED_HEADER}
load_module modules/ngx_otel_module.so;
worker_processes auto;
pid /tmp/nginx.pid;${
  sockets.length
    ? `
# A graceful stop waits for open connections, and a WebSocket never finishes on its own.
# After 5s nginx closes them: clients see the socket drop (1006) and reconnect.
worker_shutdown_timeout 5s;`
    : ""
}

events {
    worker_connections ${c<number>(node, "workerConnections")};
}

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    server_tokens off;
    sendfile on;
    tcp_nopush on;
    keepalive_timeout 65s;
    client_max_body_size ${c<number>(node, "clientMaxBodyMb")}m;

    log_format covise_json escape=json '{"time":"$time_iso8601","request_id":"$request_id",'
        '"method":"$request_method","path":"$uri","status":$status,"bytes":$body_bytes_sent,'
        '"duration_ms":$request_time,"upstream":"$upstream_addr","upstream_status":"$upstream_status",'
        '"upstream_ms":"$upstream_response_time","cache":"$upstream_cache_status","client":"$remote_addr"}';
    access_log /dev/stdout covise_json;
    error_log /dev/stderr warn;

    # Docker's embedded DNS. Re-resolving lets nginx see replicas that start or restart later.
    resolver 127.0.0.11 valid=5s ipv6=off;

    # Tracing: each request becomes the root span of its trace, and the W3C
    # traceparent header carries it into the services behind the gateway.
    otel_exporter {
        endpoint ${OTEL_COLLECTOR}:${OTLP_GRPC_PORT};
        interval 1s;
    }
    otel_service_name ${node.id};
    otel_resource_attr covise.node ${node.id};
    otel_trace on;
    otel_trace_context propagate;
    otel_span_attr covise.route $uri;
${
  c<boolean>(node, "gzip")
    ? `
    gzip on;
    gzip_comp_level 5;
    gzip_min_length 512;
    gzip_proxied any;
    gzip_types application/json application/javascript text/css text/plain text/xml application/xml image/svg+xml;
`
    : ""
}${
  rate
    ? `
    limit_req_zone $binary_remote_addr zone=per_ip:10m rate=${c<number>(node, "rateLimitRps")}r/s;
    limit_req_status 429;
`
    : ""
}${
  sockets.length
    ? `
    # Upgrade requests keep "Connection: upgrade"; plain requests on a WebSocket route reuse keepalive connections.
    map $http_upgrade $connection_upgrade {
        default upgrade;
        "" "";
    }
`
    : ""
}${
  cache
    ? `
    proxy_cache_path /var/cache/nginx/edge levels=1:2 keys_zone=edge_cache:10m max_size=256m inactive=10m use_temp_path=off;
`
    : ""
}
${upstreams
  .map(
    (u) => `    upstream up_${u} {
${lb === "round_robin" ? "" : `        ${lb};\n`}        zone up_${u} 64k;
        server ${u}:${SERVICE_PORT} resolve max_fails=3 fail_timeout=10s;
        keepalive ${keepalive};
    }
`,
  )
  .join("\n")}
    server {
        listen 80;
        # Redirects (such as /api to /api/) keep the host and port the browser used.
        absolute_redirect off;

        location = /nginx-health {
            access_log off;
            otel_trace off;
            default_type text/plain;
            return 200 "ok\\n";
        }

${[...locations, ...socketLocations].join("\n\n")}
    }
}
`;

  // nginx resolves the exporter host when it loads its config, so the collector must exist first.
  const dependsOn: NonNullable<ComposeService["depends_on"]> = { [OTEL_COLLECTOR]: { condition: "service_started" } };
  for (const u of upstreams) dependsOn[u] = { condition: "service_healthy" };

  return {
    files: [{ path: `infra/${node.id}/nginx.conf`, content: conf, owner: "generated" }],
    services: {
      [node.id]: {
        image: "nginx:1.29-alpine-otel",
        ports: [`${c<number>(node, "hostPort")}:80`],
        volumes: [`./infra/${node.id}/nginx.conf:/etc/nginx/nginx.conf:ro`],
        depends_on: Object.keys(dependsOn).length ? dependsOn : undefined,
        healthcheck: { test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1/nginx-health || exit 1"], interval: "5s", timeout: "3s", retries: 10 },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

/** The PgBouncer image: pinned, it reads the generated pgbouncer.ini and userlist.txt. */
export const PGBOUNCER_IMAGE = "edoburu/pgbouncer:v1.24.1-p1";

export function pgbouncerBlock(system: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const next = system.edges.find((e) => e.from === node.id && e.protocol === "sql");
  const upstream = next ? system.nodes.find((n) => n.id === next.to) : undefined;
  const db = sqlBackend(system, node);
  // Lint reports a pooler without a database; there is nothing to run until it has one.
  if (!upstream || !db) return { services: {}, files: [] };
  const user = c<string>(db, "user");
  const port = upstream.type === "pgbouncer" ? PGBOUNCER_PORT : 5432;
  const ini = `; ${GENERATED_HEADER}
; PgBouncer for ${node.id}: clients connect here, and share ${c<number>(node, "poolSize")} connections to ${upstream.id}.
[databases]
* = host=${upstream.id} port=${port}

[pgbouncer]
listen_addr = 0.0.0.0
listen_port = ${PGBOUNCER_PORT}
auth_type = scram-sha-256
auth_file = /tmp/userlist.txt
pool_mode = ${c<string>(node, "poolMode")}
default_pool_size = ${c<number>(node, "poolSize")}
max_client_conn = ${c<number>(node, "maxClientConnections")}
; asyncpg prepares every statement: PgBouncer tracks them per client in transaction mode.
max_prepared_statements = 200
; Sent by some drivers at connect; harmless to ignore.
ignore_startup_parameters = extra_float_digits,options
admin_users = ${user}
stats_users = ${user}
log_connections = 0
log_disconnections = 0
`;
  // The password list is written at start from the environment, so the password is never on disk
  // in the project and follows the database's own (<ID>_PASSWORD). Quotes double, as PgBouncer wants.
  // $$ is a literal $ for compose.
  const start = `printf '"%s" "%s"\\n' "$$PGB_USER" "$$(printf %s "$$PGB_PASSWORD" | sed 's/"/""/g')" > /tmp/userlist.txt && exec /usr/bin/pgbouncer /etc/pgbouncer/pgbouncer.ini`;
  return {
    files: [{ path: `infra/${node.id}/pgbouncer.ini`, content: ini, owner: "generated" }],
    services: {
      [node.id]: {
        image: PGBOUNCER_IMAGE,
        entrypoint: ["sh", "-c", start],
        environment: { PGB_USER: user, PGB_PASSWORD: passwordRef(db) },
        volumes: [`./infra/${node.id}/pgbouncer.ini:/etc/pgbouncer/pgbouncer.ini:ro`],
        depends_on: { [upstream.id]: { condition: "service_healthy" } },
        healthcheck: { test: ["CMD-SHELL", `pg_isready -h 127.0.0.1 -p ${PGBOUNCER_PORT} || exit 1`], interval: "5s", timeout: "3s", retries: 20 },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

/**
 * A hot standby: on first start it copies the primary (pg_basebackup), then replays the primary's
 * write-ahead log as it streams in, and answers read-only queries.
 */
export function postgresReplicaBlock(system: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const source = system.edges.find((e) => e.from === node.id && e.protocol === "sql");
  const primary = source ? system.nodes.find((n) => n.id === source.to) : undefined;
  // Lint reports a replica without a PostgreSQL primary.
  if (!primary || primary.type !== "postgres") return { services: {}, files: [] };
  const user = c<string>(primary, "user");
  const db = c<string>(primary, "database");
  const delay = c<number>(node, "delaySeconds");
  // $$ is a literal $ for compose.
  const script = `set -e
if [ ! -s "$$PGDATA/PG_VERSION" ]; then
  until pg_basebackup -h ${primary.id} -U ${user} -D "$$PGDATA" -R -X stream -c fast; do
    echo "waiting for ${primary.id} to allow a base backup"; rm -rf "$$PGDATA"/*; sleep 2
  done
fi
chmod 700 "$$PGDATA"
exec postgres -c hot_standby=on -c hot_standby_feedback=on -c max_connections=${c<number>(primary, "maxConnections")} -c shared_buffers=${c<number>(primary, "sharedBuffersMb")}MB -c recovery_min_apply_delay=${delay}s -c log_min_duration_statement=250`;
  return {
    volumes: [`${node.id}-data`],
    files: [],
    services: {
      [node.id]: {
        image: `postgres:${c<string>(primary, "version")}-alpine`,
        user: "postgres",
        entrypoint: ["sh", "-c", script],
        environment: { PGDATA: "/var/lib/postgresql/data", PGPASSWORD: passwordRef(primary) },
        volumes: [`${node.id}-data:/var/lib/postgresql/data`],
        depends_on: { [primary.id]: { condition: "service_healthy" } },
        healthcheck: { test: ["CMD-SHELL", `pg_isready -U ${user} -d ${db}`], interval: "5s", timeout: "5s", retries: 30, start_period: "20s" },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

export const MYSQL_IMAGE = "mysql:8.4";

export function mysqlBlock(_: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const user = c<string>(node, "user");
  const password = passwordRef(node);
  // Each service keeps its tables in its own database (MySQL's schema), which its migrations create.
  const init = `-- ${GENERATED_HEADER}
-- Runs once, when the data volume is new. Lets the app user create each service's own database.
GRANT ALL PRIVILEGES ON *.* TO '${user}'@'%';
FLUSH PRIVILEGES;
`;
  return {
    volumes: [`${node.id}-data`],
    files: [{ path: `infra/${node.id}/init.sql`, content: init, owner: "generated" }],
    services: {
      [node.id]: {
        image: MYSQL_IMAGE,
        environment: {
          MYSQL_DATABASE: c<string>(node, "database"),
          MYSQL_USER: user,
          MYSQL_PASSWORD: password,
          // Local development only, like every password here.
          MYSQL_ROOT_PASSWORD: password,
        },
        command: [
          `--max-connections=${c<number>(node, "maxConnections")}`,
          `--innodb-buffer-pool-size=${c<number>(node, "bufferPoolMb")}M`,
          "--slow-query-log=1",
          "--long-query-time=0.25",
        ],
        volumes: [`${node.id}-data:/var/lib/mysql`, `./infra/${node.id}/init.sql:/docker-entrypoint-initdb.d/covise.sql:ro`],
        healthcheck: {
          test: ["CMD-SHELL", `mysqladmin ping -h 127.0.0.1 -u ${user} -p"$$MYSQL_PASSWORD" --silent`],
          interval: "5s",
          timeout: "5s",
          retries: 30,
          start_period: "30s",
        },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

export const MONGODB_IMAGE = "mongo:8.0";

export function mongodbBlock(_: NormalizedSystem, node: NormalizedNode): BlockOutput {
  return {
    volumes: [`${node.id}-data`],
    files: [],
    services: {
      [node.id]: {
        image: MONGODB_IMAGE,
        environment: { MONGO_INITDB_ROOT_USERNAME: c<string>(node, "user"), MONGO_INITDB_ROOT_PASSWORD: passwordRef(node) },
        command: ["mongod", "--wiredTigerCacheSizeGB", String(c<number>(node, "cacheSizeGb")), "--quiet"],
        volumes: [`${node.id}-data:/data/db`],
        healthcheck: { test: ["CMD-SHELL", `mongosh --quiet --eval "db.adminCommand('ping').ok" | grep -q 1`], interval: "5s", timeout: "5s", retries: 30, start_period: "20s" },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

export const ELASTICSEARCH_IMAGE = "elasticsearch:9.6.0";

/**
 * One Elasticsearch node, security off like Redis: it is reachable only inside the stack. The
 * disk watermarks are off too, or a laptop with a nearly full disk would refuse to place any
 * shard, and every write would wait and then fail.
 */
export function elasticsearchBlock(_: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const heap = c<number>(node, "heapMb");
  return {
    volumes: [`${node.id}-data`],
    files: [],
    services: {
      [node.id]: {
        image: ELASTICSEARCH_IMAGE,
        environment: {
          "discovery.type": "single-node",
          "cluster.name": node.id,
          "xpack.security.enabled": "false",
          "xpack.ml.enabled": "false",
          "cluster.routing.allocation.disk.threshold_enabled": "false",
          ES_JAVA_OPTS: `-Xms${heap}m -Xmx${heap}m`,
        },
        volumes: [`${node.id}-data:/usr/share/elasticsearch/data`],
        healthcheck: {
          test: ["CMD-SHELL", "curl -fs 'http://127.0.0.1:9200/_cluster/health?wait_for_status=yellow&timeout=2s' > /dev/null"],
          interval: "5s",
          timeout: "5s",
          retries: 40,
          start_period: "60s",
        },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

export const CASSANDRA_IMAGE = "cassandra:5.0";

/** One Cassandra node. Each service's keyspace is created by the service at startup. */
export function cassandraBlock(_: NormalizedSystem, node: NormalizedNode): BlockOutput {
  const heap = c<number>(node, "heapMb");
  return {
    volumes: [`${node.id}-data`],
    files: [],
    services: {
      [node.id]: {
        image: CASSANDRA_IMAGE,
        environment: { CASSANDRA_CLUSTER_NAME: node.id, MAX_HEAP_SIZE: `${heap}M`, HEAP_NEWSIZE: `${Math.max(64, Math.round(heap / 4))}M` },
        volumes: [`${node.id}-data:/var/lib/cassandra`],
        healthcheck: {
          test: ["CMD-SHELL", "cqlsh -e 'SELECT release_version FROM system.local' > /dev/null 2>&1"],
          interval: "10s",
          timeout: "10s",
          retries: 30,
          start_period: "90s",
        },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

export const QDRANT_IMAGE = "qdrant/qdrant:v1.21";

/** Qdrant, without an API key like Redis. Its image has no curl, so bash asks /readyz itself. */
export function qdrantBlock(_: NormalizedSystem, node: NormalizedNode): BlockOutput {
  return {
    volumes: [`${node.id}-data`],
    files: [],
    services: {
      [node.id]: {
        image: QDRANT_IMAGE,
        environment: { QDRANT__TELEMETRY_DISABLED: "true", QDRANT__LOG_LEVEL: "WARN" },
        volumes: [`${node.id}-data:/qdrant/storage`],
        healthcheck: {
          test: ["CMD", "bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/6333 && printf 'GET /readyz HTTP/1.0\\r\\n\\r\\n' >&3 && grep -q ' 200 ' <&3"],
          interval: "5s",
          timeout: "3s",
          retries: 30,
          start_period: "5s",
        },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
    },
  };
}

export const NATS_IMAGE = "nats:2.11-alpine";
export const NATS_EXPORTER_IMAGE = "natsio/prometheus-nats-exporter:0.17.3";
export const NATS_EXPORTER_PORT = 7777;

/**
 * NATS with JetStream, storing streams on a volume. The exporter beside it turns the server's
 * monitoring endpoint into Prometheus metrics, so the backlog is read from the server: it stays
 * visible while every consumer is down, which is when it matters.
 */
export function natsBlock(_: NormalizedSystem, node: NormalizedNode): BlockOutput {
  return {
    volumes: [`${node.id}-data`],
    files: [],
    services: {
      [node.id]: {
        image: NATS_IMAGE,
        command: ["--name", node.id, "-js", "-sd", "/data", "-m", "8222"],
        volumes: [`${node.id}-data:/data`],
        healthcheck: {
          test: ["CMD-SHELL", "wget -q -O /dev/null 'http://127.0.0.1:8222/healthz?js-enabled-only=true' || exit 1"],
          interval: "5s",
          timeout: "3s",
          retries: 20,
          start_period: "5s",
        },
        restart: "unless-stopped",
        labels: labels(node),
        deploy: limit(node),
      },
      [`${node.id}-exporter`]: {
        image: NATS_EXPORTER_IMAGE,
        command: ["-jsz=all", "-port", String(NATS_EXPORTER_PORT), `http://${node.id}:8222`],
        depends_on: { [node.id]: { condition: "service_healthy" } },
        restart: "unless-stopped",
        labels: { ...labels(node), "dev.covise.role": "exporter" },
        deploy: { resources: { limits: { memory: "64m" } } },
      },
    },
  };
}
