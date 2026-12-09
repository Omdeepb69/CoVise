import type { Op } from "@covise/core";

export interface Template {
  id: string;
  title: string;
  summary: string;
  lesson: string;
  ops: Op[];
}

const node = (id: string, type: string, x: number, y: number, config?: Record<string, unknown>): Op => ({
  op: "addNode",
  id,
  type,
  position: { x, y },
  config,
});
const edge = (from: string, to: string, config?: Record<string, unknown>): Op => ({ op: "addEdge", from, to, config });

export const TEMPLATES: Template[] = [
  {
    id: "web-api",
    title: "Web API",
    summary: "Gateway, API and Postgres with a Redis cache",
    lesson: "Request/response, connection pools and cache-aside",
    ops: [
      node("gateway", "nginx", 0, 120),
      node("api", "fastapi-service", 328, 120),
      node("db", "postgres", 656, 40),
      node("cache", "redis", 656, 200),
      edge("gateway", "api"),
      edge("api", "db"),
      edge("api", "cache"),
    ],
  },
  {
    id: "background-jobs",
    title: "Background jobs",
    summary: "API hands slow work to a worker through RabbitMQ",
    lesson: "Async processing, retries, dead-letter queues and idempotency",
    ops: [
      node("gateway", "nginx", 0, 120),
      node("api", "fastapi-service", 328, 120),
      node("db", "postgres", 656, 0),
      node("mq", "rabbitmq", 656, 160),
      node("worker", "worker", 984, 160),
      edge("gateway", "api"),
      edge("api", "db"),
      edge("api", "mq", { mode: "publish", queue: "tasks" }),
      edge("worker", "mq", { mode: "consume", queue: "tasks" }),
      edge("worker", "db"),
    ],
  },
  {
    id: "event-driven",
    title: "Event-driven",
    summary: "Orders publish events to Kafka; independent consumers react",
    lesson: "Event streams, partitions, consumer groups and replay",
    ops: [
      node("gateway", "nginx", 0, 160),
      node("orders", "fastapi-service", 328, 160),
      node("db", "postgres", 656, 40),
      node("events", "kafka", 656, 240),
      node("notifier", "worker", 984, 160, { replicas: 2 }),
      node("analytics", "worker", 984, 320),
      node("files", "object-storage", 1312, 320),
      edge("gateway", "orders"),
      edge("orders", "db"),
      edge("orders", "events", { mode: "publish", topic: "order-events", partitions: 6 }),
      edge("notifier", "events", { mode: "consume", topic: "order-events" }),
      edge("analytics", "events", { mode: "consume", topic: "order-events" }),
      edge("analytics", "files", { bucket: "reports" }),
    ],
  },
  {
    id: "full-stack",
    title: "Full-stack web app",
    summary: "Next.js pages rendered on the server from a FastAPI service",
    lesson: "Server rendering, Server Actions, and one origin for pages and API",
    ops: [
      node("gateway", "nginx", 0, 120),
      node("web", "nextjs", 328, 40),
      node("api", "fastapi-service", 656, 120),
      node("db", "postgres", 984, 120),
      edge("gateway", "web"),
      edge("gateway", "api", { path: "/api", stripPrefix: true }),
      edge("web", "api"),
      edge("api", "db"),
    ],
  },
];
