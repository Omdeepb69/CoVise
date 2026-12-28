import { z } from "zod";

export const PROTOCOLS = ["http", "sql", "redis", "amqp", "kafka", "s3", "mongo", "ws", "nats", "search", "cql", "vector"] as const;
export type Protocol = (typeof PROTOCOLS)[number];

export interface ProtocolInfo {
  label: string;
  style: "sync" | "async" | "data";
  glyph: "circle" | "diamond" | "triangle" | "square";
  description: string;
}

export const PROTOCOL_INFO: Record<Protocol, ProtocolInfo> = {
  http: {
    label: "HTTP",
    style: "sync",
    glyph: "circle",
    description: "Synchronous request/response. The caller waits, so latency and failures propagate upstream.",
  },
  sql: {
    label: "SQL",
    style: "data",
    glyph: "square",
    description: "Relational queries over a pooled connection. Pool size bounds concurrency.",
  },
  redis: {
    label: "Redis",
    style: "data",
    glyph: "square",
    description: "In-memory key/value commands. Sub-millisecond, but data is bounded by memory.",
  },
  amqp: {
    label: "AMQP",
    style: "async",
    glyph: "diamond",
    description: "Message queue. The broker pushes each message to one consumer and deletes it on ack.",
  },
  kafka: {
    label: "Kafka",
    style: "async",
    glyph: "triangle",
    description: "Append-only partitioned log. Consumers track offsets and can replay history.",
  },
  nats: {
    label: "NATS",
    style: "async",
    glyph: "diamond",
    description: "Messages on a subject, kept in a JetStream stream. Each consuming block gets every message once, shared among its replicas.",
  },
  ws: {
    label: "WebSocket",
    style: "sync",
    glyph: "circle",
    description: "A long-lived two-way connection, opened by an HTTP upgrade. Either side can send at any time; the server pushes without being asked.",
  },
  mongo: {
    label: "MongoDB",
    style: "data",
    glyph: "square",
    description: "Document queries over a pooled connection. Each document is one JSON-like record; no joins, no schema migrations.",
  },
  search: {
    label: "Search",
    style: "data",
    glyph: "square",
    description: "Elasticsearch requests over HTTP: index documents, then query them by text with relevance ranking. Writes become searchable after a refresh.",
  },
  cql: {
    label: "CQL",
    style: "data",
    glyph: "square",
    description: "Cassandra queries over a pooled connection, routed to the nodes that own each partition. Each query names how many replicas must answer (its consistency level).",
  },
  vector: {
    label: "Vector",
    style: "data",
    glyph: "square",
    description: "Qdrant requests over HTTP: store vectors with payloads, and ask for the points nearest a query vector.",
  },
  s3: {
    label: "S3",
    style: "data",
    glyph: "square",
    description: "Object storage over HTTP. Cheap and durable, higher latency than a database.",
  },
};

const identifier = z
  .string()
  .regex(/^[a-z][a-z0-9_.-]*$/, "Use lowercase letters, digits, '.', '-' or '_', starting with a letter");

export const httpEdgeConfig = z.object({
  path: z
    .string()
    .regex(/^\/[A-Za-z0-9/_-]*$/, "Must start with '/'")
    .default("/")
    .meta({ title: "Route prefix", description: "Requests under this prefix are proxied to the target (gateway edges only)." }),
  stripPrefix: z
    .boolean()
    .default(false)
    .meta({ title: "Strip prefix", description: "Remove the prefix before forwarding, so /api/items reaches the target as /items." }),
  timeoutMs: z
    .number()
    .int()
    .min(100)
    .max(120_000)
    .default(5000)
    .meta({ title: "Timeout (ms)", description: "Give up after this long. Without a timeout one slow dependency can exhaust every worker." }),
  retries: z
    .number()
    .int()
    .min(0)
    .max(5)
    .default(2)
    .meta({ title: "Connect retries", description: "Retries on connection failure only. Retrying non-idempotent requests can duplicate side effects." }),
  circuitBreaker: z
    .boolean()
    .default(false)
    .meta({
      title: "Circuit breaker",
      description:
        "After repeated failures (errors, timeouts, 5xx, 429), stop calling for a while: calls fail at once with CircuitOpen, so a dead dependency costs no waiting and gets room to recover. Then one trial call decides whether to resume. The generated route answers 503 with Retry-After; routes written before this option report it as 502 unreachable, and in a worker it is retried like any failure. Each process (every replica, and every Uvicorn process in it) keeps its own breaker, so a few more failures get through before all of them stop.",
    }),
  failureThreshold: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(5)
    .meta({ title: "Failures to open", description: "Consecutive failed calls that open the circuit.", group: "advanced" }),
  openSeconds: z
    .number()
    .min(1)
    .max(600)
    .default(10)
    .meta({ title: "Open for (s)", description: "How long calls are refused before one trial call is let through.", group: "advanced" }),
});

