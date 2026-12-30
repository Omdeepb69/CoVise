import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSystem, type SystemModel } from "@covise/core";
import { registry } from "@covise/blocks";
import { parse as parseYaml } from "yaml";
import { generate, writeFiles } from "../src/index.js";

async function fixture(): Promise<SystemModel> {
  const parsed = parseSystem(await readFile(join(__dirname, "../../../e2e/fixtures/shop.yaml"), "utf8"));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.model;
}

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "covise-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("generate", () => {
  it("is deterministic", async () => {
    const m = await fixture();
    const a = generate(m, registry);
    const b = generate(m, registry);
    expect(a.ok).toBe(true);
    expect(a.files).toEqual(b.files);
  });

  it("recreates a container when a file it mounts changes: the file's fingerprint is in its labels", async () => {
    const labels = (m: SystemModel) => {
      const compose = parseYaml(generate(m, registry).files.find((f) => f.path === "docker-compose.yml")!.content);
      return (name: string) => compose.services[name].labels as Record<string, string>;
    };
    const m = await fixture();
    const before = labels(m);
    expect(before("gateway")["dev.covise.config"]).toMatch(/^[0-9a-f]{14}$/);
    expect(before("otel-collector")["dev.covise.config"]).toMatch(/^[0-9a-f]{14}$/);
    expect(before("api")["dev.covise.config"]).toBeUndefined();
    // The rate limit lives in nginx.conf: changing it changes the gateway's definition, and only its.
    m.nodes.gateway!.config = { ...m.nodes.gateway!.config, rateLimitRps: 2000 };
    const after = labels(m);
    expect(after("gateway")["dev.covise.config"]).not.toBe(before("gateway")["dev.covise.config"]);
    expect(after("otel-collector")["dev.covise.config"]).toBe(before("otel-collector")["dev.covise.config"]);
  });

  it("refuses to generate when the design has errors", () => {
    const parsed = parseSystem("version: 1\nnodes:\n  x: { type: nope }\n");
    if (!parsed.ok) throw new Error(parsed.error);
    const r = generate(parsed.model, registry);
    expect(r.ok).toBe(false);
    expect(r.files).toHaveLength(0);
  });

  it("wires connections into compose environment and dependencies", async () => {
    const r = generate(await fixture(), registry);
    const compose = r.files.find((f) => f.path === "docker-compose.yml")!.content;
    expect(compose).toContain("DB_URL: postgresql+asyncpg://app:${DB_PASSWORD:-app-dev-password}@db:5432/app");
    expect(compose).toContain("EVENTS_BOOTSTRAP_SERVERS: events:9092");
    expect(compose).toMatch(/api-migrate:\n\s+condition: service_completed_successfully/);
    expect(compose).toContain("--topic item-events --partitions 3");
    expect(compose).toContain("--topic item-events.dlt");
  });

  it("bounds every phase of an HTTP call by the connection's timeout, opening a connection included", () => {
    const parsed = parseSystem(`version: 1
nodes:
  api: { type: fastapi-service }
  fast: { type: external-api }
  slow: { type: external-api }
edges:
  - { from: api, to: fast, config: { timeoutMs: 800 } }
  - { from: api, to: slow, config: { timeoutMs: 30000 } }
`);
    if (!parsed.ok) throw new Error(parsed.error);
    const resources = generate(parsed.model, registry).files.find((f) => f.path === "services/api/gen/resources.py")!.content;
    // A slow network must not hold a call past timeoutMs while it connects.
    expect(resources).toContain("timeout=httpx.Timeout(0.8, connect=0.8)");
    expect(resources).toContain("timeout=httpx.Timeout(30.0, connect=2.0)");
  });

  it("generates one typed publisher per queue and a handler per consumed channel", async () => {
    const r = generate(await fixture(), registry);
    const messaging = r.files.find((f) => f.path === "services/api/gen/messaging.py")!.content;
    expect(messaging).toContain("async def publish_tasks(");
    expect(messaging).toContain("async def send_item_events(");
    expect(messaging).toContain("Consumed by: worker.");
    const handlers = r.files.find((f) => f.path === "services/worker/app/handlers.py")!;
    expect(handlers.owner).toBe("scaffold");
    expect(handlers.content).toContain("async def handle_tasks(");
    expect(handlers.content).toContain("async def handle_item_events(");
  });

  it("wraps only connections with a circuit breaker, and keeps CircuitOpen importable either way", async () => {
    const r = generate(await fixture(), registry);
    const file = (path: string) => r.files.find((f) => f.path === path)?.content;
    const resources = file("services/api/gen/resources.py")!;
    expect(resources.match(/CircuitBreakerTransport\(/g)).toHaveLength(1);
    expect(resources).toMatch(/CircuitBreakerTransport\(\s+httpx\.AsyncHTTPTransport\(retries=2\),\s+dependency="llm",\s+failure_threshold=3,\s+open_seconds=5,/);
    expect(file("services/api/gen/circuit.py")).toContain("class CircuitOpen(httpx.TransportError)");
    const routes = file("services/api/app/routes.py")!;
    const llm = routes.slice(routes.indexOf("async def call_llm"));
    expect(llm.indexOf("except CircuitOpen")).toBeGreaterThan(0);
    expect(llm.indexOf("except CircuitOpen")).toBeLessThan(llm.indexOf("except httpx.TransportError"));
    expect(file("services/worker/gen/circuit.py")).toBeUndefined(); // the worker makes no HTTP calls
  });

  it("generates a Next.js app wired to the API it calls, with user-owned pages", async () => {
    const r = generate(await fixture(), registry);
    const out = (path: string) => r.files.find((f) => f.path === path);
    expect(out("services/web/gen/server.ts")?.content).toContain('baseUrl: process.env.API_BASE_URL ?? "http://api:8000"');
    expect(out("services/web/gen/server.ts")?.content).toContain("fetchWithTimeout(5000)");
    // The gateway serves the API at /api with the prefix stripped, so the browser client uses that prefix.
    expect(out("services/web/gen/browser.ts")?.content).toContain('baseUrl: "/api"');
    expect(out("services/web/gen/telemetry.ts")?.content).toContain("propagateContextUrls: [/^http:\\/\\/api:8000(\\/|$)/]");
    expect(out("services/web/gen/next.ts")?.content).toContain('basePath: ""');
    for (const path of ["app/page.tsx", "app/actions.ts", "app/create-item.tsx", "package.json", "next.config.ts", "api/api.d.ts"]) {
      expect(out(`services/web/${path}`)?.owner, path).toBe("scaffold");
    }
    expect(out("services/web/app/actions.ts")?.content).toContain('"Idempotency-Key": key');
    expect(out("services/web/app/page.tsx")?.content).toContain('export const dynamic = "force-dynamic"');
    const pkg = JSON.parse(out("services/web/package.json")!.content) as { dependencies: Record<string, string> };
    expect(Object.values(pkg.dependencies).every((v) => /^\d+\.\d+\.\d+$/.test(v))).toBe(true);
    const compose = out("docker-compose.yml")!.content;
    expect(compose).toMatch(/\n  web:\n    build:\n      context: \.\/services\/web\n/);
    const nginx = out("infra/gateway/nginx.conf")!.content;
    expect(nginx).toContain("server web:8000 resolve");
    expect(nginx).toContain("proxy_set_header X-Forwarded-Host $http_host;");

    // Routed under a prefix, the app uses it as its base path.
    const m = await fixture();
    const route = m.edges!.find((e) => e.from === "gateway" && e.to === "web")!;
    route.config = { path: "/shop" };
    const prefixed = generate(m, registry).files;
    expect(prefixed.find((f) => f.path === "services/web/gen/next.ts")?.content).toContain('basePath: "/shop"');
    // nginx must not bounce /shop to /shop/ (Next.js redirects /shop/ back to /shop), and its redirects keep the port.
    const conf = prefixed.find((f) => f.path === "infra/gateway/nginx.conf")!.content;
    expect(conf).toContain("location = /shop {");
    expect(conf).toContain("location /shop/ {");
    expect(conf).toContain("absolute_redirect off;");
    expect(conf).not.toContain("location = /api {");
  });

  it("generates a read model: offsets stored with each update, a rebuild epoch, and item tables from item events", async () => {
    const r = generate(await fixture(), registry);
    const out = (path: string) => r.files.find((f) => f.path === path);
    const engine = out("services/catalog/gen/projection.py")!.content;
    expect(engine).toContain('"item-events": "events",');
    // The epoch and the offset are read under lock in the same transaction as the update.
    expect(engine).toContain("with_for_update(read=True)");
    expect(engine).toContain("await projection.apply(event, ctx, session)");
    expect(engine).toContain("seek_to_beginning");
    const env = out("services/catalog/migrations/env.py")!.content;
    expect(env).toContain('CREATE TABLE IF NOT EXISTS "catalog".covise_projection_offset (');
    expect(out("services/catalog/migrations/versions/0001_create_read_model.py")?.content).toContain('"item_views"');
    expect(out("services/catalog/app/projection.py")?.owner).toBe("scaffold");
    expect(out("services/catalog/app/routes.py")?.content).toContain('@router.get("/stats")');
    // The writer now publishes deletes too, through the outbox, keyed like the create.
    const routes = out("services/api/app/routes.py")!.content;
    const del = routes.slice(routes.indexOf("async def delete_item"));
    expect(del).toContain('{"type": "item.deleted", "item_id": item_id}');
    expect(del).toContain('key=str(item_id), message_id=f"item.deleted:{item_id}"');
    expect(del.indexOf("item.deleted")).toBeLessThan(del.indexOf("await session.commit()"));
  });

  it("generates a saga orchestrator: engine, state tables, and an example saga that undoes what it can", async () => {
    const r = generate(await fixture(), registry);
    const out = (path: string) => r.files.find((f) => f.path === path);
    expect(out("services/checkout/gen/saga.py")?.content).toContain("with_for_update(skip_locked=True)");
    expect(out("services/checkout/gen/saga.py")?.content).toContain("sagas.c.lease_token == token");
    expect(out("services/checkout/gen/saga.py")?.content).toContain("STEP_TIMEOUT_SECONDS = 5\n");
    expect(out("services/checkout/gen/main.py")?.content).toContain("register(*SAGAS)");
    const env = out("services/checkout/migrations/env.py")!.content;
    expect(env).toContain('CREATE TABLE IF NOT EXISTS "checkout".covise_saga (');
    expect(env).toContain('"covise_saga_event"');
    // No items scaffold in an orchestrator.
    expect(out("services/checkout/app/routes.py")).toBeUndefined();
    expect(out("services/checkout/migrations/versions/0001_create_items.py")).toBeUndefined();
    const sagas = out("services/checkout/app/sagas.py")!;
    expect(sagas.owner).toBe("scaffold");
    // Undoable steps first, third parties last, in the order the diagram connects them.
    const order = ["create_api_item", "notify_llm", "notify_flaky"].map((s) => sagas.content.indexOf(`Step("${s}"`));
    expect(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1]!))).toBe(true);
    expect(sagas.content).toContain('Step("create_api_item", create_api_item, compensate=delete_api_item)');
    // The participant can be undone: its scaffold gains a DELETE that also clears the cache.
    const routes = out("services/api/app/routes.py")!.content;
    expect(routes).toContain('@router.delete("/items/{item_id}"');
    expect(routes.slice(routes.indexOf("async def delete_item"))).toContain("await cache.delete(");
  });

  it("claims idempotency keys in the route's own session, only when the option is on", async () => {
    const file = (r: ReturnType<typeof generate>, path: string) => r.files.find((f) => f.path === path)?.content;
    const on = generate(await fixture(), registry);
    expect(file(on, "services/api/gen/deps.py")).toContain("await claim(session, request)");
    expect(file(on, "services/api/gen/main.py")).toContain("app.add_middleware(IdempotencyMiddleware)");
    const main = file(on, "services/api/gen/main.py")!;
    expect(main.indexOf("IdempotencyMiddleware)")).toBeLessThan(main.indexOf("add_middleware(RequestContextMiddleware)"));
    expect(file(on, "services/api/migrations/env.py")).toContain('CREATE TABLE IF NOT EXISTS "api".covise_idempotency');

    const m = await fixture();
    delete m.nodes.api!.config!.idempotencyKeys;
    const off = generate(m, registry);
    expect(file(off, "services/api/gen/idempotency.py")).toBeUndefined();
    expect(file(off, "services/api/gen/deps.py")).not.toContain("claim");
    expect(file(off, "services/api/migrations/env.py")).not.toContain("covise_idempotency (");
  });

  it("stages outbox publishes in the caller's transaction and starts a relay", async () => {
    const outbox = generate(await fixture(), registry);
    const file = (r: typeof outbox, path: string) => r.files.find((f) => f.path === path)?.content;
    expect(file(outbox, "services/api/gen/messaging.py")).toContain("session: AsyncSession,");
    expect(file(outbox, "services/api/gen/outbox.py")).toContain("with_for_update(skip_locked=True)");
    expect(file(outbox, "services/api/migrations/env.py")).toContain("covise_outbox");
    expect(file(outbox, "services/api/gen/main.py")).toContain("relay.start()");
    const route = file(outbox, "services/api/app/routes.py")!;
    expect(route.indexOf("await publish_tasks(event, session=session")).toBeLessThan(route.indexOf("await session.commit()"));

    const m = await fixture();
    for (const e of m.edges ?? []) if (e.config && "delivery" in e.config) delete e.config.delivery;
    const direct = generate(m, registry);
    expect(file(direct, "services/api/gen/outbox.py")).toBeUndefined();
    expect(file(direct, "services/api/migrations/env.py")).not.toContain("covise_outbox (");
    expect(file(direct, "services/api/app/routes.py")).toContain("Dual write");
  });
});

