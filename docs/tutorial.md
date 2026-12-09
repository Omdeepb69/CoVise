# Tutorial: build a link shortener, end to end

You will design, generate, write, run and break a small but real backend:
**Shortlinks**. You send it a long URL and get a short code back, and anyone
who opens `http://localhost:8080/<code>` is redirected. Every click is
counted.

It is a small product, but it covers the core ideas of backend system design:

| Idea | Where you meet it |
| --- | --- |
| A single entry point (reverse proxy, load balancing) | the nginx gateway in front of two API replicas |
| Stateless services that scale horizontally | `api` runs as 2 replicas |
| A source of truth | Postgres holds every link |
| Caching on the read path (cache-aside, TTLs) | Redis answers repeat redirects |
| Asynchronous work and decoupling | clicks go through RabbitMQ to a worker |
| Eventual consistency | the click count trails reality by a moment |
| At-least-once delivery and idempotency | a duplicated message is counted once |
| Graceful degradation | redirects keep working when the click pipeline is down |
| Observability | watching all of it live on the diagram |

The finished project is in [`examples/shortlinks`](../examples/shortlinks).
`npm run e2e:tutorial` runs it in Docker and checks every behaviour this
tutorial asks you to observe.

**What Covise can do today:** you draw on a canvas, it generates the services
and Docker setup, it runs the system and shows it live. It cannot yet read
your code back into the diagram, inject failures for you, or generate load.
Those come in later phases, so in this tutorial you do those steps by hand
from a terminal.

---

## 0. Before you start

You need:

- VS Code 1.100 or newer
- Docker with Compose v2 (`docker compose version`)
- Node.js 20+ (only to build the extension)

Install Covise from this repository:

```sh
npm install
npm run package
code --install-extension covise.vsix
```

Create an empty folder called `shortlinks` and open it in VS Code. Then run
**Covise: New System** from the command palette (Ctrl+Shift+P). You get a
`system.yaml` and an empty canvas.

> `system.yaml` is the design. The canvas is just a view of it: every drag
> edits the file, and every edit to the file redraws the canvas. Keep it in
> git and review design changes like code.

---

## 1. Design the system

You will add six blocks and six connections. For each one, read *why* it is
there. That reasoning is the actual skill you are learning.

### 1.1 The blocks

Drag these from the library on the left (or select one and press Enter to
place it in the middle). Covise names them for you. Keep the names, because
the code later refers to them.

| Block | Name | Why it is in the design |
| --- | --- | --- |
| Nginx gateway | `gateway` | The single public door. Clients never talk to services directly, so you can add replicas, TLS, rate limits or another service behind it without clients noticing. |
| FastAPI service | `api` | Handles creating links and redirecting. It keeps no state in memory, so any replica can serve any request. That is what lets you scale it by adding copies. |
| PostgreSQL | `db` | The source of truth. A link must never be lost, so it lives in a durable, transactional store. |
| Redis | `cache` | Redirects are read far more often than links are created. Most redirects should never touch Postgres. |
| RabbitMQ | `mq` | Counting a click is not the user's problem. The redirect should not wait for it, and should not fail because of it. |
| Background worker | `worker` | Takes clicks off the queue and records them, at its own pace. |

Select **api** and, in the **Configure** tab, set **Replicas** to `2`.

Select **mq** and set **Management UI port** to `15673`. RabbitMQ's usual
port, 15672, is often already taken by another project on your machine. Two
containers cannot publish the same host port, so `docker compose up` would
fail. If you have nothing else running, you can keep 15672, but then use
that port wherever this tutorial says 15673.

Open the **Learn** tab on any block. It explains when to use it, when not
to, common mistakes and how it scales. Read it for RabbitMQ and Redis now.

### 1.2 The connections

Drag from one block's edge handle to another. Covise only accepts
connections that make sense, and works out the protocol itself.

1. `gateway → api`: HTTP. The gateway spreads requests across the api
   replicas, sending each one to the replica with the fewest requests in
   progress (`least_conn`). If a replica fails, it retries the request on
   another one. It also rate-limits clients. All of this is in the generated
   `infra/gateway/nginx.conf`.
2. `api → db`: SQL. Covise gives api a connection pool.
3. `api → cache`: Redis.
4. `api → mq`: AMQP, **publish**. Select the connection and set **Queue** to
   `clicks`.
5. `worker → mq`: AMQP, **consume**. Because worker has nothing to publish,
   Covise makes this a consume connection and suggests the queue that has a
   publisher but no consumer yet: `clicks`. Check that it says `clicks`.
