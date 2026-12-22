# Tomato · Order dispatch and live tracking

[![Backend checks](https://github.com/Sachindrapandeyyy/Tomato-live-order-dispatch-and-live-tracking-backend-/actions/workflows/ci.yml/badge.svg)](https://github.com/Sachindrapandeyyy/Tomato-live-order-dispatch-and-live-tracking-backend-/actions/workflows/ci.yml)
[![Node.js 24](https://img.shields.io/badge/Node.js-24-417e38)](https://nodejs.org/)
[![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-336791)](https://www.postgresql.org/)
[![Apache 2.0](https://img.shields.io/badge/license-Apache_2.0-blue)](LICENSE)

Tomato takes a paid food order from restaurant acceptance through delivery. A durable queue dispatches ready orders to nearby riders. Customers see the assigned rider, status and an updated ETA over Server-Sent Events.

[Hosted Swagger UI](https://tomato-dispatch.vercel.app/docs) · [OpenAPI JSON](https://tomato-dispatch.vercel.app/docs/json) · [Database readiness](https://tomato-dispatch.vercel.app/health/ready)

**Start here** · [Vercel setup](docs/operations.md#deploy-on-vercel) · [Run locally](#run-locally) · [API contract](#api-contract) · [Dispatch walkthrough](#dispatch-walkthrough) · [Tests and load results](#tests-and-load-results) · [Operations](docs/operations.md)

## Run locally

Use Node.js 24, npm and Docker Compose v2. Run these commands from the repository root.

```sh
npm ci
npm run setup
docker compose up --build --wait
npm run demo
```

Open [Swagger UI](http://127.0.0.1:3000/docs) or [OpenAPI JSON](http://127.0.0.1:3000/docs/json). The [demo](scripts/demo.ts) creates actors, opens an authenticated SSE stream, signs a payment, waits for a real offer, accepts it, moves the rider, asks support for an update and completes delivery.

```text
PLACED     paid=false  assigned=false  eta_seconds=null
PLACED     paid=true   assigned=false  eta_seconds=null
ACCEPTED   paid=true   assigned=false  eta_seconds=null
READY      paid=true   assigned=false  eta_seconds=null
READY      paid=true   assigned=true   eta_seconds=510
PICKED_UP  paid=true   assigned=true   eta_seconds=420
PICKED_UP  paid=true   assigned=true   eta_seconds=308
PICKED_UP  paid=true   assigned=true   eta_seconds=86
DELIVERED  paid=true   assigned=true   eta_seconds=0
```

`npm run setup` generates private database and JWT secrets and preserves an existing `.env`. **This local profile enables evaluation.** It accepts the public test webhook secret and allows anonymous actor creation. Compose binds both ports to loopback. Use an isolated database and follow the [deployment guide](docs/operations.md) before exposing the service.

For native development, start only PostgreSQL with `docker compose up -d --wait postgres`, then use `npm run dev`. With an existing PostgreSQL 17 server, set `DATABASE_URL` and `TEST_DATABASE_URL` in `.env`. The latter must name a separate database ending in `_test`. The server applies migrations on startup.

## Architecture

```mermaid
flowchart LR
  C[Customer] -->|JWT| API[Fastify API]
  K[Restaurant] -->|Status| API
  P[Payment provider] -->|Signed bytes| API
  R[Rider] -->|GPS, inbox, accept| API
  API -->|Order and job in one transaction| PG[(PostgreSQL)]
  W[Dispatch workers] -->|Claim due jobs| PG
  W -->|Reserve slots and set deadlines| PG
  PG -->|NOTIFY after commit| S[SSE gateway]
  S -->|Read current snapshot| PG
  S -->|Status, position, ETA| C
  API --> T[Support tools]
  T -->|Owner-scoped reads| PG
```

One TypeScript service runs the API, worker loops and tracking gateway. PostgreSQL owns queue state, order history, payment receipts, rider positions and capacity reservations. An HTTP request can enqueue work but never runs the rider search. Instances share the same database and can process jobs concurrently.

**Vercel** uses the same order, assignment and tracking logic. The [HTTP function](api/index.ts) publishes the order ID to Vercel Queues before committing `READY`. A [queue function](api/dispatch.ts) waits for the order lock, checks the database deadline and schedules the next attempt. On a failed publish the transaction rolls back and the restaurant can retry. PostgreSQL enforces exclusivity in both deployment modes.

| Responsibility | Implementation |
| --- | --- |
| Role checks, validation, errors and OpenAPI | [HTTP primitives](src/http.ts) · [Application](src/app.ts) |
| Legal transitions and scoped reads | [Order service](src/orders/service.ts) · [Order view](src/orders/view.ts) |
| Payment authenticity and deduplication | [Webhook](src/payments.ts) |
| Offer production, acceptance and route planning | [Worker](src/dispatch/worker.ts) · [Rider API](src/dispatch/riders.ts) · [Reservations and GPS](src/dispatch/service.ts) · [Planner](src/dispatch/route.ts) |
| Tracking and evidence-based support | [SSE](src/tracking.ts) · [Support](src/support/routes.ts) |
| Physical data constraints and migrations | [Schema](db/001_initial.sql) · [Active route query](db/002_route.sql) |

## API contract

Use `Content-Type: application/json` for JSON requests and `Authorization: Bearer <token>` for authenticated routes. Amounts are positive integers in minor currency units. IDs are UUIDs except for provider event IDs. Coordinates use decimal degrees.

### Evaluation actors

```sh
curl -s http://127.0.0.1:3000/api/eval/actors \
  -H 'Content-Type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}'
```

The response has `riders: [{id, token, capacity}]`, `restaurants: [{id, token}]` and `customers: [{id, token}]`. Copy a token into **Authorize** in Swagger UI. Tokens last 24 hours. Evaluation riders start online at `near`, restaurants use it as pickup, and customers use it as the default drop-off. Send rider positions every five seconds. With `ENABLE_EVAL` disabled this endpoint is absent.

### Order lifecycle

| Method and path | Caller | Request or response |
| --- | --- | --- |
| `POST /api/orders` | Customer | `Idempotency-Key` header and `{"restaurant_id":"<uuid>","total":34900,"delivery_location":{"lat":12.98,"lng":77.6}}` |
| `POST /api/payments/webhook` | Signed provider | See [payment verification](#payment-verification) |
| `POST /api/orders/:id/status` | Authorized actor | `{"status":"ACCEPTED"}` or another legal target |
| `GET /api/orders/:id` | Participant or admin | Full order including `id`, `status`, `total`, `paid`, `rider_id`, `rider_location` and `eta_seconds` |
| `POST /api/riders/:id/location` | That rider | `{"lat":12.972,"lng":77.591}` |
| `GET /api/riders/:id/offers` | That rider | `{"offers":[{"offer_id":"<uuid>","order_id":"<uuid>"}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | That rider | No body required. An empty JSON object `{}` is also accepted. Returns the assigned order |
| `GET /api/riders/:id/route` | That rider | Ordered pickups and drop-offs with cumulative ETA |
| `GET /api/orders/:id/track` | Owning customer or admin | Authenticated SSE snapshots |
| `POST /api/support/ask` | Owning customer or admin | `{"order_id":"<uuid>","question":"Why is it late?"}` |
| `GET /api/admin/orders/:id/delay` | Admin | Operational classification and supporting evidence |
| `POST /api/admin/actors` | Admin | `{"role":"rider","near":{"lat":12.97,"lng":77.59},"capacity":2}` |

Order creation derives the customer from the JWT. The optional `delivery_location` defaults to the customer's registered coordinates. A new key returns `201`. The same customer, key and payload return the same order with its current state and `200`. Reusing that key for a different payload returns `409`. A unique database key and a canonical request digest enforce these semantics under concurrency.

| From | To | Who can perform it |
| --- | --- | --- |
| `PLACED` | `ACCEPTED` | Owning restaurant after verified payment |
| `ACCEPTED` | `READY` | Owning restaurant |
| `READY` | `PICKED_UP` | Assigned rider after accepting an offer |
| `PICKED_UP` | `DELIVERED` | Assigned rider |
| `PLACED` | `CANCELLED` | Owning customer or restaurant |
| `ACCEPTED`, `READY` | `CANCELLED` | Owning restaurant |

Admins can perform the listed transitions with the same payment and assignment prerequisites. Acceptance by a rider sets `rider_id` while the order remains `READY`. Delivery and cancellation are terminal. Neither refunds nor price calculation are modeled by the mock provider.

Failures use one JSON envelope, for example `{"error":{"code":"CONFLICT","message":"Payment is required before acceptance","request_id":"req-7"}}`. Expect `400` for invalid input, `401` for invalid credentials or signatures, `403` for role violations, `404` for absent or unrelated orders, `409` for conflicts and `429` for throttling.

### Payment verification

The provider signs the exact UTF-8 request body. See the executable [client](scripts/client.ts).

```json
{"id":"evt_001","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":34900}}
```

```text
X-Signature: t=<unix-seconds>,v1=<hex digest>
digest = HMAC-SHA256(secret, ASCII(t + ".") || raw_request_bytes)
```

The server checks the digest in constant time, rejects timestamps more than 300 seconds away, locks the order, matches the total and inserts a receipt. Provider event IDs and paid order IDs are both unique. The first payment returns `200`. Replays return `409` with no further side effects. Payment marks the order paid. The restaurant then explicitly accepts it.

### Tracking and support

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  "http://127.0.0.1:3000/api/orders/$ORDER_ID/track"
```

Each `data:` frame contains the same JSON snapshot as the order read. An initial snapshot arrives immediately. On Docker, committed changes trigger refreshes through `LISTEN/NOTIFY`. The stream schedules a fresh read at the GPS expiry deadline and closes at JWT expiry. On Vercel, each active stream reads a snapshot every 750 ms and closes after at most 270 seconds. Reconnect with the bearer token until a terminal status arrives. Both profiles send 10-second heartbeats. A reconnect returns current state. Rapid updates may coalesce. Terminal states hide GPS and close the stream.

ETA follows the rider's planned stops with a 1.25 street-distance factor, an assumed speed of 18 km/h, 90 seconds per pickup and 30 seconds per handoff. It is `null` without a fresh assigned rider, zero on delivery and `null` on cancellation. The planner evaluates all legal sequences for two orders. Larger loads use the nearest legal next stop.

Support routes questions to `track_order` or `explain_delay`. A small local intent classifier works offline. With `OPENAI_API_KEY`, [function calling](https://developers.openai.com/api/docs/guides/function-calling/) selects one of the same read-only tools. The server binds the actor and order, reads current data and renders the answer. Model text never supplies an order status. The ops endpoint uses the same [classification rules](src/support/routes.ts), including dispatch wait, stale GPS, long preparation and long transit. It cannot attribute a delay to traffic or kitchen conditions without evidence.

## Dispatch walkthrough

**How do two workers avoid assigning one order twice?** Moving to `READY` writes the order, audit row and durable job in one transaction. Each worker locks a due job and its order using `FOR UPDATE SKIP LOCKED`. It searches for the nearest fresh rider with an available slot and locks that slot. Two partial unique indexes enforce one active offer per order and one active offer per rider slot. A pending offer already consumes capacity. Losing a reservation race causes a retry.

**Why can a rider never exceed capacity?** Each rider owns numbered slots. A foreign key and a check constraint bind the slot number to the rider's configured capacity. Offers must reference a real slot. Acceptance keeps that slot occupied. Expiry, cancellation and delivery release it transactionally.

**What happens at 30 seconds?** The job's next due time is the offer deadline. Acceptance locks the order and checks `expires_at > clock_timestamp()` in PostgreSQL. At or after expiry it returns `409`, even if the worker has been stopped. The next worker expires the reservation and tries another rider. Untried eligible riders take priority, nearest first. If everyone has already been tried, the oldest timeout goes first, subject to a 60-second per-order cooldown. Native workers back off from 250 ms to two seconds after empty searches. The hosted worker uses delayed queue messages and backs off further for long periods without eligible riders.

**How do location writes scale?** One upsert replaces each rider's latest point and receipt time. It compares database statement start times so a lock wait cannot turn an older write into a newer ping. Admin-provisioned riders become eligible only after their first ping. Offline riders see an empty inbox until they send a fresh ping. The table grows with riders, independent of ping count. A GiST bounding-box filter narrows the candidate set before exact spherical distance and a 60-second freshness filter. The normal search radius is 5 km. With at least 25 due jobs, it expands to 7.5 km. Both radii are configurable. The service sends notifications only for the rider's active orders.

## Tests and load results

```sh
npm run check
npm run test:replicas
npm run simulate
npm run simulate -- 300 100
npm run simulate -- 300 100 --paced
```

`check` runs Biome, strict TypeScript compilation and 36 tests. The [integration suite](tests/api.test.ts) creates a random schema in the test database. It includes a real 30-second worker restart test, concurrent creation and acceptance, cancellation races, webhook replay, duplicate queue deliveries, publication failure, pooled SSE reconnection, access checks, cross-instance support limits, SSE, batching and surge. The [domain suite](tests/domain.test.ts) checks all 36 state pairs and exercises model tool selection with a stub. The [hosted entry point test](tests/hosted.test.ts) exercises cold starts and a full streamed delivery over loopback HTTP with PostgreSQL. It substitutes an in-process publisher for the managed queue transport.

`npm run test:replicas` runs the [cross-process test](tests/replicas.ts) in a fresh test schema. A loopback proxy alternates requests across two independent API processes, each with six workers. The test runs the SSE demo and two bursts of 300 and 200 orders. It checks 501 deliveries against their completed offers, rider IDs, payments and status history and verifies the queue is empty. It needs no running application or public endpoint.

A separate Vercel evaluation run used 100 moving riders with capacity two. The HTTP simulator delivered 300 orders in 20.108 seconds, rejected 300 competing accepts and recorded a peak rider load of two. Reading each order again confirmed payment, delivery, the same rider and zero remaining ETA. This measured a short burst on an isolated evaluation deployment. See the [deployment checks](docs/operations.md#deploy-on-vercel) to reproduce it.

One local Windows run with Node 24, PostgreSQL 17, four workers and capacity two produced the following results.

| Orders | Moving riders | Delivered | Duplicate accepts rejected | Peak load | READY to accept p50 / p95 | Elapsed |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 200 | 100 | 200 | 200 | 2 | 1.02 s / 1.52 s | 10.10 s |
| 300 | 100 | 300 | 300 | 2 | 1.20 s / 5.06 s | 15.88 s |

The [simulator](scripts/simulate.ts) uses only HTTP, sends moving GPS pings every five seconds and races two accept requests per offer. It asserts exactly one success and one rejection, checks active loads and verifies every delivery. Simulated delivery holds each slot for five seconds. The larger burst must wait for capacity to reopen. Latency starts immediately before the READY request and includes polling and both acceptance responses. These short local runs do not establish sustained daily capacity.

Use `--paced` to spread order creation across 105 seconds with 900 ms inbox polling. The default burst uses up to 20 producers with 400 ms polling. Both modes enforce a 120-second deadline. After the timed run, each customer reads back their order. The simulator checks the order ID, total, payment flag, assigned rider, delivered status and final ETA. The `verified_customer_reads` count appears only after all checks succeed.

Use an isolated evaluation database. Earlier seeded riders stay eligible for 60 seconds after their last ping. Wait for them to expire between runs or change `SIM_LAT` and `SIM_LNG`. Use `BASE_URL` to target another instance.

[Operations and deployment](docs/operations.md) · [CI workflow](.github/workflows/ci.yml) · [Apache 2.0 license](LICENSE)
