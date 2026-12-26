# Tomato · Order dispatch and live tracking

[![Backend checks](https://github.com/Sachindrapandeyyy/Tomato-live-order-dispatch-and-live-tracking-backend-/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Sachindrapandeyyy/Tomato-live-order-dispatch-and-live-tracking-backend-/actions/workflows/ci.yml)
[![Node.js 24](https://img.shields.io/badge/Node.js-24-417e38)](package.json)
[![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-336791)](compose.yaml)
[![Apache 2.0](https://img.shields.io/badge/license-Apache_2.0-blue)](LICENSE)

Tomato assigns ready food orders to nearby riders and streams delivery progress to customers. A background worker selects the rider. PostgreSQL reserves capacity, enforces the offer deadline and prevents duplicate assignments when workers race.

**[Live API docs](https://tomato-dispatch.vercel.app/docs)** · [OpenAPI JSON](https://tomato-dispatch.vercel.app/docs/json) · [Readiness](https://tomato-dispatch.vercel.app/health/ready) · [Quick start](#run-locally) · [Test logins](#test-logins) · [Feature status](#feature-status) · [AI usage log](#ai-usage-log) · [Architecture](ARCHITECTURE.md) · [Operations](docs/operations.md)

| Delivery rule | Default behavior |
| --- | --- |
| Matching | Nearest eligible rider within 5 km. At 25 due jobs the search expands to 7.5 km. |
| Capacity | Each pending or accepted offer occupies one physical slot. A rider with two slots can share a route across two orders. |
| Offer expiry | The rider has 30 seconds. A late claim returns `409`, even if the next offer has yet to arrive. |
| Tracking | Riders send GPS every 5 seconds. After 60 seconds of silence, customers see no position or ETA until a fresh ping arrives. |

## Run locally

Use **Node.js 24**, npm and Docker Compose v2. From a fresh checkout, run the following commands.

```sh
git clone https://github.com/Sachindrapandeyyy/Tomato-live-order-dispatch-and-live-tracking-backend-.git tomato
cd tomato
npm ci
npm run setup
docker compose up --build --wait
npm run demo
```

Open [local Swagger UI](http://127.0.0.1:3000/docs). The [demo](scripts/demo.ts) creates a customer, restaurant and rider, opens an authenticated stream, signs a mock payment, accepts a real offer and completes delivery. It also asks support for the current order status.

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

These are example snapshots for the demo coordinates. Payment leaves the order `PLACED` until the restaurant accepts it. The rider's acceptance sets `rider_id` while the order stays `READY` until pickup.

`npm run setup` reads [`.env.example`](.env.example), generates a local database password and JWT signing key and preserves any existing `.env`. Compose binds the API to `127.0.0.1:3000` and PostgreSQL to `127.0.0.1:54329`. Use `docker compose down` to stop both services and keep the database volume. For native development, start only the database with `docker compose up -d --wait postgres` and run `npm run dev`.

> [!IMPORTANT]
> The hosted demo and local setup use **evaluation mode**. Anyone can create test actors and sign mock payments using the public test secret. Use synthetic data only. Before handling private data, disable `ENABLE_EVAL`, replace `WEBHOOK_SECRET` and review the [deployment boundaries](docs/operations.md#deployment-boundaries).

## API contract

The hosted base URL is `https://tomato-dispatch.vercel.app`. Paths below include the `/api` prefix. Send JSON with `Content-Type: application/json` and authenticate with `Authorization: Bearer <token>`. Amounts are positive integers in minor units. Timestamps use UTC. Coordinates are decimal degrees.

### Test logins

Use `POST /api/eval/actors` with `ENABLE_EVAL=true` to create test accounts. Each response contains fresh bearer tokens valid for 24 hours. No shared password or registration is needed.

**On the hosted API**, open [Swagger UI](https://tomato-dispatch.vercel.app/docs) in a private window. Expand `POST /api/eval/actors`, select **Try it out**, paste the JSON from the example below and execute. Copy one returned `token` into **Authorize** without the `Bearer` prefix. Log out in Swagger before switching roles. Tokens only work in the environment that issued them.

| Role | Credentials | First check |
| --- | --- | --- |
| Customer | `customers[0].token` | Place an order using `restaurants[0].id` and a fresh idempotency key. |
| Restaurant | `restaurants[0].token` | Accept the paid order and mark it ready. |
| Rider | `riders[0].token` | Send GPS for `riders[0].id` and check that rider’s offers. |
| Admin | In your own Compose environment run `docker compose exec api npm run admin` for a one-hour token. | Inspect a local order through `GET /api/admin/orders/:id/delay`. The public actor hook cannot create admins. |

The following example uses the local API. The JSON after `-d` is the request body for Swagger. For a complete signed order and tracking session, run `npm run demo`.

```sh
curl -sS http://127.0.0.1:3000/api/eval/actors \
  -H 'Content-Type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}'
```

Each entry in `riders` has `id`, `token` and `capacity`. Entries in `restaurants` and `customers` have `id` and `token`. Evaluation riders start online at `near`. The same coordinates define restaurant pickup and the customer's default drop-off.

### Place an order

`POST /api/orders` requires a customer JWT and an `Idempotency-Key` header of 1–128 printable ASCII characters without spaces. In a POSIX shell, set `CUSTOMER_TOKEN` and `RESTAURANT_ID` from the previous response. Repeat the request with the same key to test idempotency.

```sh
curl -i http://127.0.0.1:3000/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: lunch-001' \
  -d "{\"restaurant_id\":\"$RESTAURANT_ID\",\"total\":34900,\"delivery_location\":{\"lat\":12.98,\"lng\":77.6}}"
```

The first request returns `201`. A retry with the same customer, key and payload returns the current order with `200` and the same ID. Changing the payload returns `409`. Save the response's `id` as `ORDER_ID`. Order snapshots include `status`, `total`, `paid`, `rider_id`, `rider_location` and `eta_seconds`.

### Payment verification

The mock provider sends `POST /api/payments/webhook` with the following shape. Use the saved order ID and match the order total.

```json
{"id":"evt_001","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":34900}}
```

```text
X-Signature: t=<unix-seconds>,v1=<hex digest>
digest = HMAC-SHA256(secret, ASCII(t + ".") || raw_request_bytes)
```

Use `whsec_aiopen_r2_test` only in evaluation. The [example signer](scripts/client.ts) signs the exact UTF-8 bytes it sends. Changing whitespace after signing invalidates the signature. The [webhook](src/payments.ts) rejects timestamps more than 300 seconds from server time. First success returns `200`. Replaying a payment returns `409` without a second receipt.

<details>
<summary>Sign and send a local test payment with Node.js 24</summary>

Run this in the same POSIX shell after setting `ORDER_ID`. It uses the total from the example above. The exact same string is signed and sent.

```sh
node --input-type=module - "$ORDER_ID" <<'JS'
import { createHmac, randomUUID } from 'node:crypto'

const raw = JSON.stringify({
  id: randomUUID(),
  type: 'payment.succeeded',
  data: { order_id: process.argv[2], amount: 34900 }
})
const t = Math.floor(Date.now() / 1000)
const signature = createHmac('sha256', 'whsec_aiopen_r2_test')
  .update(t + '.' + raw)
  .digest('hex')
const response = await fetch('http://127.0.0.1:3000/api/payments/webhook', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Signature': 't=' + t + ',v1=' + signature
  },
  body: raw
})
console.log(response.status, await response.json())
JS
```

Expect `200 { ok: true }`. Use the owning restaurant's token for `ACCEPTED` and `READY` in Swagger UI.

</details>

### Order lifecycle

Use `POST /api/orders/:id/status` with a body such as `{"status":"ACCEPTED"}`. An administrator can perform the listed transitions with the same payment and assignment prerequisites.

| From | To | Authorized caller and required condition |
| --- | --- | --- |
| `PLACED` | `ACCEPTED` | Owning restaurant after successful payment |
| `ACCEPTED` | `READY` | Owning restaurant. This queues dispatch. |
| `READY` | `PICKED_UP` | Assigned rider after accepting the offer |
| `PICKED_UP` | `DELIVERED` | Assigned rider |
| `PLACED` | `CANCELLED` | Owning customer or restaurant |
| `ACCEPTED`, `READY` | `CANCELLED` | Owning restaurant |

Delivery and cancellation are terminal. Cancellation releases any reservation. The mock payment provider has no refund event.

### Rider, tracking and support endpoints

| Method and path | Caller | Contract |
| --- | --- | --- |
| `POST /api/riders/:id/location` | That rider | Send `{"lat":12.972,"lng":77.591}` every five seconds. |
| `GET /api/riders/:id/offers` | That rider | Returns `{"offers":[{"offer_id":"<uuid>","order_id":"<uuid>"}]}`. |
| `POST /api/riders/:id/offers/:offerId/accept` | That rider | Send no body or `{}`. A successful claim returns the assigned order. |
| `GET /api/riders/:id/route` | That rider | Ordered pickups and drop-offs with cumulative ETAs. |
| `GET /api/orders/:id` | Owning customer, restaurant, assigned rider or admin | Current order snapshot. |
| `GET /api/orders/:id/track` | Owning customer or admin | Server-Sent Events with full order snapshots. |
| `POST /api/support/ask` | Owning customer or admin | Send `{"order_id":"<uuid>","question":"Why is it late?"}`. |
| `GET /api/admin/orders/:id/delay` | Admin | Operational delay classification and evidence. |
| `POST /api/admin/actors` | Admin | Provision one actor, for example `{"role":"rider","near":{"lat":12.97,"lng":77.59},"capacity":2}`. |

Follow a customer's order from a second terminal with the same token and order ID.

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  "http://127.0.0.1:3000/api/orders/$ORDER_ID/track"
```

Each `data:` frame has the same shape as the order read. The stream sends an initial snapshot, changes and 10-second heartbeat comments. Close the client after `DELIVERED` or `CANCELLED`. For an earlier disconnect, reconnect with a valid token to obtain the current state. Vercel streams close after at most 270 seconds.

Support chooses `track_order` or `explain_delay`. Both tools read the authorized order. A local classifier runs without an API key. The optional model can select a tool, while server code supplies the status, location and ETA. See [support decisions](ARCHITECTURE.md#support-and-delay-classification).

### Errors and retries

```json
{"error":{"code":"CONFLICT","message":"Payment is required before acceptance","request_id":"req-7"}}
```

| HTTP | Client action |
| --- | --- |
| `400` | Correct the payload, coordinates or headers. |
| `401`, `403` | Check the token, role or webhook signature. |
| `404` | Check the ID and actor. Reads hide orders belonging to another account. |
| `409` | Read the current order or rider inbox. An expired offer ID cannot be reused. |
| `429` | Back off. Support permits 60 questions per actor per minute across replicas. |
| `503` | Check [readiness](https://tomato-dispatch.vercel.app/health/ready). For `QUEUE_UNAVAILABLE`, retry the rolled-back `READY` transition. |

## Dispatch walkthrough

```mermaid
flowchart LR
    K[Restaurant] -->|READY| A[Order API]
    A -->|Enqueue| J[(Dispatch jobs)]
    W[Worker] -->|Claim due job| J
    W -->|Reserve slot| O[(Offers)]
    R[Rider] -->|Read and accept| A
    A -->|Check deadline| O
```

A restaurant request writes a durable job. A separate worker finds the nearest eligible rider and reserves one slot. The database enforces one active offer per order and one load per slot. A rider who accepts after the deadline receives `409`, even when the worker is delayed.

- [Why duplicate workers cannot double-assign an order](ARCHITECTURE.md#concurrent-dispatch)
- [How a 30-second timeout moves the offer to another rider](ARCHITECTURE.md#deadlines-and-reassignment)
- [How GPS writes, batching and ETA scale](ARCHITECTURE.md#location-and-routing)
- [Docker and Vercel deployment guide](docs/operations.md)

## Feature status

| Area | Status and evidence | Boundary |
| --- | --- | --- |
| Orders, roles and mock payments | Live. [API tests](tests/api.test.ts) cover ownership, concurrent retries, invalid transitions and payment replay. | The mock provider handles successful payments only. |
| Dispatch and GPS | Live. [Two-process tests](tests/replicas.ts) audit capacity and assignment. [Live runs](#measured-on-vercel) used 100 riders. | Sustained peak traffic still needs a longer test. |
| Tracking and support | Live. [Demo](scripts/demo.ts) follows a delivery through SSE and asks support for the current status. | ETA uses a route estimate. Clients must reconnect when a Vercel stream closes. |
| Batching, surge and rate limits | Live. [Integration tests](tests/api.test.ts) cover the two-order route, wider search radius and shared support quota. | General HTTP rate limits apply per instance. |

## AI usage log

The developer supplied the brief, chose the deployment target and requested repeated checks against the scoring criteria. OpenAI Codex generated substantial implementation, tests and documentation and ran the deployment and verification commands. The entries below summarize the work and how the results were checked. Dates use IST.

| Date | Development work with Codex | Verification |
| --- | --- | --- |
| 21 Dec 2026 | Implemented the API, PostgreSQL schema, worker, tracking and support. Reviewed rider rotation, stale GPS and racing claims. | Exercised concurrent workers and independent API processes against PostgreSQL. |
| 22 Dec 2026 | Adapted the worker to Vercel Queues, fixed dispatch publication and shared support quotas, and handled empty acceptance requests. | Tested signed payments, delayed offers and streaming on Vercel. Ran the [paced and burst simulations](#measured-on-vercel). |
| 23 Dec 2026 | Documented test access and architecture. Added regression tests for a shared payment event, a late rider racing a replacement, and the evaluation quota. Isolated each test's server state. | Checked a clean clone and the live OpenAPI contract. Repeated the paced simulation and verified all 300 customer reads. |
| 24 Dec 2026 | Fixed the simulator so it checks ownership before sending a claim and stops pending work on failure. Added tests for a hosted restart and a model outage during cancellation. | Replayed an unrelated offer against a local test server and confirmed zero claim requests. Ran a paced Vercel simulation and a separate mixed load test on local PostgreSQL. |
| 26 Dec 2026 | Added recovery tests for delayed queue messages and pooled tracking. | Simulated a failed follow-up after reservation and verified that retry preserved the original expiry. Held the only database connection through multiple tracking polls and verified one waiting refresh and a final cancellation event. |

**AI in the running service.** The [question classifier](src/support/router.ts) selects `track_order` or `explain_delay`. The [server](src/support/routes.ts) checks ownership and reads the actual order. The public evaluation uses the local classifier. The optional remote model path was tested with a simulated provider response.

## Tests and load results

Run the checks from the repository root after starting Compose. The test suites use disposable schemas in `TEST_DATABASE_URL`, which must name a database ending in `_test`. The demo and simulator write synthetic orders to the API selected by `BASE_URL`, defaulting to `http://127.0.0.1:3000`.

| Command | What it verifies |
| --- | --- |
| `npm run check` | Biome, strict TypeScript and 44 [automated tests](tests) covering the domain, HTTP API, simulator and hosted entry point. |
| `npm run test:replicas` | Two processes serving alternating requests. Audits 501 deliveries, receipts, histories, offers and remaining jobs. |
| `npm run simulate` | Default workload of 200 orders and 100 moving riders. |
| `npm run simulate -- 300 100` | Burst with up to 20 concurrent order producers and 400 ms inbox polling. |
| `npm run simulate -- 300 100 --paced` | One order every 350 ms over about 105 seconds, with 900 ms inbox polling. |

Use an isolated evaluation database. Wait at least 60 seconds after the previous fleet's last ping or set different `SIM_LAT` and `SIM_LNG` values between simulations. Otherwise, an older rider can receive an offer intended for the new workload. The [simulator](scripts/simulate.ts) checks each offer against its own orders before accepting it. An unrelated offer stops the run. Requests already committed by the server remain in the evaluation database.

### Measured on Vercel

These December 2026 runs targeted [server revision 2b75251](https://github.com/Sachindrapandeyyy/Tomato-live-order-dispatch-and-live-tracking-backend-/tree/2b752515cc0a48ad1f5fa7606317e34330251974), 100 moving riders, capacity two and a 120-second deadline. The [simulator](scripts/simulate.ts) races two accept requests per offer and holds each simulated delivery for five seconds.

| Date (IST) | Workload | Delivered | Elapsed | READY to accept p50 / p95 | Rejected duplicate claims | Peak load |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 22 Dec | Paced | 300 / 300 | 112.531 s | 1.115 s / 1.539 s | 300 | 2 |
| 22 Dec | Burst | 300 / 300 | 20.507 s | 0.863 s / 2.850 s | 300 | 2 |
| 23 Dec | Paced | 300 / 300 | 112.997 s | 1.077 s / 1.543 s | 300 | 2 |
| 24 Dec | Paced | 300 / 300 | 113.433 s | 1.110 s / 1.584 s | 300 | 2 |
| 26 Dec | Paced | 300 / 300 | 112.344 s | 1.151 s / 1.975 s | 300 | 2 |

Latency includes the `READY` request, inbox polling and both claim responses. After the timed runs, all 1,500 customer reads matched the order ID, total, payment, rider, delivery status and zero remaining ETA. These short workloads measure dispatch under contention. Sustained capacity at 50,000 orders per day requires a longer test with representative peaks and concurrent streams.

[Architecture](ARCHITECTURE.md) · [Configuration](docs/operations.md#configuration) · [CI workflow](.github/workflows/ci.yml) · [Apache License 2.0](LICENSE)