6. `worker → db`: SQL. The worker stores the click counts.

Notice the dashed style on the two `mq` connections: they are asynchronous.
The sender does not wait for the receiver.

### 1.3 Read the design review

The right-hand panel (with nothing selected) shows the **Design review**. It
re-runs on every change and also appears in VS Code's Problems panel. You
should see:

> **api, worker share the database db.**

Open **Why it matters**. Two services reading and writing the same database
are coupled. Neither can change its tables without checking the other, and
one service's heavy query slows the other down. Covise softens this by giving
each service its own Postgres schema (`api.*`, `worker.*`) and its own
migration history. But as you will see in step 3, `api` will still read one
of the worker's tables.

For this tutorial that is a deliberate, small trade-off: one read-only query
for a stats page. At larger scale you would remove it. Section 8 shows how.
Learn to treat review findings this way: either fix them, or write down why
you accept them.

> Try breaking the design to see the review react. Delete the `worker → mq`
> connection and you get *"api publishes to queue "clicks" on mq, but
> nothing consumes it."*, because messages would pile up until the broker
> runs out of memory. Draw the connection again afterwards.

The final `system.yaml` looks like
[this](../examples/shortlinks/system.yaml). Compare it with yours.

---

## 2. Generate

Press **Generate** in the toolbar. Covise writes the project next to
`system.yaml`:

```
docker-compose.yml          the whole system: 6 blocks, migrations, telemetry collector
infra/gateway/nginx.conf    upstream with both api replicas, health endpoint, JSON access log
infra/otel-collector/       telemetry for the live view
services/api/
  gen/          ← Covise owns this. Rewritten on every generate.
  app/          ← You own this. Created once, never overwritten.
  migrations/   ← Alembic. versions/ is yours.
services/worker/
  gen/  app/  migrations/
```

The rule that makes this safe: **`gen/` is Covise's, `app/` is yours.** If
you change the diagram (say, add a second queue), regenerating rewrites
`gen/` and appends a stub to your files. It never overwrites your code. If
you edit a `gen/` file by hand, Covise notices and keeps your edit instead of
overwriting it. If you delete one of your own files, it stays deleted.

Look around `gen/` before writing anything. It is worth reading because it is
production-shaped code:

- `gen/settings.py`: configuration from environment variables, typed.
- `gen/resources.py`: opens the pool, Redis client and AMQP channel at startup,
  with retries (containers start in any order), and closes them on shutdown.
- `gen/health.py`: `/healthz` (am I alive) and `/readyz` (are my
  dependencies reachable). Docker's health checks call them, and Compose
  starts a container only after the containers it depends on report healthy.
- `gen/deps.py`: `DbSession` and `CacheRedis`, ready to use as FastAPI
  parameters.
- `gen/messaging.py`: `publish_clicks(...)`, one typed function per queue
  you drew.
- In the worker, `gen/consumers.py` handles retries with backoff, and a
  dead-letter queue (`clicks.dlq`) for messages that fail every retry.

---

## 3. Write the code

You write four things: two tables, their migrations, the routes, and the
message handler. Everything else already exists.

### 3.1 The api's table

`services/api/app/models.py`: replace the sample `Item` model:

```python
from datetime import datetime

from sqlalchemy import DateTime, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from gen.db import Base


class Link(Base):
    """A short code and the URL it points to. Rows never change after they are created."""

    __tablename__ = "links"

    code: Mapped[str] = mapped_column(String(16), primary_key=True)
    url: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
```

Rename `services/api/migrations/versions/0001_create_items.py` to
`0001_create_links.py` and make it create this table instead. The full file
is [here](../examples/shortlinks/services/api/migrations/versions/0001_create_links.py).
Note `schema="api"`: the table is `api.links`.

> Migrations run as a one-shot container (`api-migrate`) before the api
> starts, so two replicas never race to migrate the same database.

### 3.2 The routes

`services/api/app/routes.py` holds three endpoints. The full file is
[here](../examples/shortlinks/services/api/app/routes.py). These are the
decisions in it, which are what matter:

**Creating a link: let the database enforce uniqueness.**

```python
for _ in range(3):
    link = Link(code=new_code(), url=str(body.url))
    session.add(link)
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        continue
    return LinkOut(...)
```

A 7-character code from 62 symbols gives about 3.5 trillion possible codes,
so collisions are rare, but they will happen eventually. The tempting fix is
"check if the code exists, then insert". It is wrong: two replicas can both
check, both see nothing, and both insert. Instead, insert and let the primary
key reject the duplicate. **Never check-then-act across processes. Let the
database's constraint decide.**

