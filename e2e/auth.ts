/**
 * Authentication end to end. api checks tokens it issues itself (jwt-secret), passes them on to
 * billing, and keeps idempotency keys per user; reports checks RS256 tokens against the public
 * keys a stand-in identity provider (keys) publishes. .env overrides JWT_SECRET and the database
 * password, and the generated containers run read-only without capabilities.
 * Run with: npm run e2e:auth
 */
import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PORT = 18190;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "e2e-secret-from-dot-env-0123456789abcdef";
// Shaped like `openssl rand -hex 32`, the generator the docs recommend.
const DB_PASSWORD = "9f2c4e6a8b0d1f3e5a7c9e1b3d5f7a9c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d0f";
const DEV_SECRET = "covise-dev-jwt-secret-change-me-before-sharing";

const root = mkdtempSync(join(tmpdir(), "covise-auth-"));
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sh = (args: string[]) => spawnSync("docker", ["compose", ...args], { cwd: root, encoding: "utf8" });
const fails: string[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  log(ok ? "ok  " : "FAIL", name, ok ? "" : detail);
  if (!ok) fails.push(name);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Tokens made here, as an attacker or another issuer would.
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
function hs256(claims: Record<string, unknown>, secret: string, header: Record<string, unknown> = {}): string {
  const unsigned = `${b64({ alg: "HS256", typ: "JWT", ...header })}.${b64(claims)}`;
  return `${unsigned}.${createHmac("sha256", secret).update(unsigned).digest("base64url")}`;
}
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
function rs256(claims: Record<string, unknown>, key = privateKey, kid = "k1"): string {
  const unsigned = `${b64({ alg: "RS256", typ: "JWT", kid })}.${b64(claims)}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key, "base64url")}`;
}
const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] };

async function req(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: r.status, json, headers: r.headers };
}

writeFileSync(
  join(root, "system.yaml"),
  `version: 1
name: authdemo-e2e
nodes:
  gateway:
    type: nginx
    config: { hostPort: ${PORT}, cacheEnabled: true, rateLimitRps: 2000, rateLimitBurst: 2000 }
  api:
    type: fastapi-service
    config: { auth: jwt-secret, idempotencyKeys: true, replicas: 2 }
  billing:
    type: fastapi-service
    config: { auth: jwt-secret, replicas: 1 }
  reports:
    type: fastapi-service
    config: { auth: jwt-jwks, jwksUrl: "http://keys:8000/jwks", audience: reports, apiDocs: false, replicas: 1 }
  keys:
    type: fastapi-service
    config: { replicas: 1 }
  db:
    type: postgres
edges:
  - { from: gateway, to: api }
  - { from: gateway, to: reports, config: { path: /reports, stripPrefix: true } }
  - { from: gateway, to: keys, config: { path: /keys, stripPrefix: true } }
  - { from: api, to: db }
  - { from: api, to: billing }
layout: {}
`,
);
writeFileSync(join(root, ".env"), `JWT_SECRET=${SECRET}\nDB_PASSWORD=${DB_PASSWORD}\n`);

const client = new Client({ name: "auth", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("packages/mcp/dist/covise-mcp.mjs"), "--root", root], stderr: "ignore" }));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 1_800_000 })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content[0]?.text ?? "";
  if (r.isError) throw new Error(`${name}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

try {
  const lint = (await call("lint")) as { code: string; severity: string }[];
  check("the design has no errors", !lint.some((d) => d.severity === "error"), JSON.stringify(lint));
  await call("generate");
  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  check("services read JWT_SECRET from .env, with a development fallback", compose.includes(`JWT_SECRET: \${JWT_SECRET:-${DEV_SECRET}}`));
  check(".env.example lists the variables to set", readFileSync(join(root, ".env.example"), "utf8").includes("# JWT_SECRET="));

  writeFileSync(
    join(root, "services/api/app/routes.py"),
    `import uuid
from typing import Annotated

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel
from sqlalchemy import text

from gen.auth import create_token
from gen.deps import BillingClient, CurrentUser, DbSession, OptionalUser, User, require_role

router = APIRouter()
AdminUser = Annotated[User, require_role("admin")]


class LoginIn(BaseModel):
    user: str
    password: str


# Anyone may try to log in.
# covise: public
@router.post("/login")
async def login(body: LoginIn) -> dict[str, str]:
    if body.password != "letmein":
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "wrong user or password")
    return {"token": create_token(body.user, roles=["admin"] if body.user == "ada" else [])}


@router.get("/me")
async def me(user: CurrentUser) -> dict[str, object]:
    return {"id": user.id, "roles": sorted(user.roles)}


@router.get("/maybe")
async def maybe(user: OptionalUser) -> dict[str, object]:
    return {"id": user.id if user else None}


@router.delete("/admin/thing")
async def admin_thing(user: AdminUser) -> dict[str, str]:
    return {"deleted_by": user.id}


@router.get("/billing/whoami")
async def billing_whoami(user: CurrentUser, billing: BillingClient) -> dict[str, object]:
    r = await billing.get("/whoami")
    return {"status": r.status_code, "body": r.json()}


