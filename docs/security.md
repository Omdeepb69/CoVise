# Logins and security

This guide covers:
- how to require a login on a FastAPI service;
- how to keep secrets out of your files;
- what Covise already does to make the systems it generates harder to attack.

## Require a login

Click a FastAPI service and set **Authentication**:

| Setting | Who logs users in | Use it when |
| --- | --- | --- |
| `none` | Nobody: every route is open | Internal services only other services call |
| `jwt-secret` | Your own `/login` route, which issues tokens signed with `JWT_SECRET` | You keep your own users table |
| `jwt-jwks` | An identity provider (Keycloak, Auth0, Cognito...), checked against its public keys | You want passwords, social sign-in and password resets handled for you |

Click **Generate**. The service gets `gen/auth.py`, and `gen/deps.py` gains the names your routes use.

### Protect routes

A route requires a login when it asks for the user:

```python
from typing import Annotated

from gen.deps import CurrentUser, OptionalUser, User, require_role

AdminUser = Annotated[User, require_role("admin")]


@router.post("/orders")
async def place_order(body: OrderIn, session: DbSession, user: CurrentUser):  # 401 without a valid token
    order = Order(owner_id=user.id, ...)


@router.get("/products")
async def products(user: OptionalUser):  # user is None for anonymous visitors
    ...


@router.delete("/orders/{order_id}")
async def delete_order(order_id: int, user: AdminUser):  # 403 without the admin role
    ...
```

`user.id` is the token's `sub` claim. You also get `user.email`, `user.roles` and `user.claims`.

Routes without one of these stay open. When authentication is on, the code check warns about every
`POST`, `PUT`, `PATCH` or `DELETE` route that does not ask for the user. If a route really is
for everyone, like `/login`, put this comment on the line above its decorator:

```python
# covise: public
@router.post("/login")
```

### Issue tokens (jwt-secret)

Check the user however you like, then call `create_token`:

```python
from gen.auth import create_token


# covise: public
@router.post("/login")
async def login(body: LoginIn, session: DbSession) -> dict[str, str]:
    account = await session.scalar(select(Account).where(Account.email == body.email))
    if account is None or not verify_password(body.password, account.password_hash):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "wrong email or password")
    return {"token": create_token(account.id, roles=account.roles, email=account.email)}
```

Store password hashes, never passwords. Use a slow hash such as `argon2-cffi` or `bcrypt`: add
it to the service's `requirements.txt`.

Clients send the token back on every request:

```
Authorization: Bearer <token>
```

Tokens last **Token lifetime** minutes (60 by default). A token can't be revoked before it
expires, so keep the lifetime short.

### Use an identity provider (jwt-jwks)

Set **JWKS URL** to where the provider publishes its public keys. For Keycloak, that's
`https://<host>/realms/<realm>/protocol/openid-connect/certs`. Then set:
- **Issuer:** the provider's URL;
- **Audience:** your client id;
- **Roles claim:** `realm_access.roles` for Keycloak.

The service accepts only asymmetric algorithms (RS256, ES256...) and never takes the algorithm
from the token itself. It caches the provider's keys and fetches new ones when the provider
rotates them. If the provider can't be reached, requests get 503, not 401.

### Services calling services

When a service with a login calls another one, the caller's token is passed along, so the second
service knows the user too. Give both services the same mode. With `jwt-secret`, every service
reads the same `JWT_SECRET`.

Tokens are only ever sent to your own services, never to third-party APIs. A saga's steps run
in the background with no user's token, so the design review warns when a saga calls a service
that requires a login.

### What else is taken care of

- **Idempotency keys belong to each user.** Another user reusing your key never gets your saved
  response.
- **The gateway's response cache skips any request that carries a token,** so one user's data is
  never served to another.
- **Every service reports the user id** in its logs and traces.
- **The live view shows refused requests** (401 and 403) for each service. A sudden rise means a
  broken login or a client without a token.
- **Load tests sign their own token** with `JWT_SECRET`. With `jwt-jwks`, set the header yourself
  in `load.yaml`:

  ```yaml
  requests:
    - { method: GET, path: /me, headers: { Authorization: "Bearer <token>" } }
  ```

## Secrets

Generate writes `.env.example` next to `docker-compose.yml`. It lists every secret the system reads:
- `JWT_SECRET`;
- each database and broker's password, as `<BLOCK>_PASSWORD`;
- third-party API keys.

Without a value, each one falls back to a development default, so the system runs as soon as you
generate it. Before anyone else can reach the system:

```sh
cp .env.example .env
openssl rand -hex 32           # paste as JWT_SECRET=..., and run it again for each password
```

Passwords go into connection URLs (`postgresql://app:<password>@db/...`), so use only letters,
digits, `-` and `_`. `openssl rand -hex` gives exactly that.

`.env` is git-ignored: never commit it. Docker Compose reads it on every start, and the generated
files never contain the values.

A database keeps the password it was created with. If you change `<BLOCK>_PASSWORD` after the
first run, also reset the data with `docker compose down -v`.

## What Covise does for you

| Protection | Where |
| --- | --- |
| Per-client rate limit (429 when exceeded) | The gateway, on by default |
| Security headers (`nosniff`, `X-Frame-Options: DENY`, referrer policy) | The gateway, on by default |
| Request size limit, no server version in responses | The gateway |
| Only the gateway is reachable from your network. The RabbitMQ admin UI listens on your machine only (127.0.0.1). Databases and brokers have no published ports. | `docker-compose.yml` |
| Your code runs as a non-root user, on a read-only filesystem (only `/tmp` is writable), with no Linux capabilities and no way to gain privileges | Every generated service |
| Input validation (422 on bad data), and SQL through SQLAlchemy, never string-built | Generated routes |
| Pinned image versions | Every block |
| **API docs** switch: turn off `/docs` and `/openapi.json` when strangers can reach the system | FastAPI service, Security |

## Before you put it on a server

These are still yours to do:

1. **HTTPS.** The gateway speaks plain HTTP. Put it behind a load balancer or proxy that
   terminates TLS, such as Caddy or a cloud load balancer. Tokens must never travel unencrypted.
2. **Real secrets** in `.env`, or your platform's secret manager.
3. **Backups** of the database volumes.
4. **Dependency checks:** run `pip-audit` on each service's requirements from time to time.
