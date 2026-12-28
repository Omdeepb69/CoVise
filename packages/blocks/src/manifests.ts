import { z } from "zod";
import type { BlockManifest } from "@covise/core";
import { hostPort, logLevel, memoryMb, pythonVersion, replicas } from "./fields.js";

export const nginx = {
  type: "nginx",
  label: "Nginx gateway",
  category: "edge",
  icon: "gateway",
  defaultId: "gateway",
  technology: "nginx 1.29",
  description: "Reverse proxy and load balancer. The single public entrypoint that routes, limits and caches traffic.",
  serves: [],
  calls: ["http", "ws"],
  entrypoint: true,
  config: z.object({
    hostPort: hostPort(8080, "Public port", "Port on your machine. Open http://localhost:<port> to reach the system."),
    loadBalancing: z
      .enum(["round_robin", "least_conn", "ip_hash"])
      .default("least_conn")
      .meta({
        title: "Load balancing",
        description:
          "round_robin: take turns. least_conn: send to the replica with fewest active requests (best for uneven request cost). ip_hash: pin each client to one replica (sticky sessions).",
      }),
    rateLimitEnabled: z
      .boolean()
      .default(true)
      .meta({ title: "Rate limiting", description: "Reject excess requests per client IP with 429 instead of letting them overload the backend.", group: "protection" }),
    rateLimitRps: z
      .number()
      .int()
      .min(1)
      .max(100_000)
      .default(100)
      .meta({ title: "Requests per second", description: "Sustained rate allowed per client IP.", group: "protection" }),
    rateLimitBurst: z
      .number()
      .int()
      .min(0)
      .max(100_000)
      .default(200)
      .meta({ title: "Burst", description: "Extra requests allowed in a short spike before limiting starts.", group: "protection" }),
    clientMaxBodyMb: z
      .number()
      .int()
      .min(1)
      .max(1024)
      .default(10)
      .meta({ title: "Max request body (MB)", description: "Larger uploads are rejected with 413.", group: "protection" }),
    cacheEnabled: z
      .boolean()
      .default(false)
      .meta({ title: "Response cache", description: "Cache successful GET responses at the edge. Requests served from cache never reach your service.", group: "performance" }),
    cacheTtlSeconds: z
      .number()
      .int()
      .min(1)
      .max(86_400)
      .default(30)
      .meta({ title: "Cache TTL (s)", description: "How long a cached response stays fresh. Longer is faster and more stale.", group: "performance" }),
    gzip: z.boolean().default(true).meta({ title: "Gzip compression", description: "Compress text responses. Saves bandwidth at a small CPU cost.", group: "performance" }),
    keepaliveConnections: z
      .number()
      .int()
      .min(0)
      .max(1024)
      .default(32)
      .meta({ title: "Upstream keepalive", description: "Idle connections kept open to each upstream, so requests skip the TCP handshake.", group: "performance" }),
    securityHeaders: z
      .boolean()
      .default(true)
      .meta({ title: "Security headers", description: "Add X-Content-Type-Options, X-Frame-Options and Referrer-Policy.", group: "protection" }),
    workerConnections: z
      .number()
      .int()
      .min(256)
      .max(65_535)
      .default(4096)
      .meta({ title: "Worker connections", description: "Concurrent connections each nginx worker can hold.", group: "advanced" }),
    memoryMb: memoryMb(64, 32),
  }),
  learn: {
    summary:
      "Nginx terminates client connections and forwards requests to healthy replicas. Putting it in front lets you scale, limit, cache and secure every service in one place.",
    useWhen: [
      "You need one public entrypoint in front of several services",
      "You want rate limiting, TLS, compression or caching without touching application code",
      "You run more than one replica and need load balancing",
    ],
    avoidWhen: ["You need per-user auth, quotas or API keys: that is an API gateway (Kong, Envoy) job"],
    pitfalls: [
      "Timeouts longer than the client's make nginx keep working on requests the client already abandoned",
      "ip_hash breaks even load when many users share one IP (corporate NAT)",
      "Caching responses that depend on cookies or auth headers can leak one user's data to another",
    ],
    scaling:
      "One nginx handles tens of thousands of requests per second. It is rarely the bottleneck, but it is a single point of failure: in production run two behind a cloud load balancer.",
  },
} satisfies BlockManifest;