`url: HttpUrl` in the request model means a bad URL is rejected with
`422` before your code runs.

**Redirecting: the hot path, with cache-aside.**

```python
url = await cache.get(cache_key(code))
if url is None:
    link = await session.get(Link, code)
    if link is None:
        raise HTTPException(404, "Unknown code")
    url = link.url
    await cache.set(cache_key(code), url, ex=LINK_TTL)
```

Cache-aside: look in the cache, and on a miss read the database and fill the
cache. The hard part of caching is staleness, meaning the cache holding an
old value after the data changed. Links never change, so you can cache them
for a day (`LINK_TTL`). **How long you can cache something depends on how
often it changes.**

**Then the click is handed off, not recorded:**

```python
try:
    await publish_clicks({"code": code, "at": ...}, message_id=str(uuid.uuid4()))
except Exception:
    log.warning("click not recorded", code=code, exc_info=True)
return RedirectResponse(url, status_code=302)
```

Three decisions are packed in here:

1. **Publish, don't write.** Putting a message on a queue is fast and does
   not depend on how busy the clicks table is.
2. **Degrade, don't fail.** If RabbitMQ is unreachable, the user still gets
   redirected and you lose one count. Ask what the user actually came for,
   and protect that.
3. **302, not 301.** A 301 tells browsers "this moved forever", so they
   cache the redirect and never come back, and you never see the clicks.

The `message_id` is one UUID per click. You will see why it matters in the
worker.

**Stats: the trade-off from the design review.**

```python
clicks = await session.scalar(text("SELECT count(*) FROM worker.clicks WHERE code = :code"), {"code": code})
```

This is `api` reading the worker's table: the shared-database coupling, kept
on purpose and documented in the code.

### 3.3 The worker's table and handler

`services/worker/app/models.py`:

```python
class Click(Base):
    __tablename__ = "clicks"

    message_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    code: Mapped[str] = mapped_column(String(16), index=True)
    clicked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
```

Add the matching migration as `services/worker/migrations/versions/0001_create_clicks.py`
([file](../examples/shortlinks/services/worker/migrations/versions/0001_create_clicks.py)).

`services/worker/app/handlers.py`:

```python
async def handle_clicks(payload: dict[str, Any], ctx: MessageContext) -> None:
    if not ctx.message_id:
        raise ValueError("click without a message id cannot be deduplicated")
    statement = (
        insert(Click)
        .values(message_id=ctx.message_id, code=payload["code"], clicked_at=datetime.fromisoformat(payload["at"]))
        .on_conflict_do_nothing(index_elements=["message_id"])
    )
    async with resources.db_sessions() as session:
        result = await session.execute(statement)
        await session.commit()
    if result.rowcount == 0:
        log.info("duplicate click ignored", code=payload["code"], attempt=ctx.attempt)
    else:
        log.info("click counted", code=payload["code"])
```

This is the most important idea in the tutorial. **Message queues deliver
at-least-once.** If the worker handles a message and crashes before
acknowledging it, RabbitMQ delivers the message again. A handler that runs
`count = count + 1` would count that click twice.

The fix is to make the handler **idempotent**: running it twice has the same
effect as running it once. Here, every click has its own id, the id is the
primary key, and `ON CONFLICT DO NOTHING` turns a repeat into a no-op. Stated
generally: *record that you did something, keyed by something unique, in the
same transaction as doing it.*

If the handler raises an exception, the generated consumer retries it with
backoff, up to 3 times, then moves the message to `clicks.dlq` (the
dead-letter queue) so one bad message cannot block the queue forever.

---

## 4. Run it

Press **Run** in the toolbar. Covise regenerates, then runs `docker compose
up --build --wait`. The first build takes a minute or two. The block dots
turn green as each container passes its health check, and the Activity panel
opens at the bottom.

In a terminal:

```sh
# Create a link
curl -s -X POST localhost:8080/links \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com/docs"}'
# → {"code":"aZ3kQ9p","url":"https://example.com/docs","short_url":"http://localhost:8080/aZ3kQ9p"}

CODE=aZ3kQ9p   # use yours

# Follow it (-i shows the status and Location header)
curl -i localhost:8080/$CODE
# → HTTP/1.1 302 Found
#   location: https://example.com/docs

# Click it 29 more times
for i in $(seq 29); do curl -s -o /dev/null localhost:8080/$CODE; done

# See the count
curl -s localhost:8080/links/$CODE
# → {"code":"aZ3kQ9p","url":"https://example.com/docs","clicks":30}
```

