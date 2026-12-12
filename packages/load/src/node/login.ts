import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readDotenv } from "@covise/live";
import type { Scenario } from "../scenario.js";

/** Who load-test requests log in as. */
export const LOAD_USER = "covise-load";

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/**
 * A token for load-test requests, when the system has services that check tokens signed with
 * JWT_SECRET: signed with the same secret compose gives them (the environment, then .env,
 * then the development default in the compose file). Undefined when nothing checks tokens
 * that way: tokens from an identity provider cannot be made here, so load.yaml carries one.
 */
export function loadToken(root: string, env: NodeJS.ProcessEnv = process.env, hours = 12): string | undefined {
  let compose: string;
  try {
    compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  } catch {
    return undefined;
  }
  const fallback = /\$\{JWT_SECRET:-([^}]*)\}/.exec(compose);
  if (!fallback) return undefined;
  const secret = env.JWT_SECRET || readDotenv(root).get("JWT_SECRET") || fallback[1]!;
  // Services may require an issuer or audience: take the first one compose sets.
  const first = (name: string) =>
    [...compose.matchAll(new RegExp(`^\\s+${name}: "?([^"\\n]*)"?$`, "gm"))].map((m) => m[1]!.trim()).find(Boolean);
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: LOAD_USER,
    iat: now,
    exp: now + hours * 3600,
    ...(first("JWT_ISSUER") ? { iss: first("JWT_ISSUER") } : {}),
    ...(first("JWT_AUDIENCE") ? { aud: first("JWT_AUDIENCE") } : {}),
  };
  const unsigned = `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify(payload))}`;
  return `${unsigned}.${createHmac("sha256", secret).update(unsigned).digest("base64url")}`;
}

/** The scenario with the token on every request that does not set its own Authorization header. */
export function withLogin(scenario: Scenario, token: string | undefined): Scenario {
  if (!token) return scenario;
  return {
    ...scenario,
    requests: scenario.requests.map((r) =>
      Object.keys(r.headers ?? {}).some((h) => h.toLowerCase() === "authorization")
        ? r
        : { ...r, headers: { ...r.headers, Authorization: `Bearer ${token}` } },
    ),
  };
}