export const fastapiService = {
  type: "fastapi-service",
  label: "FastAPI service",
  category: "compute",
  icon: "service",
  defaultId: "api",
  technology: "Python · FastAPI · Uvicorn",
  description: "Stateless HTTP service. Business logic lives in app/, wiring to every dependency is generated in gen/.",
  serves: ["http"],
  calls: ["http", "sql", "redis", "amqp", "kafka", "s3", "mongo", "search", "cql", "vector", "nats"],
  config: z.object({
    replicas: replicas(2),
    processes: z
      .number()
      .int()
      .min(1)
      .max(16)
      .default(1)
      .meta({ title: "Processes per replica", description: "Uvicorn worker processes. Python runs one CPU core per process.", group: "resources" }),
    memoryMb: memoryMb(256),
    logLevel: logLevel(),
    pythonVersion: pythonVersion(),
    idempotencyKeys: z
      .boolean()
      .default(false)
      .meta({
        title: "Idempotency keys",
        description:
          "Honour the Idempotency-Key header on POST and PATCH: a retry with the same key replays the first response instead of doing the work again. The key is saved in the same transaction as your data, so it needs a database connection, and it protects only routes that take the database session and commit: a route that only calls a third party runs again on retry.",
      }),
    auth: z
      .enum(["none", "jwt-secret", "jwt-jwks"])
      .default("none")
      .meta({
        title: "Authentication",
        description:
          "Who may call this service. none: anyone. jwt-secret: requests carry a JSON Web Token signed with JWT_SECRET, which your own /login route issues with create_token(). jwt-jwks: tokens come from an identity provider (Keycloak, Auth0, Cognito) and are checked against its public keys. Routes opt in with a user: CurrentUser parameter.",
      }),
    jwksUrl: z
      .string()
      .regex(/^$|^https?:\/\/\S+$/, "Must be an http(s) URL")
      .default("")
      .meta({
        title: "JWKS URL",
        description: "jwt-jwks only: where the identity provider publishes its public keys, for example https://auth.example.com/realms/shop/protocol/openid-connect/certs.",
        group: "security",
      }),
    issuer: z
      .string()
      .default("")
      .meta({ title: "Issuer", description: "Reject tokens whose iss claim differs. Empty: not checked. Set it with jwt-jwks.", group: "security" }),
    audience: z
      .string()
      .default("")
      .meta({ title: "Audience", description: "Reject tokens whose aud claim does not include this. Empty: not checked.", group: "security" }),
    rolesClaim: z
      .string()
      .regex(/^[A-Za-z0-9_:-]+(\.[A-Za-z0-9_:-]+)*$/, "A claim name, dotted for nested claims: realm_access.roles")
      .default("roles")
      .meta({ title: "Roles claim", description: "Where the token lists the user's roles. Keycloak: realm_access.roles.", group: "security" }),
    tokenMinutes: z
      .number()
      .int()
      .min(1)
      .max(43_200)
      .default(60)
      .meta({ title: "Token lifetime (min)", description: "jwt-secret only: how long tokens from create_token() stay valid. Shorter limits the damage of a stolen token.", group: "security" }),
    apiDocs: z
      .boolean()
      .default(true)
      .meta({ title: "API docs", description: "Serve interactive docs at /docs and the schema at /openapi.json. Turn off when strangers can reach the system: they list every route.", group: "security" }),
  }),
  learn: {
    summary:
      "A stateless service keeps nothing in memory between requests: state lives in databases, caches and queues. That is what lets you add replicas freely and lose any one of them safely.",
    useWhen: ["Request/response APIs", "Anything a user waits on that finishes in well under a second"],
    avoidWhen: ["Work that takes seconds or longer: publish it to a queue and let a worker do it"],
    pitfalls: [
      "Calling another service without a timeout: one slow dependency then holds every worker hostage",
      "Storing sessions or caches in process memory: they vanish on restart and differ between replicas",
      "Blocking calls (requests, time.sleep) inside async handlers stall the whole event loop",
      "A JWT is signed, not encrypted: anyone holding one can read its claims, so never put secrets in them, and send tokens only over HTTPS outside your laptop",
      "Long-lived tokens cannot be taken back: keep lifetimes short (minutes to an hour) and let clients log in again",
      "Turning authentication on protects only routes that ask for user: CurrentUser; Covise warns about write routes that do not",
    ],
    scaling: "Scale out with replicas. Throughput ≈ replicas × processes × (1 / average request time) for CPU-bound work.",
  },
} satisfies BlockManifest;

export const websocketService = {
  type: "websocket-service",
  label: "WebSocket service",
  category: "compute",
  icon: "service",
  defaultId: "realtime",
  technology: "Python · FastAPI · WebSockets",
  description: "Holds long-lived WebSocket connections and pushes messages to them. With Redis, a message sent on any replica reaches every socket.",
  serves: ["ws"],
  calls: ["http", "sql", "redis", "mongo", "search", "cql", "vector"],
  config: z.object({
    replicas: replicas(2),
    memoryMb: memoryMb(256),
    logLevel: logLevel(),
    pythonVersion: pythonVersion(),
  }),
  learn: {
    summary:
      "A WebSocket stays open, so the server can push to the client the moment something happens: chat, notifications, live dashboards, multiplayer. Each socket lives in one process on one replica, so a message published on replica A must be relayed to the sockets held by replica B: here through Redis pub/sub.",
    useWhen: ["The server must push updates as they happen", "Many small messages both ways, where a request per message would cost too much"],
    avoidWhen: [
      "The client only needs updates every few seconds: polling or Server-Sent Events are simpler",
      "Request/response work: plain HTTP is easier to cache, retry and load balance",
    ],
    pitfalls: [
      "Broadcasting only to the sockets in this process: users on other replicas never see the message",
      "No heartbeat: proxies and load balancers close idle connections silently",
      "Clients must reconnect with backoff: a deploy closes every socket at once, and they all come back together",
      "Connections are state: a replica that restarts drops all its users, so scale-in and deploys need draining",
    ],
    scaling:
      "Scale out with replicas and a pub/sub backbone (Redis, NATS). Capacity is bounded by open sockets (memory, file descriptors) and by fan-out: one message to a room of N users is N sends.",
  },
} satisfies BlockManifest;

export const worker = {
  type: "worker",
  label: "Background worker",
  category: "compute",
  icon: "worker",
  defaultId: "worker",
  technology: "Python · asyncio",
  description: "Consumes queues and topics and runs slow or deferred work outside the request path.",
  serves: [],
  calls: ["http", "sql", "redis", "amqp", "kafka", "s3", "mongo", "search", "cql", "vector", "nats"],
  config: z.object({
    replicas: replicas(1),
    memoryMb: memoryMb(256),
    logLevel: logLevel(),
    pythonVersion: pythonVersion(),
  }),
  learn: {
    summary:
      "Workers decouple accepting work from doing it. The API answers quickly with 202 Accepted while workers drain the queue at their own pace.",
    useWhen: ["Emails, image processing, reports, webhooks, anything slow or retryable", "Smoothing traffic spikes"],
    avoidWhen: ["The user needs the result in the same response"],
    pitfalls: [
      "Delivery is at-least-once: handlers must be idempotent because the same message can arrive twice",
      "Retrying forever on a poison message blocks the queue: cap retries and dead-letter",
      "Queue depth growing steadily means consumers are slower than producers: add replicas",
    ],
    scaling:
      "Add replicas to drain faster. For Kafka, parallelism is capped by partition count; for RabbitMQ by prefetch and replicas.",
  },
} satisfies BlockManifest;

