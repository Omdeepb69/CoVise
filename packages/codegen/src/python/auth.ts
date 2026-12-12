import type { NormalizedNode } from "@covise/core";
import { doc, type PythonContext } from "./shared.js";

export type AuthMode = "none" | "jwt-secret" | "jwt-jwks";

/** The development secret compose falls back to. JWT_SECRET in .env replaces it. */
export const DEV_JWT_SECRET = "covise-dev-jwt-secret-change-me-before-sharing";
/** Asymmetric algorithms accepted from an identity provider. Never read from the token itself. */
export const JWKS_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "ES256", "ES384"];

export const authMode = (node: NormalizedNode): AuthMode =>
  node.type === "fastapi-service" ? ((node.config.auth as AuthMode | undefined) ?? "none") : "none";

/** Whether the service checks tokens: requests to it should carry the caller's. */
export const usesAuth = (ctx: { node: NormalizedNode }) => authMode(ctx.node) !== "none";

/**
 * Whether a service passes its caller's Authorization header on to the internal services it
 * calls that check tokens. Only request-driven services: a saga's steps run in the background,
 * with no caller to borrow a token from.
 */
export function forwardsAuth(ctx: PythonContext): boolean {
  return ctx.kind === "service" && ctx.deps.some((d) => d.protocol === "http" && d.target.type !== "external-api" && authMode(d.target) !== "none");
}

/** Compose environment for a service that checks tokens. */
export function authEnv(node: NormalizedNode): Record<string, string> {
  const mode = authMode(node);
  if (mode === "none") return {};
  const str = (k: string) => String(node.config[k] ?? "");
  return {
    ...(mode === "jwt-secret"
      ? {
          // One secret for the whole system, so a token issued by one service is accepted by the others.
          JWT_SECRET: `\${JWT_SECRET:-${DEV_JWT_SECRET}}`,
          JWT_TOKEN_MINUTES: String(node.config.tokenMinutes ?? 60),
        }
      : { JWT_JWKS_URL: str("jwksUrl") }),
    JWT_ISSUER: str("issuer"),
    JWT_AUDIENCE: str("audience"),
    JWT_ROLES_CLAIM: str("rolesClaim") || "roles",
  };
}

export function authSettingsFields(ctx: PythonContext): string[] {
  const mode = authMode(ctx.node);
  if (mode === "none") return [];
  return [
    ...(mode === "jwt-secret" ? [`jwt_secret: str = "${DEV_JWT_SECRET}"`, "jwt_token_minutes: int = 60"] : ['jwt_jwks_url: str = ""']),
    'jwt_issuer: str = ""',
    'jwt_audience: str = ""',
    'jwt_roles_claim: str = "roles"',
  ];
}

export function authRequirements(ctx: PythonContext): string[] {
  const mode = authMode(ctx.node);
  if (mode === "none") return [];
  // The crypto extra brings RSA and EC verification, needed only for an identity provider's keys.
  return [mode === "jwt-jwks" ? "pyjwt[crypto]>=2.10,<3" : "pyjwt>=2.10,<3"];
}

export function authPy(ctx: PythonContext): string {
  const mode = authMode(ctx.node);
  const secret = mode === "jwt-secret";
  const summary = secret
    ? `Authentication for ${ctx.node.id}: JSON Web Tokens signed with JWT_SECRET.

Your own code issues tokens, usually from a /login route: create_token(user.id, roles=[...]).
Clients send them back as "Authorization: Bearer <token>". Every replica, and every
service sharing JWT_SECRET, can check a token without asking anyone: the signature
proves it was issued with the secret and not changed since.`
    : `Authentication for ${ctx.node.id}: JSON Web Tokens from an identity provider.

The provider (Keycloak, Auth0, Cognito...) logs users in and signs their tokens with
a private key. This service checks each token against the provider's public keys,
fetched from JWT_JWKS_URL and cached, so rotating keys needs no restart.`;
  // The optional sections leave runs of blank lines where they are absent: Python wants at most two.
  return authTemplate(ctx, secret, summary).replace(/\n{4,}/g, "\n\n\n");
}

