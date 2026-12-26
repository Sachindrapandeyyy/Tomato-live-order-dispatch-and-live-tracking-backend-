# Tomato · Live order dispatch and tracking

[![Backend checks](https://github.com/Sachindrapandeyyy/Tomato-live-order-dispatch-and-live-tracking-backend-/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Sachindrapandeyyy/Tomato-live-order-dispatch-and-live-tracking-backend-/actions/workflows/ci.yml)
[![Node.js 24](https://img.shields.io/badge/Node.js-24-417e38)](package.json)
[![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-336791)](compose.yaml)
[![Apache 2.0](https://img.shields.io/badge/license-Apache_2.0-blue)](LICENSE)

When a restaurant marks food ready, Tomato offers the order to the nearest eligible rider. The Fastify API queues the work. A separate TypeScript worker reserves capacity in PostgreSQL. Customers can follow the rider, see an updated ETA and ask what is delaying delivery.

**[Try the live API](https://tomato-dispatch.vercel.app/docs)** · [OpenAPI JSON](https://tomato-dispatch.vercel.app/docs/json) · [Readiness](https://tomato-dispatch.vercel.app/health/ready) · [Architecture](ARCHITECTURE.md) · [Deployment guide](docs/operations.md)

In the [26 Dec 2026 Vercel simulation](#measured-on-vercel), 100 moving riders delivered **300 of 300 orders in 112.344 seconds**. The API rejected all 300 duplicate claims. No rider carried more than two orders, and all 300 customer reads matched the assigned rider.

| I want to… | Start here |
| --- | --- |
| Try an order in my browser | [Test logins and Swagger walkthrough](#test-logins) |
| Watch a delivery from payment to drop-off | [Run the local demo](#run-locally) |
| Integrate a client | [Endpoint reference](#api-contract) · [Signed payment](#payment-verification) · [Live tracking](#live-tracking) |
| Review the implementation | [Feature status](#feature-status) · [Reproduce the tests](#tests-and-load-results) · [AI usage log](#ai-usage-log) |

> [!IMPORTANT]
> **Use synthetic data only.** The public demo issues test accounts and accepts payments signed with the challenge's public test key. Keep real credentials, personal information and real payments out of this environment.

## Test logins

Open [Swagger UI](https://tomato-dispatch.vercel.app/docs) in a private window. No signup or shared password is needed. For each request, choose **Try it out**, enter the values and select **Execute**.

**1. Create test accounts.** Run `POST /api/eval/actors` with this JSON.

```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 13.10, "lng": 77.59 },
  "rider_capacity": 2
}
```

Each actor has an `id` and a 24-hour `token`. Riders also have `capacity` and start online at `near`. These coordinates keep the walkthrough outside the simulator’s default search area.

Copy the **customer token** into **Authorize** without the `Bearer` prefix. Log out in Swagger before switching roles. Keep all requests in the same environment.

| Role | Use this credential | Scope |
| --- | --- | --- |
| Customer | `customers[0].token` | Place, read and track their orders, ask support and cancel before restaurant acceptance. |
| Restaurant | `restaurants[0].token` | Accept paid orders, mark food ready and cancel before pickup. |
| Rider | `riders[0].token` | Send GPS, claim personal offers and complete assigned deliveries. |
| Admin | Locally, run `docker compose exec api npm run admin` | One-hour token for provisioning, inspection and authorized transitions. The public hook cannot issue it. |

**2. Place an order as the customer.** In `POST /api/orders`, set `Idempotency-Key` to `lunch-001`. Replace the placeholder with `restaurants[0].id` from step 1.

```json
{"restaurant_id":"<restaurant UUID>","total":34900}
```

Save the returned `id`. The first request returns `201`, `status: PLACED` and `paid: false`. Repeat it unchanged to get `200` with the same ID. Change only the total to see `409` for conflicting key reuse.

**3. Ask support, then cancel.** Send this body to `POST /api/support/ask` with the order ID from step 2.

```json
{"order_id":"<order UUID>","question":"Why is it late?"}
```

Expect `tool: explain_delay`, `status: PLACED`, `delay_reason: AWAITING_PAYMENT` and a null ETA. Compare with `GET /api/orders/:id`. Finish with `POST /api/orders/:id/status` and `{"status":"CANCELLED"}`. For a paid delivery, start a fresh order with the demo below.

## Run locally

Use Git, **Node.js 24**, npm and Docker Compose v2. These commands work in PowerShell and POSIX shells.

```sh
git clone https://github.com/Sachindrapandeyyy/Tomato-live-order-dispatch-and-live-tracking-backend-.git tomato
cd tomato
npm ci
npm run setup
docker compose up --build --wait
npm run demo
```

Open [local Swagger UI](http://127.0.0.1:3000/docs). The [demo](scripts/demo.ts) creates fresh actors, opens an authenticated stream, signs a payment, drives a delivery and asks support for an update. Look for these changes in the stream.

| Event | Order status | What changes |
| --- | --- | --- |
| Payment confirmed | `PLACED` | `paid` becomes true. The restaurant can now accept. |
| Restaurant accepts, then marks ready | `ACCEPTED` → `READY` | The API queues a dispatch job. |
| Rider claims an offer | `READY` | `rider_id`, position and ETA appear. |
| Rider picks up and moves | `PICKED_UP` | GPS changes update the ETA. |
| Rider delivers | `DELIVERED` | ETA reaches zero, location clears and the stream closes. |

`npm run setup` generates private local values from [`.env.example`](.env.example) and preserves an existing `.env`. Compose binds the API to port `3000` and PostgreSQL to `54329` on loopback. Stop with `docker compose down` to keep the volume. For native development, start only PostgreSQL with `docker compose up -d --wait postgres` and run `npm run dev`. See [configuration](docs/operations.md#configuration) for overrides.

## Feature status

All seven core features are available on the [evaluation deployment](https://tomato-dispatch.vercel.app). The links below point to the checks and design decisions behind them.

| Feature | Observable behavior | Evidence |
| --- | --- | --- |
| M1 · Auth and API | Four JWT roles, ownership checks, strict JSON and a shared error format. | [HTTP tests](tests/api.test.ts) |
| M2 · Orders | Retries return the same order. Invalid transitions and unpaid acceptance fail. | [State machine](ARCHITECTURE.md#state-and-ownership) · [Domain tests](tests/domain.test.ts) |
| M3 · Locations | One latest position per rider, five-second pings and a 60-second freshness limit. | [Spatial search](ARCHITECTURE.md#location-and-routing) |
| M4 · Dispatch | A worker selects the nearest eligible rider within 5 km. A 30-second offer reserves a slot. | [Concurrency](ARCHITECTURE.md#concurrent-dispatch) · [Timeouts](ARCHITECTURE.md#deadlines-and-reassignment) |
| M5 · Tracking | Authorized customers receive order snapshots and route-based ETAs over Server-Sent Events (SSE). | [Stream handling](ARCHITECTURE.md#live-tracking) |
| M6 · Payments | The webhook verifies raw bytes, timestamp, amount and event identity. | [Payment handler](src/payments.ts) |
| M7 · Support | Two read-only tools report status and classify delays from order data. | [Decision rules](ARCHITECTURE.md#support-and-delay-classification) |
| G1, G2 · Verification | Concurrent workers, two API processes and a simulator with 200 orders and 100 riders by default. | [Run the checks](#tests-and-load-results) |
| Bonus · Batching, surge and limits | Shared two-order routes, a 7.5 km radius at 25 due jobs and a shared support quota. | [Integration tests](tests/api.test.ts) · [Limit scope](docs/operations.md#configuration) |

## Dispatch walkthrough

```mermaid
flowchart LR
    A[Restaurant marks READY] --> B[(Dispatch job)]
    B --> C[Worker finds rider]
    C --> D[Reserve one slot]
    D -->|Claim in time| E[Assign rider]
    D -->|Timeout| B
```

The worker runs outside the HTTP request. A pending offer already uses capacity. PostgreSQL allows one active offer per order and one per rider slot. A late claim returns `409` even if the replacement offer has yet to arrive. [Follow a reservation through the database](ARCHITECTURE.md#concurrent-dispatch).

## API contract

| Client setting | Value |
| --- | --- |
| Base URL | [https://tomato-dispatch.vercel.app](https://tomato-dispatch.vercel.app) or `http://127.0.0.1:3000` locally |
| Authentication | `Authorization: Bearer <token>` except for the evaluation hook and signed webhook |
| Requests | `Content-Type: application/json` for JSON bodies. Replace path parameters with bare UUIDs. |
| Units | Positive integer amounts in minor units, decimal degrees for coordinates, UTC for timestamps |

| Method and path | Caller | Contract |
| --- | --- | --- |
| `POST /api/eval/actors` | Public when `ENABLE_EVAL=true` | [Issue test tokens](#test-logins). Each role count is 0–500. Rider capacity is 1–10. |
| `POST /api/orders` | Customer | `restaurant_id` and `total` required. Optional `delivery_location` defaults to the customer’s coordinates. Send `Idempotency-Key` with 1–128 printable ASCII characters without spaces. |
| `POST /api/payments/webhook` | Mock provider | [Signed payment](#payment-verification) with the exact order total. |
| `POST /api/orders/:id/status` | Authorized actor | Send `{"status":"ACCEPTED"}` or another [legal transition](#order-lifecycle). |
| `GET /api/orders/:id` | Owning customer, restaurant, assigned rider or admin | Current order snapshot. |
| `GET /api/orders/:id/track` | Owning customer or admin | Server-Sent Events with full order snapshots. |
| `POST /api/riders/:id/location` | That rider | Send `{"lat":12.972,"lng":77.591}` every five seconds. |
| `GET /api/riders/:id/offers` | That rider | Returns `{"offers":[{"offer_id":"<uuid>","order_id":"<uuid>"}]}`. |
| `POST /api/riders/:id/offers/:offerId/accept` | That rider | Send no body or `{}`. A successful claim returns the assigned order. |
| `GET /api/riders/:id/route` | That rider | Ordered pickups and drop-offs with cumulative ETAs. |
| `POST /api/support/ask` | Owning customer or admin | Send `{"order_id":"<uuid>","question":"Why is it late?"}`. |
| `GET /api/admin/orders/:id/delay` | Admin | Operational delay classification and evidence. |
| `POST /api/admin/actors` | Admin | Provision one actor, for example `{"role":"rider","near":{"lat":12.97,"lng":77.59},"capacity":2}`. |

### Order lifecycle

An admin can perform the transitions below under the same payment and assignment rules.

| From | To | Authorized caller and required condition |
| --- | --- | --- |
| `PLACED` | `ACCEPTED` | Owning restaurant after successful payment |
| `ACCEPTED` | `READY` | Owning restaurant. This queues dispatch. |
| `READY` | `PICKED_UP` | Assigned rider after accepting the offer |
| `PICKED_UP` | `DELIVERED` | Assigned rider |
| `PLACED` | `CANCELLED` | Owning customer or restaurant |
| `ACCEPTED`, `READY` | `CANCELLED` | Owning restaurant |

Delivery and cancellation are terminal. Cancellation releases any reservation. The mock payment provider has no refund event.

### Payment verification

The mock provider sends `POST /api/payments/webhook` for an unpaid `PLACED` order. Use a new event ID and match the order total.

```json
{"id":"evt_001","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":34900}}
```

```text
X-Signature: t=<unix-seconds>,v1=<hex digest>
digest = HMAC-SHA256(secret, ASCII(t + ".") || raw_request_bytes)
```

Use `whsec_aiopen_r2_test` only in evaluation. The [example signer](scripts/client.ts) signs the exact UTF-8 bytes it sends. Changing whitespace after signing invalidates the signature. The [webhook](src/payments.ts) rejects timestamps more than 300 seconds from server time. First success returns `200`. Replaying a payment returns `409` without a second receipt.

<details>
<summary><strong>Try it locally</strong> · Create an order and send a signed payment with curl and Node.js</summary>

Use a POSIX shell or Git Bash with a fresh local evaluation stack. For PowerShell, `npm run demo` performs the whole flow. This example uses new actors, separate from the browser walkthrough.

```sh
curl -sS http://127.0.0.1:3000/api/eval/actors \
  -H 'Content-Type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}'
```

In the same shell, set `CUSTOMER_TOKEN` to `customers[0].token` and `RESTAURANT_ID` to `restaurants[0].id`.

```sh
curl -i http://127.0.0.1:3000/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: lunch-001' \
  -d "{\"restaurant_id\":\"$RESTAURANT_ID\",\"total\":34900,\"delivery_location\":{\"lat\":12.98,\"lng\":77.6}}"
```

Save the response's `id` as `ORDER_ID`. Run the signer in the same shell.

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

Expect `200` and `{"ok":true}`. Use the restaurant token in [local Swagger](http://127.0.0.1:3000/docs) to set `ACCEPTED`. Before setting `READY`, send a fresh location for one rider near the restaurant and keep pinging every five seconds. The initial test position expires after 60 seconds.

Check the inbox for the matching `order_id`. Both riders start at the same position, so check both inboxes if they are still online. Use the offered rider’s token, ID and `offer_id` to accept within 30 seconds. Use that rider to mark `PICKED_UP` and `DELIVERED`.

</details>

### Live tracking

Open a second POSIX terminal before moving the rider. Set `CUSTOMER_TOKEN` and `ORDER_ID` there to the values from your local order.

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  "http://127.0.0.1:3000/api/orders/$ORDER_ID/track"
```

Each `data:` frame contains the full response to `GET /api/orders/:id`. The stream sends an initial snapshot, changed snapshots and `: heartbeat` comments every 10 seconds. After 60 seconds without GPS, `rider_location` and `eta_seconds` become null on an active delivery.

<details>
<summary>Example of a decoded tracking frame after pickup</summary>

The wire format is one `data:` line followed by a blank line. This example expands the JSON for readability. The customer sees their own drop-off and ETA, even if the rider carries another order.

```json
{
  "id": "8a1bc50b-15ca-4a2a-ad00-647009ac5d3f",
  "customer_id": "c73fafef-ed63-4a95-9997-5bb908324f22",
  "restaurant_id": "a73a9086-251c-4c6f-a99f-69ecccc97c25",
  "rider_id": "79995698-2de5-4b55-843c-e2f145189bf8",
  "status": "PICKED_UP",
  "total": 34900,
  "paid": true,
  "delivery_location": { "lat": 19.09, "lng": 72.8777 },
  "rider_location": { "lat": 19.08, "lng": 72.8777, "seen_at": "2026-12-26T12:02:05.000Z" },
  "eta_seconds": 308,
  "created_at": "2026-12-26T12:00:00.000Z",
  "updated_at": "2026-12-26T12:02:00.000Z"
}
```

</details>

A terminal snapshot closes the stream. Vercel streams also close after at most 270 seconds. Reconnect with a valid bearer token to receive the current snapshot. Browser clients can use [streaming fetch](scripts/demo.ts) to send the header.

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

## Tests and load results

Run the checks from the repository root after starting Compose. The test suites use disposable schemas in `TEST_DATABASE_URL`, which must name a database ending in `_test`. The demo and simulator write synthetic orders to the API selected by `BASE_URL`, defaulting to `http://127.0.0.1:3000`.

| Command | What it verifies |
| --- | --- |
| `npm run check` | Biome, strict TypeScript and 44 [automated tests](tests) covering the domain, HTTP API, simulator and hosted entry point. |
| `npm run test:replicas` | Two processes serving alternating requests. Audits 501 deliveries, receipts, histories, offers and remaining jobs. |
| `npm run simulate` | Default workload of 200 orders and 100 moving riders. |
| `npm run simulate -- 300 100` | Burst with up to 20 concurrent order producers and 400 ms inbox polling. |
| `npm run simulate -- 300 100 --paced` | One order every 350 ms over about 105 seconds, with 900 ms inbox polling. |

**Keep test fleets separate.** Wait 60 seconds after the previous fleet’s last ping or set `SIM_LAT` and `SIM_LNG` far enough away to avoid overlap. Otherwise an earlier rider can receive a new order. The [simulator](scripts/simulate.ts) stops before claiming an unrelated offer. Already committed requests remain in the evaluation database.

### Measured on Vercel

These December 2026 runs targeted [server revision 2b75251](https://github.com/Sachindrapandeyyy/Tomato-live-order-dispatch-and-live-tracking-backend-/tree/2b752515cc0a48ad1f5fa7606317e34330251974), 100 moving riders, capacity two and a 120-second deadline. The [simulator](scripts/simulate.ts) races two accept requests per offer and holds each simulated delivery for five seconds.

| Date (IST) | Workload | Delivered | Elapsed | READY to accept p50 / p95 | Rejected duplicate claims | Peak load |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 26 Dec | Paced | 300 / 300 | 112.344 s | 1.151 s / 1.975 s | 300 | 2 |
| 24 Dec | Paced | 300 / 300 | 113.433 s | 1.110 s / 1.584 s | 300 | 2 |
| 23 Dec | Paced | 300 / 300 | 112.997 s | 1.077 s / 1.543 s | 300 | 2 |
| 22 Dec | Paced | 300 / 300 | 112.531 s | 1.115 s / 1.539 s | 300 | 2 |
| 22 Dec | Burst | 300 / 300 | 20.507 s | 0.863 s / 2.850 s | 300 | 2 |

The timer starts before actor creation and stops after the last rider loop finishes. The p50 (median) and p95 (95th percentile) include the `READY` request, inbox polling and both claim responses. **After timing**, all 1,500 customer reads matched the ID, total, payment, rider, final status and zero ETA. The [capacity analysis](ARCHITECTURE.md#capacity-and-verification) explains what remains to test at 50,000 orders per day.

## AI usage log

**In the service**, “Where is my order?” selects `track_order` and “Why is it late?” selects `explain_delay`. The public deployment uses a [local classifier](src/support/router.ts). A [server-side tool](src/support/routes.ts) checks ownership, reads the order and builds the answer. The optional remote model selects a tool only. Tests simulate that provider.

**During development**, the developer supplied the brief, selected the hosting target and requested reviews against the requirements. OpenAI Codex generated substantial portions of the implementation, tests and documentation and ran deployment and verification commands.

| Date (IST) | Work with Codex | Verification |
| --- | --- | --- |
| 21 Dec 2026 | Implemented orders, payments, dispatch, tracking and support. | Ran concurrent workers and independent API processes against PostgreSQL. |
| 22 Dec 2026 | Integrated Vercel Queues, shared support quotas and bodyless claims. | Tested payments, expiry and streams on Vercel. Ran paced and burst simulations. |
| 23 Dec 2026 | Documented access and trade-offs. Added payment and acceptance races and isolated test servers. | Checked a clean clone, the live contract and 300 customer reads. |
| 24 Dec 2026 | Fixed simulator ownership checks and cancellation. Added startup and model failure tests. | Confirmed zero unrelated claims. Repeated hosted and local load tests. |
| 26 Dec 2026 | Added queue and tracking recovery tests. Revised the API walkthrough and architecture. | Verified original offer expiry after retry and one waiting refresh during contention. Checked examples and diagrams against the implementation. |
| 26 Dec 2026 | Corrected the replica test proxy’s keep-alive headers and guarded Compose cleanup after an early CI failure. | Reproduced a 72-second timeout advertised by a five-second proxy. Added a check against the proxy’s own timeout. |

[Architecture](ARCHITECTURE.md) · [Configuration](docs/operations.md#configuration) · [CI workflow](.github/workflows/ci.yml) · [Apache License 2.0](LICENSE)