export const postgres = {
  type: "postgres",
  label: "PostgreSQL",
  category: "database",
  icon: "database",
  defaultId: "db",
  technology: "PostgreSQL",
  description: "Relational database with transactions, constraints and indexes. The default choice for business data.",
  serves: ["sql"],
  calls: [],
  config: z.object({
    version: z.enum(["17", "16"]).default("17").meta({ title: "Version" }),
    database: z.string().regex(/^[a-z_][a-z0-9_]*$/).default("app").meta({ title: "Database name" }),
    user: z.string().regex(/^[a-z_][a-z0-9_]*$/).default("app").meta({ title: "User" }),
    password: z
      .string()
      .min(8)
      .default("app-dev-password")
      .meta({ title: "Password", description: "Local development only. Deployments read it from a secrets manager.", group: "advanced" }),
    maxConnections: z
      .number()
      .int()
      .min(10)
      .max(5000)
      .default(100)
      .meta({ title: "max_connections", description: "Each connection is a server process using several MB. More is not free." }),
    sharedBuffersMb: z
      .number()
      .int()
      .min(16)
      .max(8192)
      .default(128)
      .meta({ title: "shared_buffers (MB)", description: "Postgres's own page cache. Typically 25% of the machine's memory.", group: "advanced" }),
    memoryMb: memoryMb(512),
  }),
  learn: {
    summary:
      "Postgres gives you ACID transactions: a group of writes either all happens or none does, and concurrent users see consistent data.",
    useWhen: ["Data with relationships and constraints", "You need transactions across rows or tables", "You are not sure yet: it is the safe default"],
    avoidWhen: ["Write volume beyond one primary's capacity (shard, or pick Cassandra)", "Blob storage: put files in S3 and the key in Postgres"],
    pitfalls: [
      "Connection exhaustion: replicas × processes × pool size adds up fast. Use PgBouncer at scale",
      "Missing indexes turn simple queries into full table scans as data grows",
      "Long transactions hold locks and block vacuum",
    ],
    scaling:
      "Scale reads with replicas, writes vertically first, then by partitioning or sharding. One well-tuned primary handles thousands of transactions per second.",
  },
} satisfies BlockManifest;

export const mysql = {
  type: "mysql",
  label: "MySQL",
  category: "database",
  icon: "database",
  defaultId: "db",
  technology: "MySQL 8.4",
  description: "Relational database with transactions and indexes, the other common choice for business data.",
  serves: ["sql"],
  calls: [],
  config: z.object({
    database: z.string().regex(/^[a-z_][a-z0-9_]*$/).default("app").meta({ title: "Database name" }),
    user: z.string().regex(/^[a-z_][a-z0-9_]*$/).default("app").meta({ title: "User" }),
    password: z
      .string()
      .min(8)
      .default("app-dev-password")
      .meta({ title: "Password", description: "Local development only. Deployments read it from a secrets manager.", group: "advanced" }),
    maxConnections: z
      .number()
      .int()
      .min(10)
      .max(10_000)
      .default(151)
      .meta({ title: "max_connections", description: "MySQL runs a thread per connection: cheaper than a Postgres process, still not free." }),
    bufferPoolMb: z
      .number()
      .int()
      .min(16)
      .max(16_384)
      .default(128)
      .meta({ title: "InnoDB buffer pool (MB)", description: "innodb_buffer_pool_size: MySQL's page cache. Typically 50-75% of a dedicated machine's memory.", group: "advanced" }),
    memoryMb: memoryMb(768, 256),
  }),
  learn: {
    summary:
      "MySQL with InnoDB gives transactions, row locks and a clustered primary key: rows are stored in key order, so lookups and range scans by primary key are fast. Each service gets its own database (MySQL's word for a schema).",
    useWhen: ["Your team or platform already runs MySQL", "Read-heavy web workloads with simple queries", "You want mature replication and managed offerings everywhere"],
    avoidWhen: [
      "You need Postgres features: JSONB indexes, rich types, ON CONFLICT, SKIP LOCKED queues (Covise's outbox, sagas, read models and idempotency keys use them)",
      "Complex analytical queries: its planner is simpler than Postgres's",
    ],
    pitfalls: [
      "The default isolation is REPEATABLE READ with gap locks: concurrent inserts into a range can deadlock. Retry deadlocked transactions",
      "A random UUID primary key scatters inserts across the clustered index and slows writes; prefer an increasing key",
      "utf8 means 3-byte UTF-8 in MySQL: use utf8mb4 (the 8.x default) for emoji and all of Unicode",
    ],
    scaling: "Scale reads with replicas, writes vertically, then by sharding (Vitess). One well-tuned primary handles thousands of transactions per second.",
  },
} satisfies BlockManifest;

export const mongodb = {
  type: "mongodb",
  label: "MongoDB",
  category: "database",
  icon: "database",
  defaultId: "docs",
  technology: "MongoDB 8.0",
  description: "Document database: each record is a JSON-like document, and documents in a collection need not share a shape.",
  serves: ["mongo"],
  calls: [],
  config: z.object({
    user: z.string().regex(/^[a-z_][a-z0-9_]*$/).default("app").meta({ title: "User" }),
    password: z
      .string()
      .min(8)
      .default("app-dev-password")
      .meta({ title: "Password", description: "Local development only. Deployments read it from a secrets manager.", group: "advanced" }),
    cacheSizeGb: z
      .number()
      .min(0.25)
      .max(64)
      .default(0.25)
      .meta({ title: "WiredTiger cache (GB)", description: "MongoDB's page cache. By default it takes half the machine's memory; capped here for a laptop.", group: "advanced" }),
    memoryMb: memoryMb(768, 256),
  }),
  learn: {
    summary:
      "MongoDB stores documents: nested objects and arrays read and written as one unit, so data that is used together lives together. There is no fixed schema and no joins across collections; each service gets its own database here.",
    useWhen: [
      "Records whose shape varies or changes often: catalogs, content, settings, events",
      "Data read and written as one nested object (an order with its lines)",
      "Horizontal scaling by sharding a collection on a key",
    ],
    avoidWhen: [
      "Data with many relationships queried from different directions: you would rebuild joins in code",
      "Transactions across many documents are the normal case: they work, but cost more than in a relational database",
    ],
    pitfalls: [
      "No schema still means a schema: in your code. Validate documents, or one bad write breaks every reader",
      "Unbounded arrays in one document (every comment inside the post) grow past the 16 MB limit and slow every read",
      "A query without an index scans the whole collection: create indexes for the fields you filter and sort on",
    ],
    scaling: "A replica set for availability and read scaling; sharding by a key for write scaling and data larger than one machine.",
  },
} satisfies BlockManifest;