describe("writeFiles", () => {
  it("never overwrites user files and leaves gen files alone on a second run", async () => {
    const m = await fixture();
    const files = generate(m, registry).files;
    await writeFiles(dir, files);
    const routes = join(dir, "services/api/app/routes.py");
    await writeFile(routes, "# mine\n");
    const second = await writeFiles(dir, files);
    expect(await readFile(routes, "utf8")).toBe("# mine\n");
    expect(second.written).toEqual([]);
    expect(second.conflicts).toEqual([]);
  });

  it("never starts a second migration history next to existing migrations, even without the manifest", async () => {
    const files = generate(await fixture(), registry).files;
    // A project copied without .covise/: its own first migration, under another name.
    const versions = join(dir, "services/api/migrations/versions");
    await mkdir(versions, { recursive: true });
    await writeFile(join(versions, "0001_create_links.py"), 'revision = "0001"\n');
    const report = await writeFiles(dir, files);
    expect(report.declined).toContain("services/api/migrations/versions/0001_create_items.py");
    expect(existsSync(join(versions, "0001_create_items.py"))).toBe(false);
  });

  it("does not bring back a user file the user deleted, unless its whole folder is gone", async () => {
    const files = generate(await fixture(), registry).files;
    await writeFiles(dir, files);
    const migration = join(dir, "services/api/migrations/versions/0001_create_items.py");
    await rm(migration);
    const second = await writeFiles(dir, files);
    expect(second.declined).toContain("services/api/migrations/versions/0001_create_items.py");
    expect(existsSync(migration)).toBe(false);

    await rm(join(dir, "services/api"), { recursive: true });
    const third = await writeFiles(dir, files);
    expect(third.created).toContain("services/api/migrations/versions/0001_create_items.py");
    expect(existsSync(migration)).toBe(true);
  });

  it("detects hand edits to generated files instead of overwriting them", async () => {
    const files = generate(await fixture(), registry).files;
    await writeFiles(dir, files);
    const settings = join(dir, "services/api/gen/settings.py");
    await writeFile(settings, "# hacked\n");
    const changed = files.map((f) => (f.path === "services/api/gen/settings.py" ? { ...f, content: `${f.content}# v2\n` } : f));
    const report = await writeFiles(dir, changed);
    expect(report.conflicts.map((c) => c.path)).toEqual(["services/api/gen/settings.py"]);
    expect(await readFile(settings, "utf8")).toBe("# hacked\n");
    const forced = await writeFiles(dir, changed, { force: true });
    expect(forced.written).toContain("services/api/gen/settings.py");
  });

  it("removes generated files that are no longer produced", async () => {
    const files = generate(await fixture(), registry).files;
    await writeFiles(dir, files);
    const report = await writeFiles(dir, files.filter((f) => f.path !== "infra/files/s3.json"));
    expect(report.removed).toEqual(["infra/files/s3.json"]);
  });

  it("puts PgBouncer between services and Postgres: clients use its address with the database's credentials", () => {
    const m = parseSystem(`version: 1
name: pooled
nodes:
  api: { type: fastapi-service, config: { replicas: 2 } }
  db: { type: pgbouncer, config: { poolSize: 8, poolMode: transaction } }
  pg: { type: postgres, config: { user: shop, password: "s3cret-pass", database: orders } }
edges:
  - { from: api, to: db }
  - { from: db, to: pg }
layout: {}
`);
    if (!m.ok) throw new Error(m.error);
    const out = generate(m.model, registry);
    expect(out.ok).toBe(true);
    const compose = parseYaml(out.files.find((f) => f.path === "docker-compose.yml")!.content);
    expect(compose.services.api.environment.DB_URL).toBe("postgresql+asyncpg://shop:${PG_PASSWORD:-s3cret-pass}@db:6432/orders");
    expect(compose.services.api.depends_on.db).toEqual({ condition: "service_healthy" });
    expect(compose.services.db.image).toMatch(/^edoburu\/pgbouncer:v1\.24/);
    expect(compose.services.db.depends_on).toEqual({ pg: { condition: "service_healthy" } });
    // The config is mounted, so a changed setting recreates the container.
    expect(compose.services.db.labels["dev.covise.config"]).toMatch(/^[0-9a-f]{14}$/);
    const ini = out.files.find((f) => f.path === "infra/db/pgbouncer.ini")!.content;
    expect(ini).toContain("* = host=pg port=5432");
    expect(ini).toContain("pool_mode = transaction");
    expect(ini).toContain("default_pool_size = 8");
    // The password list is written at start from the database's password variable, never to disk here.
    expect(out.files.some((f) => f.path === "infra/db/userlist.txt")).toBe(false);
    expect(compose.services.db.environment).toEqual({ PGB_USER: "shop", PGB_PASSWORD: "${PG_PASSWORD:-s3cret-pass}" });
    expect(compose.services.db.entrypoint[2]).toContain("> /tmp/userlist.txt && exec /usr/bin/pgbouncer");
    expect(ini).toContain("auth_file = /tmp/userlist.txt");
  });

  it("streams a read replica from its primary, and never migrates it", () => {
    const m = parseSystem(`version: 1
name: replicated
nodes:
  api: { type: fastapi-service }
  db: { type: postgres, config: { user: shop, password: "s3cret-pass", database: orders, maxConnections: 150 } }
  replica: { type: postgres-replica, config: { delaySeconds: 3 } }
edges:
  - { from: api, to: db }
  - { from: api, to: replica }
  - { from: replica, to: db }
layout: {}
`);
    if (!m.ok) throw new Error(m.error);
    const out = generate(m.model, registry);
    expect(out.ok).toBe(true);
    const compose = parseYaml(out.files.find((f) => f.path === "docker-compose.yml")!.content);
    expect(compose.services.api.environment.REPLICA_URL).toBe("postgresql+asyncpg://shop:${DB_PASSWORD:-s3cret-pass}@replica:5432/orders");
    // Migrations run against the primary only.
    expect(compose.services["api-migrate"].environment.DB_URL).toContain("@db:5432/");
    expect(compose.services.api.depends_on["api-migrate"]).toBeDefined();
    // The primary lets replicas stream, through a mounted pg_hba.conf.
    expect(compose.services.db.command).toEqual(expect.arrayContaining(["hba_file=/etc/postgresql/pg_hba.conf"]));
    expect(out.files.find((f) => f.path === "infra/db/pg_hba.conf")!.content).toMatch(/host\s+replication\s+all\s+all\s+scram-sha-256/);
    const replica = compose.services.replica;
    expect(replica.user).toBe("postgres");
    expect(replica.depends_on).toEqual({ db: { condition: "service_healthy" } });
    const script = replica.entrypoint[2] as string;
    expect(script).toContain("pg_basebackup -h db -U shop");
    expect(script).toContain("max_connections=150");
    expect(script).toContain("recovery_min_apply_delay=3s");
    // $$ survives as a literal $ in compose.
    expect(script).toContain('"$$PGDATA/PG_VERSION"');
    // Without a replica, the primary is unchanged.
    const plain = parseSystem(`version: 1\nname: p\nnodes:\n  api: { type: fastapi-service }\n  db: { type: postgres }\nedges:\n  - { from: api, to: db }\nlayout: {}\n`);
    if (!plain.ok) throw new Error(plain.error);
    expect(generate(plain.model, registry).files.some((f) => f.path.endsWith("pg_hba.conf"))).toBe(false);
  });

  it("generates MySQL with its own driver, and keeps services that use PostgreSQL on asyncpg", () => {
    const m = parseSystem(`version: 1
name: two
nodes:
  api: { type: fastapi-service }
  billing: { type: fastapi-service }
  db: { type: mysql, config: { maxConnections: 300, bufferPoolMb: 256 } }
  pg: { type: postgres }
edges:
  - { from: api, to: db }
  - { from: billing, to: pg }
layout: {}
`);
    if (!m.ok) throw new Error(m.error);
    const out = generate(m.model, registry);
    expect(out.ok).toBe(true);
    const compose = parseYaml(out.files.find((f) => f.path === "docker-compose.yml")!.content);
    expect(compose.services.api.environment.DB_URL).toBe("mysql+aiomysql://app:${DB_PASSWORD:-app-dev-password}@db:3306/app?charset=utf8mb4");
    expect(compose.services.db.image).toBe("mysql:8.4");
    expect(compose.services.db.command).toEqual(expect.arrayContaining(["--max-connections=300", "--innodb-buffer-pool-size=256M"]));
    expect(out.files.find((f) => f.path === "infra/db/init.sql")!.content).toContain("GRANT ALL PRIVILEGES ON *.* TO 'app'@'%'");
    const reqs = (id: string) => out.files.find((f) => f.path === `services/${id}/gen/requirements.txt`)!.content;
    expect(reqs("api")).toContain("aiomysql");
    expect(reqs("api")).not.toContain("asyncpg");
    expect(reqs("billing")).toContain("asyncpg");
    expect(reqs("billing")).not.toContain("aiomysql");
    // Migrations create the service's schema quoted the way its database quotes names.
    expect(out.files.find((f) => f.path === "services/api/migrations/env.py")!.content).toContain("identifier_preparer.quote_schema(SCHEMA)");
  });

  it("connects services and workers to MongoDB: their own database, a typed dependency, traced queries", () => {
    const m = parseSystem(`version: 1
name: docs
nodes:
  api: { type: fastapi-service }
  docs: { type: mongodb, config: { user: root, password: "s3cret-pass" } }
edges:
  - { from: api, to: docs, config: { poolSize: 40 } }
layout: {}
`);
    if (!m.ok) throw new Error(m.error);
    const out = generate(m.model, registry);
    expect(out.ok).toBe(true);
    const file = (path: string) => out.files.find((f) => f.path === path)!.content;
    const compose = parseYaml(file("docker-compose.yml"));
    expect(compose.services.api.environment.DOCS_URL).toBe("mongodb://root:${DOCS_PASSWORD:-s3cret-pass}@docs:27017/?authSource=admin");
    expect(compose.services.docs.image).toBe("mongo:8.0");
    expect(file("services/api/gen/deps.py")).toContain("DocsDb = Annotated[AsyncDatabase[dict[str, Any]], Depends(lambda: resources.docs)]");
    const resources = file("services/api/gen/resources.py");
    expect(resources).toContain("maxPoolSize=40");
    expect(resources).toContain('get_database("api")');
    expect(file("services/api/gen/requirements.txt")).toContain("pymongo>=4.13");
    expect(file("services/api/gen/telemetry.py")).toContain("PymongoInstrumentor().instrument(tracer_provider=provider)");
  });

  it("generates a WebSocket service: upgrade on the gateway, rooms fanned out through Redis, sockets counted", () => {
    const m = parseSystem(`version: 1
name: chat
nodes:
  gateway: { type: nginx }
  realtime: { type: websocket-service }
  cache: { type: redis, config: {} }
edges:
  - { from: gateway, to: realtime, config: { path: /live, idleTimeoutSeconds: 120 } }
  - { from: realtime, to: cache, config: { keyPrefix: "chat:" } }
layout: {}
`);
    if (!m.ok) throw new Error(m.error);
    const out = generate(m.model, registry);
    expect(out.ok).toBe(true);
    const file = (path: string) => out.files.find((f) => f.path === path)!.content;
    const conf = file("infra/gateway/nginx.conf");
    expect(conf).toContain("map $http_upgrade $connection_upgrade");
    expect(conf).toContain("worker_shutdown_timeout 5s;");
    const location = conf.slice(conf.indexOf("location /live/ {"), conf.indexOf("}", conf.indexOf("location /live/ {")));
    expect(location).toContain("otel_trace off;");
    expect(location).toContain("proxy_set_header Connection $connection_upgrade;");
    expect(location).toContain("proxy_read_timeout 120s;");
    expect(location).toContain("proxy_set_header X-Covise-Caller gateway;");
    expect(location).not.toContain("proxy_cache");
    const realtime = file("services/realtime/gen/realtime.py");
    expect(realtime).toContain('CHANNEL_PREFIX = "chat:realtime:room:"');
    expect(realtime).toContain("await resources.cache.publish(CHANNEL_PREFIX + room, data)");
    expect(file("services/realtime/app/routes.py")).toContain('@router.websocket("/live/{room}")');
    const main = file("services/realtime/gen/main.py");
    expect(main.indexOf("await hub.stop()")).toBeLessThan(main.indexOf("await resources.stop()"));
    const telemetry = file("services/realtime/gen/telemetry.py");
    expect(telemetry).toContain('excluded_urls="/healthz,/readyz,^wss?://"');
    expect(telemetry).toContain('"covise.websocket.connections"');
    const collector = parseYaml(file("infra/otel-collector/config.yaml"));
    expect(collector.service.pipelines["metrics/services"].receivers).toEqual(["otlp"]);
  });

  it("leaves a system without WebSockets as it was: no upgrade map, no services metrics pipeline", () => {
    const m = parseSystem(`version: 1
name: plain
nodes:
  gateway: { type: nginx }
  api: { type: fastapi-service }
edges:
  - { from: gateway, to: api }
layout: {}
`);
    if (!m.ok) throw new Error(m.error);
    const out = generate(m.model, registry);
    const file = (path: string) => out.files.find((f) => f.path === path)!.content;
    expect(file("infra/gateway/nginx.conf")).not.toContain("upgrade");
    expect(file("infra/gateway/nginx.conf")).not.toContain("worker_shutdown_timeout");
    expect(parseYaml(file("infra/otel-collector/config.yaml")).service.pipelines["metrics/services"]).toBeUndefined();
    expect(file("services/api/gen/telemetry.py")).not.toContain("MeterProvider");
  });

  it("generates NATS: JetStream streams, a durable consumer shared by the worker's replicas, the backlog scraped", () => {
    const m = parseSystem(`version: 1
name: jobs
nodes:
  api: { type: fastapi-service }
  bus: { type: nats, config: { maxAgeHours: 2, maxMbPerStream: 64 } }
  worker: { type: worker, config: { replicas: 2 } }
edges:
  - { from: api, to: bus, config: { subject: orders.created } }
  - { from: worker, to: bus, config: { mode: consume, subject: orders.created, prefetch: 25, maxRetries: 4 } }
layout: {}
`);
    if (!m.ok) throw new Error(m.error);
    const out = generate(m.model, registry);
    expect(out.ok).toBe(true);
    const file = (path: string) => out.files.find((f) => f.path === path)!.content;
    const compose = parseYaml(file("docker-compose.yml"));
    expect(compose.services.bus.command).toEqual(["--name", "bus", "-js", "-sd", "/data", "-m", "8222"]);
    expect(compose.services["bus-exporter"].labels["dev.covise.role"]).toBe("exporter");
    expect(compose.services.api.environment.BUS_URL).toBe("nats://bus:4222");
    const resources = file("services/api/gen/resources.py");
    expect(resources).toContain('await declare_stream(self._bus_js, "orders.created", max_age_s=7200, max_bytes=67108864)');
    expect(file("services/api/gen/messaging.py")).toContain('resources.bus_js, "orders.created", payload, peer="bus", message_id=message_id');
    expect(file("services/api/gen/requirements.txt")).toContain("nats-py>=2.10");
    const main = file("services/worker/gen/main.py");
    expect(main).toContain('durable="worker"');
    expect(main).toContain("prefetch=25");
    expect(main).toContain("max_retries=4");
    expect(file("services/worker/gen/consumers.py")).toContain("await message.nak(delay=delay)");
    const collector = parseYaml(file("infra/otel-collector/config.yaml"));
    const scrape = collector.receivers["prometheus/bus"].config.scrape_configs[0];
    expect(scrape.static_configs[0].targets).toEqual(["bus-exporter:7777"]);
    expect(file("services/api/gen/deps.py")).not.toContain("import");
  });

  it("connects services to Elasticsearch, Cassandra and Qdrant: typed dependencies, own keyspace, traced calls", () => {
    const m = parseSystem(`version: 1
name: drawings
nodes:
  api: { type: fastapi-service }
  worker: { type: worker }
  search: { type: elasticsearch, config: { heapMb: 768, memoryMb: 1536 } }
  strokes: { type: cassandra }
  vectors: { type: qdrant }
edges:
  - { from: api, to: search, config: { connections: 25 } }
  - { from: api, to: strokes, config: { consistency: QUORUM } }
  - { from: api, to: vectors }
  - { from: worker, to: strokes }
layout: {}
`);
    if (!m.ok) throw new Error(m.error);
    const out = generate(m.model, registry);
    expect(out.ok).toBe(true);
    const file = (path: string) => out.files.find((f) => f.path === path)!.content;
    const compose = parseYaml(file("docker-compose.yml"));
    expect(compose.services.api.environment).toMatchObject({ SEARCH_URL: "http://search:9200", STROKES_HOSTS: "strokes", VECTORS_URL: "http://vectors:6333" });
    expect(compose.services.api.depends_on).toMatchObject({ search: { condition: "service_healthy" }, strokes: { condition: "service_healthy" }, vectors: { condition: "service_healthy" } });
    expect(compose.services.search.image).toBe("elasticsearch:9.6.0");
    expect(compose.services.search.environment.ES_JAVA_OPTS).toBe("-Xms768m -Xmx768m");
    expect(compose.services.search.environment["cluster.routing.allocation.disk.threshold_enabled"]).toBe("false");
    expect(compose.services.strokes.environment).toMatchObject({ MAX_HEAP_SIZE: "512M", HEAP_NEWSIZE: "128M" });
    expect(compose.services.vectors.healthcheck.test.join(" ")).toContain("/dev/tcp/127.0.0.1/6333");

    const deps = file("services/api/gen/deps.py");
    expect(deps).toContain("SearchElastic = Annotated[AsyncElasticsearch, Depends(lambda: resources.search)]");
    expect(deps).toContain("StrokesCql = Annotated[CqlSession, Depends(lambda: resources.strokes)]");
    expect(deps).toContain("VectorsQdrant = Annotated[AsyncQdrantClient, Depends(lambda: resources.vectors)]");
    const resources = file("services/api/gen/resources.py");
    expect(resources).toContain("connections_per_node=25");
    expect(resources).toContain('keyspace="api"');
    expect(resources).toContain('consistency="QUORUM"');
    expect(resources).toContain('register_peer(settings.vectors_url, "vectors", system="qdrant")');
    expect(file("services/worker/gen/resources.py")).toContain('keyspace="worker"');
    expect(file("services/worker/gen/resources.py")).toContain('consistency="LOCAL_QUORUM"');
    expect(file("services/api/gen/cql.py")).toContain('"db.system.name": "cassandra"');
    const reqs = file("services/api/gen/requirements.txt");
    for (const r of ["elasticsearch[async]>=9.1", "cassandra-driver>=3.29", "qdrant-client>=1.15", "opentelemetry-instrumentation-httpx"]) expect(reqs).toContain(r);
    const telemetry = file("services/api/gen/telemetry.py");
    expect(telemetry).toContain("HTTPXClientInstrumentor().instrument(");
    expect(telemetry).toContain('span.set_attribute("db.system.name", system)');

    const collector = parseYaml(file("infra/otel-collector/config.yaml"));
    expect(collector.receivers["elasticsearch/search"].endpoint).toBe("http://search:9200");
    expect(collector.receivers["prometheus/vectors"].config.scrape_configs[0].static_configs[0].targets).toEqual(["vectors:6333"]);
  });

  it("appends a stub handler when a new consume edge is drawn", async () => {
    const m = await fixture();
    await writeFiles(dir, generate(m, registry).files);
    m.edges.push({ from: "worker", to: "mq", config: { mode: "consume", queue: "emails" } });
    m.edges.push({ from: "api", to: "mq", config: { queue: "emails" } });
    const report = await writeFiles(dir, generate(m, registry).files);
    expect(report.appended).toContain("services/worker/app/handlers.py");
    const handlers = await readFile(join(dir, "services/worker/app/handlers.py"), "utf8");
    expect(handlers).toContain("async def handle_emails(");
    expect(handlers.match(/async def handle_tasks\(/g)).toHaveLength(1);
  });
});

describe("authentication", () => {
  const model = (api: string, extra = "") => {
    const parsed = parseSystem(`version: 1
name: shop
nodes:
  gateway: { type: nginx, config: { cacheEnabled: true } }
  api: { type: fastapi-service, config: { ${api} } }
  billing: { type: fastapi-service, config: { auth: jwt-secret } }
  partner: { type: external-api }
  db: { type: postgres }
edges:
  - { from: gateway, to: api }
  - { from: api, to: db }
  - { from: api, to: billing }
  - { from: api, to: partner }
${extra}
layout: {}
`);
    if (!parsed.ok) throw new Error(parsed.error);
    return generate(parsed.model, registry);
  };
  const fileOf = (out: ReturnType<typeof generate>, path: string) => out.files.find((f) => f.path === path)?.content;

  it("generates nothing for auth while it is off, so existing designs do not change", () => {
    const out = model("auth: none");
    expect(fileOf(out, "services/api/gen/auth.py")).toBeUndefined();
    expect(fileOf(out, "services/api/gen/deps.py")).not.toContain("CurrentUser");
    expect(fileOf(out, "services/api/gen/requirements.txt")).not.toContain("pyjwt");
  });

  it("checks tokens signed with JWT_SECRET: one secret for the system, set in .env, at least 32 characters", () => {
    const out = model("auth: jwt-secret, rolesClaim: realm_access.roles, audience: shop, tokenMinutes: 15");
    const auth = fileOf(out, "services/api/gen/auth.py")!;
    expect(auth).toContain('ALGORITHMS = ["HS256"]');
    expect(auth).toContain("def create_token(");
    expect(auth).toContain('options={"require": ["exp", "sub"], "verify_aud": bool(settings.jwt_audience)}');
    expect(auth).toContain("if len(settings.jwt_secret) < 32:");
    expect(fileOf(out, "services/api/gen/deps.py")).toContain("from gen.auth import CurrentUser, OptionalUser, User, require_role");
    expect(fileOf(out, "services/api/gen/requirements.txt")).toContain("pyjwt>=2.10,<3");
    const compose = parseYaml(fileOf(out, "docker-compose.yml")!);
    expect(compose.services.api.environment).toMatchObject({
      JWT_SECRET: "${JWT_SECRET:-covise-dev-jwt-secret-change-me-before-sharing}",
      JWT_TOKEN_MINUTES: "15",
      JWT_AUDIENCE: "shop",
      JWT_ROLES_CLAIM: "realm_access.roles",
    });
    // Both services read the same variable, so a token from one is accepted by the other.
    expect(compose.services.billing.environment.JWT_SECRET).toBe(compose.services.api.environment.JWT_SECRET);
    expect(fileOf(out, ".env.example")).toContain("# JWT_SECRET=");
  });

  it("checks an identity provider's tokens against its public keys, with a fixed list of algorithms", () => {
    const out = model("auth: jwt-jwks, jwksUrl: 'https://id.example.com/certs', issuer: 'https://id.example.com'");
    const auth = fileOf(out, "services/api/gen/auth.py")!;
    expect(auth).toContain('ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "ES256", "ES384"]');
    expect(auth).toContain("asyncio.to_thread(_jwks.get_signing_key_from_jwt, token)");
    expect(auth).not.toContain("create_token");
    expect(fileOf(out, "services/api/gen/requirements.txt")).toContain("pyjwt[crypto]>=2.10,<3");
    const env = parseYaml(fileOf(out, "docker-compose.yml")!).services.api.environment;
    expect(env.JWT_JWKS_URL).toBe("https://id.example.com/certs");
    expect(env.JWT_SECRET).toBeUndefined();
  });

  it("writes the exported names one a line once they no longer fit on a line", () => {
    const deps = (services: string[]) => {
      const parsed = parseSystem(`version: 1
name: shop
nodes:
  gateway: { type: nginx }
  api: { type: fastapi-service, config: { auth: jwt-secret } }
${services.map((s) => `  ${s}: { type: fastapi-service }`).join("\n")}
edges:
  - { from: gateway, to: api }
${services.map((s) => `  - { from: api, to: ${s} }`).join("\n")}
layout: {}
`);
      if (!parsed.ok) throw new Error(parsed.error);
      const text = fileOf(generate(parsed.model, registry), "services/api/gen/deps.py")!;
      const names = /__all__ = \[([^\]]*)\]/.exec(text)![1]!;
      return { lines: names.trim().split("\n").length, count: names.match(/"\w+"/g)!.length, widest: Math.max(...text.split("\n").map((l) => l.length)) };
    };
    expect(deps(["billing"])).toMatchObject({ lines: 1, count: 5 });
    const long = deps(["customer-notifications", "warehouse-inventory", "delivery-tracking"]);
    expect(long).toMatchObject({ lines: 7, count: 7 });
    expect(long.widest).toBeLessThanOrEqual(120);
  });

  it("passes the caller's token to internal services that check tokens, never to a third party", () => {
    const resources = fileOf(model("auth: jwt-secret"), "services/api/gen/resources.py")!;
    expect(resources).toMatch(/base_url=settings\.billing_base_url,[\s\S]*?event_hooks=\{"request": \[_propagate_request_id, _forward_authorization\]\}/);
    expect(resources).not.toMatch(/base_url=settings\.partner_base_url,[\s\S]*?_forward_authorization[\s\S]*?register_peer\(settings\.partner_base_url/);
    expect(fileOf(model("auth: jwt-secret"), "services/api/gen/middleware.py")).toContain("def current_authorization()");
  });

  it("keeps idempotency keys per user, and the edge cache away from logged-in requests", () => {
    const out = model("auth: jwt-secret, idempotencyKeys: true");
    expect(fileOf(out, "services/api/gen/idempotency.py")).toContain("key = await _per_user(scope, key)");
    expect(fileOf(out, "infra/gateway/nginx.conf")).toContain("proxy_no_cache $http_authorization;");
  });

  it("turns the API docs off, and hardens the containers of generated code", () => {
    const out = model("apiDocs: false");
    expect(fileOf(out, "services/api/gen/main.py")).toContain("docs_url=None");
    const compose = parseYaml(fileOf(out, "docker-compose.yml")!);
    for (const name of ["api", "api-migrate"]) {
      expect(compose.services[name]).toMatchObject({ read_only: true, tmpfs: ["/tmp"], cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"] });
    }
    // Databases and the gateway need their privileges: left alone.
    expect(compose.services.db.cap_drop).toBeUndefined();
  });
});