If you run the stats query immediately, you may see 28 or 29. A moment later
it reads 30. That is **eventual consistency**: the count is correct, just
not instantly.

Also try the failure cases: a bad URL (`"url": "not a url"`) returns `422`,
and an unknown code returns `404`.

---

## 5. Watch it live

This is what Covise is for. Look at the diagram while you click:

- **Every connection shows its traffic.** You will see the rate, the typical
  latency, dots moving at the speed of the traffic, and the line getting
  thicker under load. Follow the path of one click: `gateway → api`, then
  `api → cache` (and `api → db` only on a miss), then `api → mq`, then
  `mq → worker`, then `worker → db`. Every connection you drew is busy.
- **The cache block shows its hit ratio.** After the first click, nearly
  every lookup is a hit (the tested project sees well over 80%), so
  `api → db` stays almost idle while `api → cache` is busy. This is what a
  cache is for, and now you can see it working.
- **Requests tab.** Each row is one request. Open a redirect and you see its
  waterfall: gateway, api, the Redis lookup, the publish, and then, slightly
  later and in the same trace, the worker handling the message and inserting
  into Postgres. Trace context travels inside the message, so the async hop
  stays connected to the request that caused it.
- **Replay on diagram.** Press it on an open request and watch the request
  travel the diagram one hop at a time.
- **Select `api` → Live tab.** You see p50, p95 and p99 latency and the
  failure rate. *p99* means 99% of requests are faster than this. Averages
  hide slow outliers, and percentiles show them. If p99 is far above p50,
  the Live tab tells you so and suggests where to look.
- **Select `mq` → Live tab.** The queue table shows how many messages are
  *ready* (waiting), *in flight* (delivered, not yet acknowledged), the number
  of *consumers*, and the number of *dead* messages.
- **Logs tab.** Logs from all six containers are in one place. Every log line
  written while handling a request carries that request's id. Click the icon
  on a line to open its request, or press **Logs** on a request to see only
  its lines.

---

## 6. Break it on purpose

Systems design is about what happens when parts fail. Covise cannot inject
failures for you yet, so use a terminal in the project folder.

### Experiment 1: the worker dies

```sh
docker compose stop worker
for i in $(seq 20); do curl -s -o /dev/null -w '%{http_code}\n' localhost:8080/$CODE; done
```

Predict what happens before you look. Then check:

- **Every redirect still returns 302.** The user-facing path does not depend
  on the worker at all. This is the point of putting a queue between them.
- **The `worker` block turns red**, and an event appears in the Events tab.
- **Select `mq`:** `clicks` has about 20 *ready* messages and **0
  consumers**. The Live tab tells you plainly that nobody is consuming
  `clicks`.
- **The click count stops moving.** It does not drop, and no click is lost.

Now bring it back:

```sh
docker compose start worker
```

Watch the queue drain to 0 and the count catch up to 50. The queue
**absorbed the outage**: work waited instead of failing. Without the queue,
your options would have been to fail the redirects or to lose the clicks.

> Also drag the timeline back to the moment the worker was down. The whole
> diagram, including the red worker and the growing queue, shows that moment.
> Press End (or "Back to live") to return.

### Experiment 2: a message arrives twice

Simulate redelivery by publishing the *same* message twice, with the same
`message_id`. You can use the RabbitMQ UI at <http://localhost:15673> (user
`app`, password `app-dev-password`): open Queues → `clicks` → Publish
message, set property `message_id` to `dup-1` and `content_type` to
`application/json`, set the payload to `{"code": "<your code>", "at":
"2026-01-01T00:00:00+00:00"}`, and press Publish twice. Or, from a terminal:

```sh
for i in 1 2; do
  curl -s -u app:app-dev-password -H 'content-type: application/json' \
    -X POST localhost:15673/api/exchanges/%2F/amq.default/publish \
    -d '{"properties":{"message_id":"dup-1","content_type":"application/json","delivery_mode":2},
         "routing_key":"clicks","payload_encoding":"string",
         "payload":"{\"code\":\"'$CODE'\",\"at\":\"2026-01-01T00:00:00+00:00\"}"}'
done
```