export const elasticsearch = {
  type: "elasticsearch",
  label: "Elasticsearch",
  category: "database",
  icon: "database",
  defaultId: "search",
  technology: "Elasticsearch 9.6",
  description: "Full-text search engine: finds documents by the words in them, ranked by relevance, typos included.",
  serves: ["search"],
  calls: [],
  config: z.object({
    heapMb: z
      .number()
      .int()
      .min(256)
      .max(31744)
      .default(512)
      .meta({ title: "JVM heap (MB)", description: "Elasticsearch's Java heap. Keep it at most half the memory limit: the rest is the file cache Lucene reads through.", group: "resources" }),
    memoryMb: memoryMb(1024, 512),
  }),
  learn: {
    summary:
      "Elasticsearch keeps an inverted index: for every word, the documents that contain it. That makes \"which documents mention mango, roughly\" fast, with relevance ranking, typo tolerance, highlighting and facets. It is a search index, not a source of truth: keep the real record elsewhere and copy it in. Each service names its own indices, by convention starting with its id.",
    useWhen: [
      "Search boxes: full text, relevance, typos, prefixes, synonyms",
      "Filtering and counting over many fields at once (facets)",
      "Log and event exploration over recent data",
    ],
    avoidWhen: [
      "The only copy of your data: an index is rebuilt from the source, not backed up as one",
      "Transactions, or reads that must see a write immediately: a write is searchable after the next refresh (1s by default)",
      "Exact lookups by id: a database or cache does that for less",
    ],
    pitfalls: [
      "Dual writes: saving to the database and to the index in one request leaves them out of step when either fails. Feed the index from events (an outbox) so it can catch up",
      "Mappings are fixed once set: change a field's type and you reindex into a new index, then switch an alias",
      "Deep pagination (from: 100000) is slow: use search_after",
      "Security and the disk watermarks are off here for a laptop. A real cluster needs both, and refuses writes when its disk is 95% full",
    ],
    scaling:
      "Indices are split into shards spread over nodes; replicas of each shard add read capacity and survive a lost node. One node here, so replicas have nowhere to go and the cluster reports yellow: that is expected.",
  },
} satisfies BlockManifest;

export const cassandra = {
  type: "cassandra",
  label: "Cassandra",
  category: "database",
  icon: "database",
  defaultId: "events",
  technology: "Apache Cassandra 5.0",
  description: "Wide-column database built for heavy writes: rows are spread over nodes by partition key and kept sorted within each partition.",
  serves: ["cql"],
  calls: [],
  config: z.object({
    heapMb: z
      .number()
      .int()
      .min(256)
      .max(16384)
      .default(512)
      .meta({ title: "JVM heap (MB)", description: "Cassandra's Java heap (MAX_HEAP_SIZE). Its default takes a quarter of the machine's memory; capped here for a laptop.", group: "resources" }),
    memoryMb: memoryMb(1536, 768),
  }),
  learn: {
    summary:
      "Cassandra writes by appending to a log and a memory table, so writes stay fast at any volume. Each row lives in one partition, chosen by hashing the partition key, and rows in a partition are sorted by the clustering key. You design a table for each query: the question decides the key. Each service gets its own keyspace here.",
    useWhen: [
      "A firehose of small writes: events, measurements, positions, strokes, messages",
      "Reads that fetch one partition in order: a user's timeline, a sensor's last hour",
      "Many nodes, no single primary: any node takes writes, so one lost node does not stop them",
    ],
    avoidWhen: [
      "Ad hoc queries, joins or filtering on columns outside the key: each new question needs a new table",
      "Read-modify-write and uniqueness checks: lightweight transactions exist, but cost several round trips",
      "Small data: a single PostgreSQL does more for less",
    ],
    pitfalls: [
      "A hot partition: one key that takes most writes (today's date, one celebrity) puts them all on the same nodes",
      "Unbounded partitions: bucket by time (sensor, day) so a partition stays under about 100 MB",
      "Deletes write tombstones, and reading through many of them is slow: prefer TTLs and time buckets",
      "Consistency is chosen per query: with replication 3, writing and reading at QUORUM sees the latest write; ONE may not",
    ],
    scaling:
      "Add nodes and data moves to them by token range. Replication factor (3 in production) sets how many nodes hold each row, and the consistency level how many must answer. One node here, replication 1.",
  },
} satisfies BlockManifest;

export const qdrant = {
  type: "qdrant",
  label: "Qdrant",
  category: "database",
  icon: "database",
  defaultId: "vectors",
  technology: "Qdrant 1.21",
  description: "Vector database: finds the stored points nearest to a query vector, for search by meaning and similarity.",
  serves: ["vector"],
  calls: [],
  config: z.object({
    memoryMb: memoryMb(512, 128),
  }),
  learn: {
    summary:
      "Qdrant stores points: a vector (a list of numbers from an embedding model) with a JSON payload. A query vector returns the nearest points by cosine, dot or euclidean distance, through an HNSW graph that skips most of the comparisons, optionally filtered by payload. The vectors come from your code: a model turns text, images or drawings into them. Each service names its own collections, by convention starting with its id.",
    useWhen: [
      "Search by meaning: similar texts, images, drawings, songs",
      "Retrieval for an LLM (RAG): the passages closest to a question",
      "Recommendations and deduplication: what is near this item",
    ],
    avoidWhen: [
      "Exact matches and keyword search: a database or a search engine is cheaper and exact",
      "A few thousand vectors: a brute-force scan in PostgreSQL (pgvector) or in memory is enough",
    ],
    pitfalls: [
      "Vectors from different models, or model versions, are not comparable: re-embed everything when the model changes",
      "Nearest-neighbour search is approximate: HNSW trades a little recall for speed, tuned by ef and m",
      "The vector size and distance are fixed when a collection is created",
      "No API key here: like Redis, it is reachable only inside the stack. Set one before exposing it",
    ],
    scaling: "Collections are split into shards across nodes, with replicas. Memory is the usual limit: vectors and the HNSW graph sit in RAM unless stored on disk (on_disk).",
  },
} satisfies BlockManifest;