@router.post("/notes", status_code=status.HTTP_201_CREATED)
async def add_note(user: CurrentUser, session: DbSession) -> dict[str, str]:
    await session.execute(text("SELECT 1"))
    await session.commit()
    return {"by": user.id, "note": uuid.uuid4().hex}
`,
  );
  writeFileSync(
    join(root, "services/billing/app/routes.py"),
    `from fastapi import APIRouter

from gen.deps import CurrentUser

router = APIRouter()


@router.get("/whoami")
async def whoami(user: CurrentUser) -> dict[str, str]:
    return {"id": user.id}
`,
  );
  writeFileSync(
    join(root, "services/reports/app/routes.py"),
    `from fastapi import APIRouter

from gen.deps import CurrentUser

router = APIRouter()


@router.get("/me")
async def me(user: CurrentUser) -> dict[str, str]:
    return {"id": user.id}


@router.post("/ping")
async def ping() -> dict[str, str]:
    return {"pong": "anyone"}
`,
  );
  writeFileSync(
    join(root, "services/keys/app/routes.py"),
    `from typing import Any

from fastapi import APIRouter

router = APIRouter()

JWKS: dict[str, Any] = ${JSON.stringify(jwks)}


@router.get("/jwks")
async def keys() -> dict[str, Any]:
    return JWKS