function authTemplate(ctx: PythonContext, secret: boolean, summary: string): string {
  return `${doc(`${summary}

Use them as route parameters (from gen.deps):
    user: CurrentUser        login required: 401 without a valid token
    user: OptionalUser       User or None
    AdminUser = Annotated[User, require_role("admin")]   403 without the role`)}
${secret ? "import time\nfrom collections.abc import Iterable\n" : "import asyncio\n"}from dataclasses import dataclass, field
from typing import Annotated, Any

import jwt
import structlog
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from opentelemetry import trace

from gen.logging import get_logger
from gen.settings import settings

log = get_logger(__name__)

ALGORITHMS = ${secret ? '["HS256"]' : `[${JWKS_ALGORITHMS.map((a) => `"${a}"`).join(", ")}]`}
LEEWAY_SECONDS = 30  # tolerated clock difference between machines
${
  secret
    ? `DEV_SECRET = "${DEV_JWT_SECRET}"

if len(settings.jwt_secret) < 32:
    raise RuntimeError("JWT_SECRET must be at least 32 characters: anything shorter can be guessed offline")
if settings.jwt_secret == DEV_SECRET:
    log.warning("using the development JWT secret: set JWT_SECRET in .env before anyone else can reach this system")
`
    : `
if not settings.jwt_jwks_url:
    raise RuntimeError("JWT_JWKS_URL is empty: set the JWKS URL on the block in the diagram")

# Caches the key set for 5 minutes and refetches it when a token names an unknown key.
_jwks = jwt.PyJWKClient(settings.jwt_jwks_url, cache_keys=True, lifespan=300, timeout=5)
`
}

class AuthError(Exception):
    """A token was sent but is not acceptable: expired, tampered with, or for someone else."""


@dataclass(frozen=True, slots=True)
class User:
    """Who made the request, as the token says."""

    id: str
    email: str | None = None
    roles: frozenset[str] = frozenset()
    claims: dict[str, Any] = field(default_factory=dict, repr=False)

    def has_role(self, *roles: str) -> bool:
        return any(role in self.roles for role in roles)

${
  secret
    ? `
def create_token(
    user_id: str | int,
    *,
    roles: Iterable[str] = (),
    email: str | None = None,
    minutes: int | None = None,
    claims: dict[str, Any] | None = None,
) -> str:
    """Issue a token for a user you have just authenticated (checked their password, say).

    Keep claims small and never secret: anyone holding the token can read them.
    """
    now = int(time.time())
    payload: dict[str, Any] = {
        **(claims or {}),
        "sub": str(user_id),
        "iat": now,
        "exp": now + 60 * (minutes or settings.jwt_token_minutes),
    }
    # Roles go where verify() reads them: realm_access.roles becomes {"realm_access": {"roles": [...]}}.
    *parents, leaf = settings.jwt_roles_claim.split(".")
    node = payload
    for part in parents:
        node = node.setdefault(part, {})
    node[leaf] = list(roles)
    if email is not None:
        payload["email"] = email
    if settings.jwt_issuer:
        payload["iss"] = settings.jwt_issuer
    if settings.jwt_audience:
        payload["aud"] = settings.jwt_audience
    return jwt.encode(payload, settings.jwt_secret, algorithm="HS256")

`
    : ""
}

def _roles(claims: dict[str, Any]) -> frozenset[str]:
    value: Any = claims
    for part in settings.jwt_roles_claim.split("."):
        value = value.get(part) if isinstance(value, dict) else None
    if isinstance(value, str):
        return frozenset(value.split())
    if isinstance(value, list):
        return frozenset(str(v) for v in value)
    return frozenset()


async def verify(token: str) -> User:
    """Check a token's signature, expiry, issuer and audience. Raises AuthError."""
    try:
        ${
          secret
            ? "key: Any = settings.jwt_secret"
            : `# PyJWKClient fetches with blocking I/O: keep it off the event loop.
        key = (await asyncio.to_thread(_jwks.get_signing_key_from_jwt, token)).key`
        }
        claims = jwt.decode(
            token,
            key,
            algorithms=ALGORITHMS,
            issuer=settings.jwt_issuer or None,
            audience=settings.jwt_audience or None,
            leeway=LEEWAY_SECONDS,
            options={"require": ["exp", "sub"], "verify_aud": bool(settings.jwt_audience)},
        )
    except jwt.ExpiredSignatureError as exc:
        raise AuthError("token expired") from exc${
          secret
            ? ""
            : `
    except jwt.PyJWKClientConnectionError:
        raise  # the provider is unreachable: not the client's fault
    except jwt.PyJWKClientError as exc:
        raise AuthError("token signed with an unknown key") from exc`
        }
    except jwt.InvalidTokenError as exc:
        raise AuthError("invalid token") from exc
    email = claims.get("email")
    return User(id=claims["sub"], email=email if isinstance(email, str) else None, roles=_roles(claims), claims=claims)


async def user_from_header(value: str | None) -> User | None:
    """The user an Authorization header names; None without a bearer token. Raises AuthError."""
    if not value:
        return None
    scheme, _, token = value.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    return await verify(token.strip())


_bearer = HTTPBearer(auto_error=False, description="A JSON Web Token: Authorization: Bearer <token>")


def _unauthorized(detail: str) -> HTTPException:
    return HTTPException(status.HTTP_401_UNAUTHORIZED, detail, headers={"WWW-Authenticate": "Bearer"})


async def _optional_user(
    request: Request, credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)]
) -> User | None:
    if credentials is None:
        return None
    try:
        user = await verify(credentials.credentials)
    except AuthError as exc:
        log.info("token rejected", reason=str(exc))
        raise _unauthorized(str(exc)) from exc${
      secret
        ? ""
        : `
    except jwt.PyJWKClientConnectionError as exc:
        log.warning("identity provider unreachable", error=str(exc))
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, "cannot check tokens right now", headers={"Retry-After": "5"}
        ) from exc`
    }
    request.state.user = user
    structlog.contextvars.bind_contextvars(user_id=user.id)
    trace.get_current_span().set_attribute("enduser.id", user.id)
    return user


async def _current_user(user: Annotated[User | None, Depends(_optional_user)]) -> User:
    if user is None:
        raise _unauthorized("login required: send Authorization: Bearer <token>")
    return user


CurrentUser = Annotated[User, Depends(_current_user)]
"""The logged-in user. Requests without a valid token get 401."""

OptionalUser = Annotated[User | None, Depends(_optional_user)]
"""The logged-in user, or None for anonymous requests. A bad token still gets 401."""


def require_role(*roles: str) -> Any:
    """A dependency allowing users with any of these roles: AdminUser = Annotated[User, require_role("admin")]."""

    async def check(user: CurrentUser) -> User:
        if not user.has_role(*roles):
            raise HTTPException(status.HTTP_403_FORBIDDEN, f"needs role {' or '.join(roles)}")
        return user

    return Depends(check)
`;
}