export const postgresReplica = {
  type: "postgres-replica",
  label: "PostgreSQL read replica",
  category: "database",
  icon: "database",
  defaultId: "replica",
  technology: "PostgreSQL streaming replication",
  description: "A read-only copy of a PostgreSQL database, kept up to date by streaming its changes. Spreads reads; every read may be slightly stale.",
  serves: ["sql"],
  calls: ["sql"],
  config: z.object({
    delaySeconds: z
      .number()
      .int()
      .min(0)
      .max(3600)
      .default(0)
      .meta({
        title: "Replication delay (s)",
        description: "recovery_min_apply_delay: apply changes this long after the primary made them. 0 is as fast as possible (usually milliseconds). Raise it to see stale reads happen.",
      }),
    memoryMb: memoryMb(512),
  }),
  learn: {
    summary:
      "The primary streams every change (its write-ahead log) to the replica, which replays it. Reads can go to the replica, so the primary keeps its capacity for writes. Replication is asynchronous: a replica is usually milliseconds behind, and seconds or more under load.",
    useWhen: [
      "Reads far outnumber writes and the primary is busy",
      "Reports, exports and dashboards that should not slow down the application",
      "Reads that can be a moment out of date: listings, search, statistics",
    ],
    avoidWhen: [
      "Read-your-own-writes: a user who just saved something and reads it back may not see it (read that from the primary)",
      "The primary is not busy yet: one more database to run and monitor",
      "Write-heavy load: every write is replayed on every replica, so replicas do not help writes",
    ],
    pitfalls: [
      "Replication lag: a read right after a write may not see it. Route reads that must be fresh to the primary",
      "Long queries on a replica can be cancelled when replay needs the rows they read (or, with hot_standby_feedback, they bloat the primary)",
      "A replica is not a backup: a mistaken DELETE replicates in milliseconds",
    ],
    scaling:
      "Add replicas for more read capacity; writes still go to one primary. Each replica replays every write, so its own capacity for reads is what is left after replay.",
  },
} satisfies BlockManifest;

export const pgbouncer = {
  type: "pgbouncer",
  label: "PgBouncer",
  category: "database",
  icon: "database",
  defaultId: "pooler",
  technology: "PgBouncer 1.24",
  description: "Connection pooler in front of PostgreSQL: many client connections share a few database connections.",
  serves: ["sql"],
  calls: ["sql"],
  config: z.object({
    poolMode: z
      .enum(["transaction", "session"])
      .default("transaction")
      .meta({
        title: "Pool mode",
        description:
          "transaction: a database connection is lent for one transaction, then returned (the point of a pooler). session: lent until the client disconnects, which only caps connections and supports session state such as LISTEN, advisory locks and SET.",
      }),
    poolSize: z
      .number()
      .int()
      .min(1)
      .max(500)
      .default(20)
      .meta({ title: "Database connections", description: "default_pool_size: connections PgBouncer opens to the database, shared by every client. This is what counts against max_connections." }),
    maxClientConnections: z
      .number()
      .int()
      .min(10)
      .max(100_000)
      .default(1000)
      .meta({ title: "Max client connections", description: "max_client_conn: client connections PgBouncer accepts. Clients are cheap here: a few KB each, not a database process." }),
    memoryMb: memoryMb(64),
  }),
  learn: {
    summary:
      "Every Postgres connection is a server process using several MB, so a database allows a few hundred at most. PgBouncer accepts thousands of client connections and runs them over a small pool of real ones: in transaction mode a database connection is busy only while a transaction runs.",
    useWhen: [
      "replicas × processes × pool size is more than the database allows",
      "Many short transactions from many processes or serverless functions",
      "You keep raising max_connections and the database slows down",
    ],
    avoidWhen: [
      "One or two services with small pools: it is one more moving part",
      "Code that relies on session state across transactions (SET, LISTEN/NOTIFY, session advisory locks, temporary tables) in transaction mode",
    ],
    pitfalls: [
      "Transaction mode changes what a session is: SET and advisory locks leak to whoever gets the connection next. Use SET LOCAL and transaction-level locks",
      "Its pool is the real limit: clients past it wait in PgBouncer's queue, which shows as slow queries, not as errors",
      "It is a single process on one core: at very high rates run several behind a load balancer",
    ],
    scaling:
      "One PgBouncer handles tens of thousands of transactions per second on one core. Size its pool for the database (roughly cores × 2 to 4), not for the clients.",
  },
} satisfies BlockManifest;

export const redis = {
  type: "redis",
  label: "Redis",
  category: "cache",
  icon: "cache",
  defaultId: "cache",
  technology: "Redis 7.4",
  description: "In-memory data store for caching, sessions, counters, rate limits and locks.",
  serves: ["redis"],
  calls: [],
  config: z.object({
    maxMemoryMb: z
      .number()
      .int()
      .min(16)
      .max(16384)
      .default(128)
      .meta({ title: "maxmemory (MB)", description: "When full, Redis evicts keys according to the eviction policy." }),
    evictionPolicy: z
      .enum(["allkeys-lru", "allkeys-lfu", "volatile-lru", "volatile-ttl", "noeviction"])
      .default("allkeys-lru")
      .meta({
        title: "Eviction policy",
        description:
          "allkeys-lru: drop least recently used keys (pure cache). volatile-*: only drop keys with a TTL. noeviction: reject writes when full (use when Redis holds data you cannot lose).",
      }),
    persistence: z
      .enum(["none", "rdb", "aof"])
      .default("none")
      .meta({
        title: "Persistence",
        description: "none: pure cache, empty after restart. rdb: periodic snapshots. aof: log every write (safest, slowest).",
      }),
    memoryMb: memoryMb(192),
  }),
  learn: {
    summary:
      "Redis keeps data in RAM, so reads take microseconds. As a cache it absorbs read traffic that would otherwise hit your database.",
    useWhen: ["Caching expensive reads (cache-aside)", "Sessions, counters, rate limiting, leaderboards", "Short-lived distributed locks"],
    avoidWhen: ["It would be your only copy of important data", "Data larger than memory"],
    pitfalls: [
      "Every cached key needs a TTL or an invalidation path, otherwise users see stale data forever",
      "Cache stampede: a hot key expires and thousands of requests hit the database at once",
      "Big keys (huge lists or hashes) block the single-threaded server",
    ],
    scaling: "One instance serves roughly 100k operations per second. Beyond that, Redis Cluster shards keys across nodes.",
  },
} satisfies BlockManifest;