`,
  );

  const analysis = (await call("analyze_code", { facts: false })) as { findings: { code: string; node: string; message: string }[] };
  const open = analysis.findings.filter((f) => f.code === "code-open-write-route");
  check(
    "the code check finds the one write route without a login, and not /login marked public",
    open.length === 1 && open[0]!.node === "reports" && open[0]!.message.startsWith("POST /ping"),
    JSON.stringify(analysis.findings),
  );

  let run = (await call("run")) as { phase: string; message?: string };
  for (let i = 0; i < 120 && run.phase === "starting"; i++) {
    await wait(5000);
    run = (await call("status")) as { phase: string; message?: string };
  }
  check("the system runs, with the database password from .env", run.phase === "running", JSON.stringify(run).slice(0, 1500));
  if (run.phase !== "running") throw new Error("not running");

  // Logging in, and what a token gets you.
  const anon = await req("GET", "/me");
  check("no token: 401 with WWW-Authenticate: Bearer", anon.status === 401 && anon.headers.get("www-authenticate") === "Bearer", `${anon.status} ${JSON.stringify(anon.json)}`);
  check("wrong password: 401", (await req("POST", "/login", undefined, { user: "ada", password: "nope" })).status === 401);
  const ada = (await req("POST", "/login", undefined, { user: "ada", password: "letmein" })).json.token as string;
  const bob = (await req("POST", "/login", undefined, { user: "bob", password: "letmein" })).json.token as string;
  const meAda = await req("GET", "/me", ada);
  check("a token from /login identifies the user and their roles", meAda.status === 200 && meAda.json.id === "ada" && meAda.json.roles.join() === "admin", JSON.stringify(meAda.json));
  const meBob = await req("GET", "/me", bob);
  check("the gateway cache never serves one user's response to another", meBob.json.id === "bob", JSON.stringify(meBob.json));

  const tampered = ada.slice(0, -2) + (ada.endsWith("AA") ? "BB" : "AA");
  check("a tampered token: 401", (await req("GET", "/me", tampered)).status === 401);
  const expired = await req("GET", "/me", hs256({ sub: "ada", exp: now() - 120 }, SECRET));
  check("an expired token: 401 'token expired'", expired.status === 401 && expired.json.detail === "token expired", JSON.stringify(expired.json));
  check("a token signed with the development secret: 401, since .env replaced it", (await req("GET", "/me", hs256({ sub: "ada", exp: now() + 60 }, DEV_SECRET))).status === 401);
  check("a token without exp: 401", (await req("GET", "/me", hs256({ sub: "ada" }, SECRET))).status === 401);
  check("a forged alg none token: 401", (await req("GET", "/me", `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: "ada", exp: now() + 60 })}.`)).status === 401);

  const maybeAnon = await req("GET", "/maybe");
  const maybeBob = await req("GET", "/maybe", bob);
  check("OptionalUser: None without a token, the user with one", maybeAnon.json.id === null && maybeBob.json.id === "bob", `${JSON.stringify(maybeAnon.json)} ${JSON.stringify(maybeBob.json)}`);
  check("a missing role: 403", (await req("DELETE", "/admin/thing", bob)).status === 403);
  check("the role: 200", (await req("DELETE", "/admin/thing", ada)).status === 200);

  const via = await req("GET", "/billing/whoami", bob);
  check("billing gets the caller's token from api, and knows the user", via.json.status === 200 && via.json.body.id === "bob", JSON.stringify(via.json));

  // Idempotency keys belong to the user who sent them.
  const key = { "idempotency-key": `k-${Date.now()}` };
  const first = await req("POST", "/notes", ada, {}, key);
  // The response is stored just after it is sent: a retry that same instant gets 409, still in progress.
  await wait(500);
  const again = await req("POST", "/notes", ada, {}, key);
  const stolen = await req("POST", "/notes", bob, {}, key);
  check("the same user's retry replays the first response", again.json.note === first.json.note && again.headers.get("idempotent-replayed") === "true", `${JSON.stringify(first.json)} ${JSON.stringify(again.json)}`);
  check("another user's request with the same key runs as their own, never replays the first user's", stolen.status === 201 && stolen.json.by === "bob" && stolen.json.note !== first.json.note, JSON.stringify(stolen.json));

  // An identity provider's tokens: RS256, checked against its published keys.
  const claims = { sub: "carol", aud: "reports", exp: now() + 300 };
  const fromIdp = await req("GET", "/reports/me", rs256(claims));
  check("reports accepts a token signed by the identity provider's key", fromIdp.status === 200 && fromIdp.json.id === "carol", `${fromIdp.status} ${JSON.stringify(fromIdp.json)}`);
  check("a token signed with another key: 401", (await req("GET", "/reports/me", rs256(claims, other.privateKey))).status === 401);
  check("a token for another audience: 401", (await req("GET", "/reports/me", rs256({ ...claims, aud: "billing" }))).status === 401);
  const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
  check("algorithm confusion (HS256 signed with the public key): 401", (await req("GET", "/reports/me", hs256(claims, pem, { kid: "k1" }))).status === 401);
  check("an unknown key id: 401", (await req("GET", "/reports/me", rs256(claims, privateKey, "k9"))).status === 401);
  check("API docs off: /docs is 404", (await req("GET", "/reports/docs")).status === 404);
  check("API docs on by default: /docs is 200", (await req("GET", "/docs")).status === 200);

  // The containers of generated code.
  const ro = sh(["exec", "-T", "billing", "sh", "-c", "touch /srv/x"]);
  const tmp = sh(["exec", "-T", "billing", "sh", "-c", "touch /tmp/x && echo written"]);
  check("generated code cannot change its own files, and can use /tmp", ro.status !== 0 && /read-only/i.test(ro.stderr) && tmp.stdout.includes("written"), ro.stderr + tmp.stderr);
  const caps = spawnSync("docker", ["inspect", "-f", "{{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}", sh(["ps", "-q", "billing"]).stdout.trim()], { encoding: "utf8" }).stdout;
  check("no capabilities, no privilege escalation", caps.includes("ALL") && caps.includes("no-new-privileges"), caps);

  // The live view: refusals, and the database gauges read with the password from .env.
  for (let i = 0; i < 10; i++) await req("GET", "/me");
  let gauges: Record<string, string> = {};
  let dbGauges: Record<string, string> = {};
  for (let i = 0; i < 20; i++) {
    await wait(2000);
    const m = (await call("get_live_metrics")) as { nodes?: { id: string; gauges?: Record<string, string>[] }[] };
    gauges = Object.assign({}, ...(m.nodes?.find((n) => n.id === "api")?.gauges ?? []));
    dbGauges = Object.assign({}, ...(m.nodes?.find((n) => n.id === "db")?.gauges ?? []));
    if (gauges["Refused (401/403)"] && gauges["Refused (401/403)"] !== "none" && dbGauges.Connections) break;
  }
  check("the live view counts refused requests", !!gauges["Refused (401/403)"] && gauges["Refused (401/403)"] !== "none", JSON.stringify(gauges));
  check("the collector reads Postgres with the password from .env", !!dbGauges.Connections, JSON.stringify(dbGauges));

  // A load test logs in by itself with JWT_SECRET from .env.
  writeFileSync(join(root, "load.yaml"), "target: gateway\nrequests:\n  - GET /me\n");
  await call("load_test", { rps: 40, seconds: 12 });
  let st: any;
  for (;;) {
    await wait(4000);
    st = await call("load_status");
    if (typeof st === "object" && st.state !== "running") break;
  }
  const report = typeof st === "string" ? st : (st.report ?? JSON.stringify(st));
  log("LOAD\n" + report.split("\n").slice(0, 10).join("\n"));
  check("a load test against a login-only route gets no 401s", /\b0\.0%/.test(report) && !/4xx|401/.test(report.split("\n").slice(0, 10).join("\n")), report.slice(0, 600));
} catch (e) {
  fails.push(String(e));
  log("ERROR", String(e));
  log(sh(["ps", "-a"]).stdout);
  log(sh(["logs", "--tail", "40", "api", "billing", "reports", "keys", "api-migrate", "db"]).stdout);
} finally {
  try {
    await call("stop");
  } catch (e) {
    log("stop failed", String(e));
  }
  await client.close();
  spawnSync("docker", ["compose", "-p", "authdemo-e2e", "down", "-v", "--remove-orphans"], { cwd: root, stdio: "ignore" });
  rmSync(root, { recursive: true, force: true });
  log(fails.length ? `FAILED: ${fails.join("; ")}` : "ALL OK");
  process.exitCode = fails.length ? 1 : 0;
}