export const amqpEdgeConfig = z.object({
  mode: z
    .enum(["publish", "consume"])
    .default("publish")
    .meta({ title: "Mode", description: "Publish sends messages to the queue; consume receives them." }),
  queue: identifier.default("tasks").meta({ title: "Queue", description: "Durable queue name. A dead-letter queue <name>.dlq is created alongside it." }),
  delivery: z
    .enum(["direct", "outbox"])
    .default("direct")
    .meta({
      title: "Delivery",
      description:
        "direct: send now. If the process dies between your database commit and the send, the message is lost. outbox: write the message into your database in the same transaction as your data; a relay sends it after the commit. Never lost, may arrive twice, so consumers must be idempotent. Needs a database connection. Switching it changes publish_<queue>/send_<topic>: outbox ones take your session, so update the calls in app/. With Kafka and several replicas, records with the same key can arrive out of order.",
    }),
  prefetch: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(10)
    .meta({ title: "Prefetch", description: "Unacknowledged messages a consumer may hold. Higher means more throughput and more redelivery on crash.", group: "advanced" }),
  maxRetries: z
    .number()
    .int()
    .min(0)
    .max(20)
    .default(3)
    .meta({ title: "Max retries", description: "Failed messages are retried with backoff, then dead-lettered.", group: "advanced" }),
});

export const kafkaEdgeConfig = z.object({
  mode: z
    .enum(["publish", "consume"])
    .default("publish")
    .meta({ title: "Mode", description: "Publish appends records to the topic; consume reads them as part of a consumer group." }),
  topic: identifier.default("events").meta({ title: "Topic" }),
  delivery: z
    .enum(["direct", "outbox"])
    .default("direct")
    .meta({
      title: "Delivery",
      description:
        "direct: send now. If the process dies between your database commit and the send, the message is lost. outbox: write the message into your database in the same transaction as your data; a relay sends it after the commit. Never lost, may arrive twice, so consumers must be idempotent. Needs a database connection. Switching it changes publish_<queue>/send_<topic>: outbox ones take your session, so update the calls in app/. With Kafka and several replicas, records with the same key can arrive out of order.",
    }),
  partitions: z
    .number()
    .int()
    .min(1)
    .max(64)
    .default(3)
    .meta({ title: "Partitions", description: "Upper bound on consumer parallelism within one group. Ordering holds only within a partition.", group: "advanced" }),
  maxRetries: z
    .number()
    .int()
    .min(0)
    .max(20)
    .default(3)
    .meta({ title: "Max retries", description: "Attempts before a record is sent to the dead-letter topic <topic>.dlt.", group: "advanced" }),
});

export const sqlEdgeConfig = z.object({
  poolSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(5)
    .meta({ title: "Pool size", description: "Connections per process. Total = pool size × processes × replicas, and it must stay under max_connections." }),
  migrations: z
    .boolean()
    .default(true)
    .meta({ title: "Run migrations", description: "Run Alembic migrations as a one-shot job before the service starts." }),
});

export const redisEdgeConfig = z.object({
  keyPrefix: z
    .string()
    .regex(/^[A-Za-z0-9:_-]*$/)
    .default("")
    .meta({ title: "Key prefix", description: "Namespace keys so services sharing one Redis cannot collide." }),
});

export const s3EdgeConfig = z.object({
  bucket: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "3-63 lowercase letters, digits, '.' or '-'")
    .default("uploads")
    .meta({ title: "Bucket" }),
});

export const mongoEdgeConfig = z.object({
  poolSize: z
    .number()
    .int()
    .min(1)
    .max(500)
    .default(20)
    .meta({ title: "Max pool size", description: "Connections per process (maxPoolSize). Total = pool size × processes × replicas." }),
});