export const rabbitmq = {
  type: "rabbitmq",
  label: "RabbitMQ",
  category: "messaging",
  icon: "queue",
  defaultId: "mq",
  technology: "RabbitMQ 4.1",
  description: "Message broker with queues. Each message goes to one consumer and is deleted when acknowledged.",
  serves: ["amqp"],
  calls: [],
  config: z.object({
    managementUi: z
      .boolean()
      .default(true)
      .meta({ title: "Management UI", description: "Web dashboard showing queues, rates and consumers." }),
    managementHostPort: hostPort(15672, "Management UI port", "Open http://localhost:<port> and sign in with the user and password below."),
    user: z.string().regex(/^[a-z_][a-z0-9_]*$/).default("app").meta({ title: "User", group: "advanced" }),
    password: z
      .string()
      .min(8)
      .default("app-dev-password")
      .meta({ title: "Password", description: "Local development only. The built-in guest user only works from inside the broker container.", group: "advanced" }),
    memoryMb: memoryMb(512, 256),
  }),
  learn: {
    summary:
      "RabbitMQ is a smart broker: it routes, tracks and redelivers messages. Consumers acknowledge each message, and unacknowledged messages are redelivered.",
    useWhen: ["Task queues: one message, one worker", "Per-message retries, priorities, delays and dead-lettering", "Moderate throughput (thousands to tens of thousands per second)"],
    avoidWhen: ["You need to replay history or let many independent consumers read the same stream: use Kafka"],
    pitfalls: [
      "Queues are not databases: very long queues consume broker memory and slow everything down",
      "Without a dead-letter queue, a poison message is retried forever",
      "Auto-ack loses messages when a worker crashes mid-task",
    ],
    scaling: "Scale consumers horizontally. A single queue lives on one node, so very hot queues should be split.",
  },
} satisfies BlockManifest;

export const nats = {
  type: "nats",
  label: "NATS",
  category: "messaging",
  icon: "queue",
  defaultId: "bus",
  technology: "NATS 2.11 · JetStream",
  description: "Lightweight messaging on subjects. JetStream keeps messages in streams, so each consuming block gets every one, at least once.",
  serves: ["nats"],
  calls: [],
  config: z.object({
    maxAgeHours: z
      .number()
      .min(1)
      .max(8760)
      .default(24)
      .meta({ title: "Retention (hours)", description: "How long a stream keeps messages, read or not. A consumer that is down longer than this loses what it missed." }),
    maxMbPerStream: z
      .number()
      .int()
      .min(16)
      .max(100000)
      .default(256)
      .meta({ title: "Max MB per stream", description: "When a stream is full, its oldest messages are dropped.", group: "advanced" }),
    memoryMb: memoryMb(256, 128),
  }),
  learn: {
    summary:
      "NATS routes messages by subject (orders.created), with almost no setup. Core NATS is fire-and-forget: a message nobody is listening for is gone. JetStream adds streams that store messages, and durable consumers that track what each reader has acknowledged, which is what makes retries and catching up after a crash possible.",
    useWhen: [
      "Lightweight messaging between services, with little to operate",
      "Fan-out: several kinds of consumer each need every message",
      "Request/reply and edge or IoT messaging, where NATS is small and fast",
    ],
    avoidWhen: [
      "Long-term event history replayed by many consumers at very high volume: Kafka's partitioned log is built for that",
      "Complex routing rules and per-message priorities: RabbitMQ has them built in",
    ],
    pitfalls: [
      "Core NATS without JetStream drops messages when no subscriber is connected",
      "Delivery is at-least-once: a handler that fails after its side effect runs again, so make it idempotent",
      "Retention is by age and size: a consumer down longer than the retention silently misses messages",
    ],
    scaling:
      "Add replicas to a consuming block: they share its durable consumer. Run a NATS cluster with stream replicas for availability; split hot subjects across streams.",
  },
} satisfies BlockManifest;

export const kafka = {
  type: "kafka",
  label: "Apache Kafka",
  category: "messaging",
  icon: "stream",
  defaultId: "events",
  technology: "Apache Kafka 3.9 (KRaft)",
  description: "Distributed append-only log. Records stay for the retention period and any number of consumer groups can read them.",
  serves: ["kafka"],
  calls: [],
  config: z.object({
    retentionHours: z
      .number()
      .int()
      .min(1)
      .max(8760)
      .default(168)
      .meta({ title: "Retention (hours)", description: "Records are kept this long whether or not anyone read them, so consumers can replay." }),
    memoryMb: memoryMb(768, 512),
  }),
  learn: {
    summary:
      "Kafka is a dumb broker with smart consumers: it only appends to a log. Each consumer group tracks its own offset, so many systems can independently read the same events.",
    useWhen: ["Event streams many services react to", "High throughput (hundreds of thousands of records per second)", "Replaying history to rebuild state or backfill a new service"],
    avoidWhen: ["Per-message routing, priorities or delays", "Low volume task queues where RabbitMQ is simpler"],
    pitfalls: [
      "Ordering holds only within a partition: pick the key so related events share one",
      "Consumer parallelism cannot exceed the partition count",
      "Committing offsets before processing loses data on crash; committing after means duplicates are possible",
    ],
    scaling: "Add partitions and brokers. Throughput scales nearly linearly with partitions.",
  },
} satisfies BlockManifest;