The count goes up by **one**, not two, and the worker's logs show `duplicate
click ignored`. That is idempotency working. To see why it matters, imagine
the handler did `UPDATE counts SET n = n + 1`. What would the count be?

---

## 7. Check your understanding

Try to answer these before reading the hints. They are the kinds of
questions system design interviews ask.

1. **Redis goes down.** What happens to redirects? To link creation?
   *Hint: read `follow()`. Which call has no fallback?*
2. **You need 10,000 redirects per second.** Which block becomes the
   bottleneck first, and what do you change on the diagram?
   *Hint: the redirect path is api plus cache. What is stateless, and what
   is not?*
3. **The publish succeeds, but the api crashes before returning the
   redirect.** Was the click counted? Is that correct?
4. **Creating a link commits to Postgres, and you also want to publish a
   `link.created` event.** If the process dies between the commit and the
   publish, the event is lost. How do you make the two all-or-nothing?
   *Hint: look up the transactional outbox pattern. Covise has it built in:
   select the api → mq connection and set **Delivery** to `outbox`. Then read
   the generated `gen/outbox.py` and work out why the worker must still
   ignore duplicates.*
5. **Someone deletes a link.** With a 24-hour cache TTL, what goes wrong, and
   what are two ways to fix it?
6. **A message makes the handler raise every time** (say, a payload missing
   `code`). Trace what happens: retries, backoff, and then where does it end
   up? Find it in the Live tab of `mq`.

---

## 8. Going further

Each of these is a change to the diagram, then a regenerate, then code in
`app/`:

- **Remove the shared-database coupling.** Make the worker the owner of
  stats: give it an HTTP API (turn it into a FastAPI service with its own
  route), and have `api` call it. Or have the worker write totals somewhere
  `api` owns. Watch the design-review finding disappear.
- **Replace the queue with a Kafka topic** and add a second consumer group
  (for example, a fraud detector) reading the same clicks independently. The
  Learn tabs for RabbitMQ and Kafka explain the difference: a queue hands
  each message to *one* consumer, while a log lets *every* group read
  everything.
- **Add an object-storage block** and store QR-code images for each link.
- **Add a website.** Drop a **Next.js web app** on the canvas and connect
  the gateway to it, and it to `api`. The gateway now routes `/` twice and
  the review says so: select the gateway's connection to `api`, set
  **Route prefix** to `/api` and turn on **Strip prefix** (your `curl`
  commands and short links move under `localhost:8080/api/`). Generate, and
  `services/web/app/` is yours. Its starter page lists `items`, the routes
  Covise scaffolded, which your `api` replaced with links: start the
  system, run `npm install` and then `npm run gen:api` in `services/web`, and the
  types in `api/` now describe your real routes, so `npm run typecheck`
  points at every line of the page to change. In the live view, one page
  load is a single trace: gateway, web, api, database.
- **Coordinate a change across services with a saga.** Drop a **Saga
  orchestrator**, connect it to a database and to the services whose data
  one business action changes, and generate. `app/sagas.py` gets an example
  saga: each `Step` calls a service and names the call that undoes it. The
  example targets the scaffold's `/items` routes, which this project
  replaced with links, so write your steps against your own routes instead;
  an undo that deletes a link needs a `DELETE` route on `api`, which you add.
  Route the gateway to the orchestrator (Route prefix `/orders`, Strip
  prefix on), start a saga with `POST localhost:8080/orders/sagas/<name>`
  and follow it with `GET localhost:8080/orders/sagas/<id>`: when a later
  step fails, the history shows completed steps undone in reverse. Turn on
  **Idempotency keys** on each participant first; the design review tells
  you why.
- **Serve reads from their own model (CQRS).** Add a **Kafka** block and
  connect `api` to it (topic `link-events`, delivery: outbox), then drop a
  **Read model** and connect it to a database and to the same topic (mode:
  consume). Generate. Generating doesn't change your routes: in
  `create_link`, call the generated `send_link_events(...)` with
  `session=session`, a `key` and a `message_id` before the commit, so the
  event exists exactly when the link does. Then rewrite `apply` in the
  read model's `app/projection.py`: its scaffold expects the item events of
  a fresh service. `GET /projection/status` shows how far behind it is, and
  `POST /projection/rebuild` replays the topic after you change its tables.
- **Raise `api` replicas to 4**, run again, and compare p95 on `api` under
  the same load (for example, a shell loop of `curl` in several terminals).

---

## Reference: the finished project

- Design: [`examples/shortlinks/system.yaml`](../examples/shortlinks/system.yaml)
- Your code: `examples/shortlinks/services/*/app/` and `migrations/versions/`
- Test that keeps this tutorial honest: [`e2e/tutorial.ts`](../e2e/tutorial.ts),
  run with `npm run e2e:tutorial`