export const wsEdgeConfig = z.object({
  path: z
    .string()
    .regex(/^\/[A-Za-z0-9/_-]*$/, "Must start with '/'")
    .default("/ws")
    .meta({ title: "Route prefix", description: "WebSocket upgrades (and plain requests) under this prefix are proxied to the target." }),
  idleTimeoutSeconds: z
    .number()
    .int()
    .min(10)
    .max(86400)
    .default(3600)
    .meta({
      title: "Idle timeout (s)",
      description: "The gateway closes a connection when nothing crosses it for this long. The server pings every 20s, so open sockets stay up.",
    }),
});

export const natsEdgeConfig = z.object({
  mode: z
    .enum(["publish", "consume"])
    .default("publish")
    .meta({ title: "Mode", description: "Publish sends messages to the subject; consume receives them through this block's durable consumer." }),
  subject: identifier
    .default("jobs")
    .meta({ title: "Subject", description: "Dots separate tokens (orders.created). A JetStream stream keeps the subject's messages; failed ones go to <subject>.dlq." }),
  prefetch: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(10)
    .meta({ title: "Max ack pending", description: "Messages a consumer may hold unacknowledged, across its replicas. Higher means more throughput and more redelivery on crash.", group: "advanced" }),
  maxRetries: z
    .number()
    .int()
    .min(0)
    .max(20)
    .default(3)
    .meta({ title: "Max retries", description: "Failed messages are redelivered with backoff, then dead-lettered.", group: "advanced" }),
});

const requestTimeout = () =>
  z
    .number()
    .min(0.1)
    .max(120)
    .default(10)
    .meta({ title: "Request timeout (s)", description: "How long one request may take before the client gives up and raises.", group: "advanced" });

export const searchEdgeConfig = z.object({
  connections: z
    .number()
    .int()
    .min(1)
    .max(500)
    .default(10)
    .meta({ title: "Connections per process", description: "HTTP connections kept open to each Elasticsearch node (connections_per_node). Total = connections × processes × replicas." }),
  timeoutSeconds: requestTimeout(),
});

export const cqlEdgeConfig = z.object({
  consistency: z
    .enum(["ONE", "LOCAL_ONE", "QUORUM", "LOCAL_QUORUM", "ALL"])
    .default("LOCAL_QUORUM")
    .meta({
      title: "Consistency level",
      description: "How many replicas must answer each query. QUORUM for both reads and writes sees the latest write; ONE is faster but may read stale data. With one node, every level is one replica.",
    }),
  timeoutSeconds: requestTimeout(),
});

export const vectorEdgeConfig = z.object({
  timeoutSeconds: requestTimeout(),
});

export const EDGE_CONFIG = {
  http: httpEdgeConfig,
  sql: sqlEdgeConfig,
  redis: redisEdgeConfig,
  amqp: amqpEdgeConfig,
  kafka: kafkaEdgeConfig,
  s3: s3EdgeConfig,
  mongo: mongoEdgeConfig,
  ws: wsEdgeConfig,
  nats: natsEdgeConfig,
  search: searchEdgeConfig,
  cql: cqlEdgeConfig,
  vector: vectorEdgeConfig,
} satisfies Record<Protocol, z.ZodObject>;

export interface EdgeConfigMap {
  http: z.output<typeof httpEdgeConfig>;
  sql: z.output<typeof sqlEdgeConfig>;
  redis: z.output<typeof redisEdgeConfig>;
  amqp: z.output<typeof amqpEdgeConfig>;
  kafka: z.output<typeof kafkaEdgeConfig>;
  s3: z.output<typeof s3EdgeConfig>;
  mongo: z.output<typeof mongoEdgeConfig>;
  ws: z.output<typeof wsEdgeConfig>;
  nats: z.output<typeof natsEdgeConfig>;
  search: z.output<typeof searchEdgeConfig>;
  cql: z.output<typeof cqlEdgeConfig>;
  vector: z.output<typeof vectorEdgeConfig>;
}

/** Connection types that carry messages through a broker, published by one block and consumed by others. */
export const MESSAGING = ["amqp", "kafka", "nats"] as const;
export type MessagingProtocol = (typeof MESSAGING)[number];
export const isMessaging = (p: string): p is MessagingProtocol => (MESSAGING as readonly string[]).includes(p);