export const objectStorage = {
  type: "object-storage",
  label: "S3 object storage",
  category: "storage",
  icon: "bucket",
  defaultId: "files",
  technology: "S3 API · SeaweedFS locally",
  description: "Durable storage for files and blobs, addressed by bucket and key.",
  serves: ["s3"],
  calls: [],
  config: z.object({
    accessKey: z.string().min(3).default("covise").meta({ title: "Access key", group: "advanced" }),
    secretKey: z.string().min(8).default("covise-dev-secret").meta({ title: "Secret key", group: "advanced" }),
    memoryMb: memoryMb(256, 128),
  }),
  learn: {
    summary:
      "Object storage holds large immutable blobs cheaply and durably. Keep files here and store only their keys in your database.",
    useWhen: ["User uploads, images, videos, exports, backups", "Data lake files"],
    avoidWhen: ["Small records you query or update often: use a database"],
    pitfalls: [
      "Proxying large uploads through your API ties up workers: hand out presigned URLs instead",
      "Listing large buckets is slow: design keys so you never need to list",
    ],
    scaling: "Effectively unlimited. Amazon S3 handles thousands of requests per second per key prefix.",
  },
} satisfies BlockManifest;

export const externalApi = {
  type: "external-api",
  label: "External API",
  category: "external",
  icon: "external",
  defaultId: "external",
  technology: "Any HTTPS API · mocked locally",
  description: "A service you do not run: OpenAI, Stripe, a partner API. Runs as a local mock until you switch it to the real endpoint.",
  serves: ["http"],
  calls: [],
  config: z.object({
    mode: z
      .enum(["mock", "real"])
      .default("mock")
      .meta({
        title: "Mode",
        description:
          "mock: a local stand-in that answers like a JSON API (and like OpenAI chat completions), so the system runs offline and for free. real: call the provider itself, at the base URL you set.",
      }),
    baseUrl: z
      .string()
      .regex(/^https?:\/\/[^\s/$.?#][^\s]*$/, "Must be an http(s) URL")
      .default("https://api.example.com")
      .meta({ title: "Base URL", description: "Used in real mode, for example https://api.openai.com/v1." }),
    apiKeyEnv: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]*$/, "Use an environment variable name like OPENAI_API_KEY")
      .default("EXTERNAL_API_KEY")
      .meta({
        title: "API key variable",
        description:
          "Name of the environment variable holding the key. Put KEY=value in a .env file next to system.yaml (already git-ignored). The key itself is never written into system.yaml or the generated files.",
      }),
    authScheme: z
      .enum(["bearer", "header", "none"])
      .default("bearer")
      .meta({ title: "Authentication", description: "bearer: Authorization: Bearer <key>. header: the key in a custom header." }),
    authHeader: z
      .string()
      .regex(/^[A-Za-z0-9-]+$/, "Letters, digits and '-' only")
      .default("X-API-Key")
      .meta({ title: "Header name", description: "Used when authentication is header.", group: "advanced" }),
    mockLatencyMs: z
      .number()
      .int()
      .min(0)
      .max(30_000)
      .default(300)
      .meta({ title: "Mock latency (ms)", description: "Typical response time of the mock, varied by ±50%. Real AI APIs take seconds.", group: "mock" }),
    mockFailurePercent: z
      .number()
      .int()
      .min(0)
      .max(100)
      .default(0)
      .meta({ title: "Mock failure rate (%)", description: "Share of calls the mock answers with 503. Raise it to see how your system copes with a flaky provider.", group: "mock" }),
    mockRateLimitRps: z
      .number()
      .int()
      .min(0)
      .max(10_000)
      .default(0)
      .meta({ title: "Mock rate limit (req/s)", description: "Above this the mock answers 429 Too Many Requests, like real providers do. 0 means no limit.", group: "mock" }),
  }),
  learn: {
    summary:
      "Every third-party call is a dependency you cannot fix, scale or restart. Its latency becomes your latency and its outages become your outages, unless you design for them.",
    useWhen: ["The capability is not your product: payments, email, AI models, maps", "Building it yourself would cost more than the vendor and the risk"],
    avoidWhen: ["It sits on your hottest path and a few hundred milliseconds matter: cache results or move the call to a worker"],
    pitfalls: [
      "No timeout: one slow provider ties up every request handler until your whole service stalls",
      "Retrying non-idempotent calls (charges, emails) can do them twice: send an idempotency key if the provider supports one",
      "Passing their errors straight through: turn 429 into 503 with Retry-After and timeouts into 504, so your clients can react",
      "Calling them inside a user request when the user does not need the answer right away: queue it",
      "Committing the API key: keep it in .env or a secret manager",
    ],
    scaling:
      "You do not scale it; you protect yourself from it. Limit concurrency and rate to stay under your quota, cache answers, and add a circuit breaker so a dead provider fails fast instead of piling up waiting requests.",
  },
} satisfies BlockManifest;

export const nextjsApp = {
  type: "nextjs",
  label: "Next.js web app",
  category: "frontend",
  icon: "web",
  defaultId: "web",
  technology: "TypeScript · Next.js 16 · React 19",
  description:
    "The website your users open. Pages render on the server, which calls your services over the internal network; the browser only ever talks to the gateway.",
  serves: ["http"],
  calls: ["http"],
  config: z.object({
    replicas: replicas(2),
    memoryMb: memoryMb(256, 128),
  }),
  learn: {
    summary:
      "A server-rendered frontend fetches data next to your services and sends finished HTML, so users see content without waiting for a second round trip. Mutations go through Server Actions: a form posts to the web app, which calls your API on the server, so the API never has to be public.",
    useWhen: [
      "People use the system through a browser",
      "Pages need data from your services and should load fast and be indexable",
      "You want the browser to reach one origin (the gateway), with no CORS to configure",
    ],
    avoidWhen: ["Only other programs call your system: an API alone is enough", "The UI is a static page with no data: serve files from the gateway or a CDN"],
    pitfalls: [
      "Calling the API from the browser when a server component or Server Action would do: it exposes the API and adds a round trip",
      "Fetching during next build: the API is not running then. Pages that load data must render on request",
      "Forms that send a new request per click: a double-click creates two records unless the request carries an idempotency key",
      "Holding per-user state in server memory: replicas do not share it. Keep it in cookies or a store",
    ],
    scaling:
      "Server rendering costs CPU per request; add replicas behind the gateway. Cache pages or data that many users share, and keep each page's API calls few and parallel: the page is as slow as its slowest call.",
  },
} satisfies BlockManifest;

export const sagaOrchestrator = {
  type: "saga",
  label: "Saga orchestrator",
  category: "compute",
  icon: "saga",
  defaultId: "saga",
  technology: "Python · FastAPI · Postgres state",
  description:
    "Runs a business transaction that spans several services as steps, each with an undo. If a step fails for good, the completed steps are undone in reverse. Steps are defined in app/sagas.py; the engine is generated.",
  serves: ["http"],
  calls: ["http", "sql"],
  config: z.object({
    replicas: replicas(2),
    maxAttempts: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(4)
      .meta({
        title: "Attempts per step",
        description: "Tries for a step that fails in a way worth retrying (timeout, 5xx, 429, busy). After the last one the saga compensates. A refusal (other 4xx) compensates at once.",
      }),
    stepTimeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(600)
      .default(30)
      .meta({
        title: "Step timeout (s)",
        description:
          "Longest a step may run. A replica that dies mid-step holds the saga this long plus 15 s, then another replica runs the step again with the same idempotency key.",
        group: "advanced",
      }),
    concurrency: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(8)
      .meta({ title: "Sagas in flight per replica", description: "Steps one replica runs at the same time.", group: "resources" }),
    memoryMb: memoryMb(256),
    logLevel: logLevel(),
    pythonVersion: pythonVersion(),
  }),
  learn: {
    summary:
      "A database transaction cannot span services. A saga replaces it with a sequence of local steps, each committed on its own, and a compensating step for each that can undo it. The orchestrator keeps the saga's state in its own database, so a crash anywhere resumes instead of leaving the work half done.",
    useWhen: [
      "One business action changes data owned by several services (order, payment, stock)",
      "Each step can be undone by a business action: cancel, refund, release",
      "The caller can wait for the outcome asynchronously (202, then poll or get notified)",
    ],
    avoidWhen: [
      "All the data lives in one database: use one transaction",
      "A step cannot be undone and cannot be put last: a saga cannot take back an email already sent",
    ],
    pitfalls: [
      "Steps that are not idempotent: after a crash or timeout the step runs again. Participants must honour the Idempotency-Key the saga sends",
      "Undo is not rollback: between a step and its compensation other requests can see the intermediate state, and events already published stay published: undoing a create publishes item.deleted after item.created",
      "Putting an irreversible step (charging a card at a provider, sending email) anywhere but last",
      "Starting a saga from a service's request handler after its own commit is a dual write: if the service dies in between, the saga never starts. Start it first and pass it everything, or start it from an outbox message",
      "Compensations that fail: retry them, and when they keep failing alert a person. The saga then stops in failed",
    ],
    scaling:
      "Replicas share the sagas through the database: each claims one with a lease (FOR UPDATE SKIP LOCKED), so adding replicas adds throughput. The orchestrator's database writes a few rows per step; the participants usually set the limit.",
  },
} satisfies BlockManifest;

export const readModel = {
  type: "read-model",
  label: "Read model (CQRS)",
  category: "compute",
  icon: "read-model",
  defaultId: "catalog",
  technology: "Python · FastAPI · Kafka consumer · Postgres",
  description:
    "The query side of CQRS: builds its own tables from the events on a Kafka topic and serves reads from them. Each event is applied exactly once, and the tables can be rebuilt from the topic. Projections live in app/projection.py; the consumer is generated.",
  serves: ["http"],
  calls: ["sql", "kafka"],
  config: z.object({
    replicas: replicas(2),
    memoryMb: memoryMb(256),
    logLevel: logLevel(),
    pythonVersion: pythonVersion(),
  }),
  learn: {
    summary:
      "CQRS splits writes (commands) from reads (queries). The write side keeps its own model and publishes an event for every change; a read model applies those events to tables shaped for the questions readers ask. Reads never touch the write database, and each side scales and changes on its own.",
    useWhen: [
      "Reads need a shape the write model makes slow: joins across services, counts, search, dashboards",
      "Reads far outnumber writes and must scale on their own",
      "You want to add a new view of past data later: rebuild it from the event log",
    ],
    avoidWhen: [
      "One service and one database answer every query fast enough: a second model is pure cost",
      "Readers must see their own write immediately and cannot wait or poll",
    ],
    pitfalls: [
      "Eventual consistency: a read just after a write can miss it. Show the read model's lag, or poll until it catches up",
      "Events published with a dual write can be lost, and the read model then disagrees with the writer for good. Publish through the outbox",
      "Applying an event twice corrupts counters and sums. The generated consumer stores the topic offset in the same transaction as your update, so each event counts once",
      "A rebuild replays only what the topic still holds: events older than its retention are gone. Keep retention longer than the history the read model needs",
      "An event that cannot be applied is retried until it can: the replica holding its partition stops applying events, and the lag grows until you fix the projection",
    ],
    scaling:
      "Kafka splits the topic's partitions between replicas, so replicas beyond the partition count only serve queries. Reads scale with replicas and the read database; writes to it follow the event rate.",
  },
} satisfies BlockManifest;

export const MANIFESTS: BlockManifest[] = [nginx, nextjsApp, fastapiService, websocketService, sagaOrchestrator, readModel, worker, postgres, mysql, mongodb, elasticsearch, cassandra, qdrant, postgresReplica, pgbouncer, redis, rabbitmq, nats, kafka, objectStorage, externalApi];
