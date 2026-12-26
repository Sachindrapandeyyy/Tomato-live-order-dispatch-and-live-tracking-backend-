# How Tomato dispatches and tracks an order

[API and quick start](README.md) · [Operations and recovery](docs/operations.md) · [Schema](db) · [Tests](tests)

The API records a ready order, a worker reserves a rider slot, and the rider accepts the offer. These steps use separate transactions. The worker releases its locks before the rider sees the offer, so the 30-second decision window never ties up a connection.

| Design question | Short answer |
| --- | --- |
| [Can two riders get the same order?](#concurrent-dispatch) | A unique index allows one active offer per order. Every claim also locks the order before assignment. |
| [Can a rider exceed capacity?](#data-model) | Each pending or accepted offer occupies one numbered slot. A second unique index prevents two active offers from sharing it. |
| [What if a claim arrives late?](#deadlines-and-reassignment) | PostgreSQL checks its clock after acquiring the lock. An expired offer returns `409`, even before the next worker runs. |
| [How do GPS writes scale?](#location-and-routing) | Each ping replaces one rider’s latest point. A spatial index narrows the search before exact distance checks. |

[Runtime](#runtime-topology) · [Order states](#state-and-ownership) · [Tracking](#live-tracking) · [Support](#support-and-delay-classification) · [Trade-offs](#trade-offs) · [Capacity and tests](#capacity-and-verification)

## Runtime topology

Tomato is a modular TypeScript service. The [Fastify application](src/app.ts) handles HTTP, permissions, location updates and tracking. Both deployment modes use the same [worker](src/dispatch/worker.ts) and PostgreSQL tables. **Only the worker searches for a rider.**

```mermaid
flowchart TB
    Apps[Customer, restaurant and rider] -->|JWT| API[Fastify API]
    Pay[Payment provider] -->|Signed body| API
    API -->|Orders, GPS and claims| DB[(PostgreSQL)]
    API -->|Publish order ID on Vercel| Q[Vercel Queues]
    Q -->|Wake worker| W[Dispatch worker]
    W -->|Claim job and reserve slot| DB
    W -->|Schedule next wake-up| Q
    API --> Tools[Support tools]
    Tools -->|Read authorized order| DB
    DB -->|Current snapshot| SSE[Tracking gateway]
    SSE -->|SSE| C[Order owner or admin]
```

The queue carries an order ID. PostgreSQL stores the job, attempt count and deadline. On Docker, worker loops read the due jobs directly. On Vercel, a callback checks the same table for the specified order.

| Concern | Native Node or Docker | Vercel |
| --- | --- | --- |
| Entry point | [Long-running server](src/main.ts) | [HTTP function](api/index.ts) and [queue consumer](api/dispatch.ts) |
| Dispatch trigger | Four worker loops per process by default. Idle workers sleep 150 ms. | A message on `tomato-dispatch` wakes a worker for one order. Background loops are disabled. |
| Job and deadline | `dispatch_jobs` in PostgreSQL | The same table. Queue messages contain an order ID. |
| Tracking | One dedicated `LISTEN` connection per process plus refreshes on heartbeat | Each open stream polls every 750 ms. The function closes streams after at most 270 seconds. |
| Database connections | Pool of up to 24 plus the listener | Pool of up to eight per warm function instance. Transaction pooling is supported. |
| Migration timing | Before accepting connections | First readiness probe, data request or worker invocation. Concurrent requests share initialization. |

The [hosted runtime](src/hosting/vercel.ts) shares a pool within each warm instance. The [deployment config](vercel.json) routes `/api/dispatch` to the queue consumer separately from public requests. See the [Vercel runbook](docs/operations.md#deploy-on-vercel) for rollout and recovery.

## State and ownership

### Trust boundaries

[Authentication](src/http.ts) verifies a bearer JWT and checks the route's permitted roles. The server accepts HS256 tokens. It uses the signed subject to identify the caller. [Order ownership](src/orders/view.ts) then checks the customer, restaurant or assigned rider against the order. A role mismatch returns `403`. An unrelated order read returns `404` to avoid disclosing its existence.

[Actor provisioning](src/actors.ts) issues 24-hour tokens for customers, restaurants and riders. Only the [admin CLI](src/admin.ts) creates an administrator and issues its one-hour token. Evaluation provisioning is anonymous when explicitly enabled. The payment provider uses a separate signed webhook. Keep the JWT and webhook keys distinct.

### The order and the offer have separate lifecycles

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED : Paid and accepted by restaurant
    ACCEPTED --> READY : Food ready
    READY --> PICKED_UP : Assigned rider collects food
    PICKED_UP --> DELIVERED : Rider completes delivery
    PLACED --> CANCELLED : Customer or restaurant
    ACCEPTED --> CANCELLED : Restaurant
    READY --> CANCELLED : Restaurant
    CANCELLED --> [*]
    DELIVERED --> [*]
```

The diagram shows ordinary actors. An admin may perform the same transitions under the same prerequisites. The [order service](src/orders/service.ts) locks the order before checking ownership, current status, payment and assignment.

- **Payment** sets `paid_at` and leaves the order `PLACED`. The restaurant accepts the paid order separately.
- **Rider acceptance** changes the offer from `PENDING` to `ACCEPTED` and sets `orders.rider_id`. The order stays `READY` until pickup.
- **Expiry** changes the offer to `EXPIRED`. The order stays eligible for a new offer with a new ID.
- **Cancellation or delivery** changes the active offer to `CANCELLED` or `COMPLETED` and releases its slot. Cancellation closes at pickup.

## Data model

```mermaid
erDiagram
    actors ||--o{ orders : places
    actors ||--o{ orders : prepares
    actors |o--o{ orders : delivers
    actors ||--o{ rider_slots : owns
    actors ||--o| locations : reports
    actors ||--o| support_limits : consumes
    actors ||--o{ order_history : records
    orders ||--|{ order_history : transitions
    orders ||--o| payment_events : receives
    orders ||--o| dispatch_jobs : queues
    orders ||--o{ offers : attempts
    rider_slots ||--o{ offers : reserves
```

The three relationships from `actors` to `orders` correspond to `customer_id`, `restaurant_id` and the optional `rider_id`. A slot can appear in many historical offers. Only one can be pending or accepted at a time.

### What changes in one transaction

| Operation | Atomic changes |
| --- | --- |
| Place | Insert the order and its first history row. A retry reads the existing order. |
| Confirm payment | Insert one provider receipt and set `paid_at`. |
| Mark ready | Change status, append history and create a job. On Vercel the API also waits for queue publication before committing. |
| Reserve | Lock a free slot, create a pending offer and set the job’s next due time to the offer expiry. |
| Claim | Accept the offer, set the assigned rider and delete the job. No order status change occurs. |
| Cancel or deliver | Change status, append history, close any active offer and remove the job if present. |

### Persistent invariants

| Data | Constraint and consequence |
| --- | --- |
| `actors`, `rider_slots` | A rider has 1–10 numbered slots. A composite foreign key binds each slot to the rider's capacity. A check bounds the slot number. |
| `orders` | Unique `(customer_id, idempotency_key)`. A request digest distinguishes an identical retry from key reuse with different input. |
| `payment_events` | Unique provider event ID and unique order ID. A success event cannot pay two orders, and a second event cannot pay the same order twice. |
| `order_history` | Unique `(order_id, status)` with actor and timestamp. This records lifecycle transitions. Payments, offers and GPS have their own records. |
| `dispatch_jobs` | One row per queued order, keyed by order ID. `due_at` tracks the next search or current offer deadline. |
| `offers` | Two partial unique indexes protect the order and the rider slot while the offer is pending or accepted. Completed and expired rows retain history. |
| `locations` | One latest position and timestamp per rider, indexed with GiST. |
| `support_limits` | One reusable counter and window per actor, shared across instances. |

The [initial migration](db/001_initial.sql), [route function](db/002_route.sql) and [support quota](db/003_support_limits.sql) define these structures. [Migration code](src/db.ts) takes a transaction-scoped advisory lock, applies pending numbered files in order and records completed filenames. Add a new migration to change an existing database.

### Idempotent creation and signed payments

Creation derives the customer ID from the JWT. The request digest covers the normalized restaurant UUID, integer total and optional delivery coordinates. The insert uses `ON CONFLICT DO NOTHING`. A following read returns the original order's current snapshot or a `409` if the digest differs. Only the winning insert records `PLACED`.

The [webhook](src/payments.ts) verifies the signature against the original request bytes before parsing JSON. It accepts a timestamp within 300 seconds of server time. In one transaction it locks the order, verifies that payment is still expected, checks the amount, inserts the receipt and sets `paid_at`. A replay returns `409`. See the [wire format](README.md#payment-verification).

## Concurrent dispatch

### From READY to an accepted offer

This sequence follows one successful hosted delivery up to assignment. The native worker starts at the due-job check after the API commits.

```mermaid
sequenceDiagram
    autonumber
    participant A as Order API
    participant D as PostgreSQL
    participant Q as Vercel Queues
    participant W as Worker
    participant R as Rider
    A->>D: Lock order, write READY, history and job
    A->>Q: Publish order ID
    Q-->>A: Publication acknowledged
    A->>D: Commit READY
    Q->>W: Deliver order ID
    W->>D: Lock order, due job and eligible slot
    W->>D: Commit offer and job deadline
    W->>Q: Schedule a check at expiry
    R->>A: Read offers and claim one
    A->>D: Lock order, check deadline and GPS
    A->>D: Commit assignment and delete job
    A-->>R: READY with assigned rider
```

The [order service](src/orders/service.ts) holds the order lock during publication. An early consumer waits for the lock, then reads the job in a fresh statement. A failed initial publish rolls back `READY`, the history row and the job. The API returns `503 QUEUE_UNAVAILABLE`.

PostgreSQL and the queue commit independently. A message can survive a rollback. If the callback finds no committed job, it stops. If the API response is lost, read the current order before retrying the transition.

### Where competing requests serialize

The [worker](src/dispatch/worker.ts) claims due work with `FOR UPDATE SKIP LOCKED`. Candidates must have a fresh location and a free slot. The worker locks the selected slot and inserts the pending offer. These two indexes are the final check when a candidate query saw an older snapshot.

```sql
CREATE UNIQUE INDEX one_active_offer ON offers(order_id)
  WHERE state IN ('PENDING','ACCEPTED');

CREATE UNIQUE INDEX one_load_per_slot ON offers(rider_id,slot)
  WHERE state IN ('PENDING','ACCEPTED');
```

| Race | Outcome |
| --- | --- |
| Two workers select the same order | The order and job locks serialize work. The unique order index prevents two active offers. |
| Two orders compete for one slot | One transaction reserves it. Another worker skips the locked slot or loses the insert conflict and schedules a retry. |
| Two requests accept one offer | The first successful transaction assigns the rider. The next sees the existing assignment and returns `409`. |
| Cancellation races acceptance | Both lock the order. Cancellation first makes the offer invalid. Acceptance first still permits a restaurant cancellation until pickup, which releases the slot. |
| A worker crashes during reservation | PostgreSQL rolls back the unfinished transaction. A committed reservation retains its original deadline. |

[Acceptance](src/dispatch/service.ts) checks the offer's owner, locks the order and conditionally updates a pending, unexpired offer for an online rider. The offer update, rider assignment and job removal commit together.

### Duplicate messages and failures

| Failure point | What happens next |
| --- | --- |
| Two callbacks arrive for the same order | The first reservation moves `due_at` to `expires_at`. An early duplicate sees no due job and cannot reset the 30-second clock. |
| The slot is taken between search and insert | `ON CONFLICT DO NOTHING` prevents a second reservation. The worker records a retry in the job. A processed job can still be waiting for a slot. |
| The worker commits an offer but fails to schedule the next message | The [queue callback](api/dispatch.ts) retries on error with a delay capped at 60 seconds. Redelivery reads the original deadline. Follow-ups reuse a key derived from the incoming message ID. |
| A delayed message arrives after acceptance or cancellation | The job is gone. The worker schedules nothing further. |
| Queue delivery stops for an extended period | Inspect [overdue jobs](docs/operations.md#observe-and-troubleshoot). Republish affected order IDs after recovery or drain due jobs with a native worker. |

## Deadlines and reassignment

The offer's 30-second window starts when PostgreSQL creates the reservation. The worker stores `expires_at` as the job's next `due_at`. The inbox hides expired offers. The acceptance update requires `expires_at > clock_timestamp()` after obtaining the order lock, so a request that arrived early can still lose while waiting.

| Time relative to the offer | Example with two eligible riders |
| --- | --- |
| 0 s | PostgreSQL creates the offer for rider A and reserves one slot. Inbox polling uses part of the window. |
| 29.9 s | A claim reaches the API but another transaction holds the order lock. |
| 30.0 s | The first offer becomes invalid. Even if the worker is late, the inbox hides it. |
| 30.1 s | The lock becomes available. A's claim fails with `409`. |
| Next worker attempt | The worker marks A's offer expired, releases the slot and creates a new 30-second offer for B if B remains eligible. |

An expired offer can occupy its slot until the worker records expiry. A delayed worker can therefore reduce available capacity temporarily. It cannot extend the acceptance window.

The worker prefers the nearest rider who has not timed out on this order. A rider who timed out is ineligible for that order for 60 seconds. When all eligible riders have been tried, the worker prioritizes the oldest timeout and uses distance to break ties.

**Retry timing.** An empty search sets the next database deadline 250 ms, 500 ms, one second and then two seconds ahead. A lost slot insert schedules a 25 ms retry. Native loops pick up due jobs as workers become available. The [Vercel scheduler](src/dispatch/scheduled.ts) rounds the remaining time up to whole seconds, with a minimum of one second. After 30 unsuccessful attempts the minimum becomes 10 seconds and after 120 it becomes 60 seconds. A reservation resets the counter.

## Location and routing

### Ingestion and nearest-rider search

1. The [rider API](src/dispatch/riders.ts) verifies the JWT and checks that its subject owns the path's rider ID.
2. A [conditional upsert](src/dispatch/service.ts) writes `point(longitude, latitude)` and the database statement's start time. A write that waited on a lock cannot overwrite a newer point with an older timestamp. The table keeps one row per rider, regardless of ping count.
3. The [search](src/dispatch/worker.ts) uses a GiST bounding box centered on the restaurant. A second box covers longitude wrap at the date line. Exact spherical distance removes points near the corners that fall outside the radius.
4. Eligibility requires a position less than 60 seconds old and a free slot. Default radius is 5 km. A backlog of at least 25 **due** jobs expands the radius to 7.5 km. The threshold counts due jobs across the database, so separate city workloads would need a scoped backlog calculation.

Riders created by an administrator become eligible after their first ping. Evaluation riders start with a seeded location. A stale rider cannot see or accept pending offers. An accepted rider who goes silent retains the assignment. The customer sees a missing position and ETA, and operations can investigate without sending a second rider to collect the same food.

### Batching and ETA

The [route query](db/002_route.sql) reads all assigned `READY` and `PICKED_UP` orders for the rider. A ready order contributes a pickup and drop-off. A collected order contributes only a drop-off. The [planner](src/dispatch/route.ts) evaluates every legal sequence for up to two orders, minimizing travel distance while respecting pickup before delivery. Larger loads use the nearest legal next stop.

```text
travel_seconds = ceil(spherical_metres × 1.25 / 5)
stop_seconds   = 90 for a pickup, 30 for a drop-off
ETA            = sum of travel_seconds + stop_seconds through this order's drop-off
```

**Worked example.** A rider at the restaurant accepts a single order with a drop-off 1,000 metres away. Pickup adds 90 seconds. Travel takes 250 seconds and the handoff adds 30. The initial ETA is **370 seconds**. After pickup, with the rider still at the restaurant, the ETA is **280 seconds**.

The model assumes 18 km/h and a 25% detour allowance. It has no traffic feed. A second order can change both ETAs. Each customer sees only the ETA for their own drop-off. Delivery returns zero. Cancellation, an unassigned order or missing fresh GPS returns `null`.

## Live tracking

The [SSE gateway](src/tracking.ts) authorizes the owning customer or an admin and reads the same [snapshot](src/orders/view.ts) as `GET /api/orders/:id`. The first frame gives current state. The gateway refreshes again after subscribing to close the gap between the first read and registration.

| Event | Gateway behavior |
| --- | --- |
| Transaction commits | Native processes use order IDs from PostgreSQL notifications to refresh subscribers. A heartbeat refresh and listener reconnect recover missed updates. |
| Serverless stream is open | A 750 ms poll reads fresh state because transaction pooling cannot preserve a listener session. |
| No GPS ping arrives | A timer refreshes at the last position's expiry. Stale coordinates and ETA disappear even without a notification. |
| Several updates arrive together | A stream allows one read in flight. Further triggers set a flag for another read instead of queuing a query per tick. It suppresses identical snapshots. Intermediate states may coalesce. |
| Terminal order, expired JWT or slow reader | The stream closes. Terminal states suppress GPS. A client with a valid token can reconnect for the latest snapshot. |

Clients receive 10-second heartbeat comments. On Vercel, reconnect after the 270-second stream budget while the order remains active. A reconnect returns current state. There is no historical frame replay. Use a streaming client that can send the bearer header, such as the [demo client](scripts/demo.ts).

## Support and delay classification

For “Why is it late?”, the customer supplies an order ID and a question. The server supplies the identity from the JWT. The response carries `tool`, `order_id`, `status`, `eta_seconds`, `delay_reason` and `answer`.

1. **Choose a tool.** The [local classifier](src/support/router.ts) scores English words against tracking and delay examples. Unknown words have zero weight. A tie selects `track_order`. When `OPENAI_API_KEY` is configured, the server first checks ownership, then sends the question to the model for tool selection. Errors, an unrecognized tool or a three-second timeout trigger local selection.
2. **Read the order.** Both `track_order` and `explain_delay` read a fresh [authorized snapshot](src/orders/view.ts) after tool selection. The tool cannot change the caller or order ID. When a model is enabled, this second read captures updates made while the model was responding.
3. **Report the evidence.** The [response builder](src/support/routes.ts) uses order data and the rules below. A stale position means the service lacks a recent ping. The cause remains unknown.

The first matching row applies. The classifier measures elapsed time since the order’s `updated_at`. Assignment updates that timestamp. GPS pings update a separate table.

| Order evidence | Normal result | Result at the threshold |
| --- | --- | --- |
| Delivered or cancelled | `CLOSED` | — |
| Payment missing | `AWAITING_PAYMENT` | — |
| Paid and still placed | `AWAITING_RESTAURANT` | — |
| Accepted, food still being prepared | `PREPARING` | 15 min → `LONG_PREPARATION` |
| Ready without a rider | `MATCHING_RIDER` | 30 s → `DISPATCH_WAIT` |
| Assigned without fresh GPS | `RIDER_OFFLINE` | — |
| Ready with fresh rider GPS | `AWAITING_PICKUP` | 10 min → `PICKUP_WAIT` |
| Picked up with fresh rider GPS | `IN_TRANSIT` | 30 min → `LONG_TRANSIT` |

The admin delay endpoint uses the same rules. The [support quota](src/support/quota.ts) serializes updates to one counter per actor, so requests across instances share 60 questions per minute. General HTTP and evaluation limits are per instance.

## Trade-offs

| Decision | Benefit | Cost and when to revisit |
| --- | --- | --- |
| Share order and dispatch tables in one service | One transaction records readiness, history and a job. Workers scale separately on Vercel. | Publishing while holding a lock adds queue latency to the request. Monitor lock waits. A transactional outbox with a relay could decouple publication if needed. |
| Keep rider positions and reservations in PostgreSQL | A worker can check freshness and reserve a slot in one transaction. | Each moving rider updates a spatial index. Measure write latency and index churn before introducing a separate location store. |
| Reserve capacity when issuing an offer | Even if every pending offer is accepted, the rider stays within capacity. | An unanswered offer can hold a slot for 30 seconds. Monitor expiry rates and time to the next rider. |
| Poll snapshots for Vercel streams | A reconnect can recover current state without a dedicated database listener. | Read volume grows with open streams. Measure reads per second and pool wait time before moving to a persistent delivery gateway. |
| Compute ETA from the ordered stops | Both customers and the rider see the same route estimate. | Traffic and road restrictions can change arrival times. Compare predictions with actual delivery timestamps before adding a routing provider. |

## Capacity and verification

At **50,000 orders a day**, average arrival is about **0.58 orders per second**. Capacity planning also needs the peak arrival rate, the number of online riders and the number of concurrent streams.

| Load source | Example | What to monitor |
| --- | --- | --- |
| GPS | 1,000 active riders at five-second intervals produce about 200 upserts per second. | Write latency, GiST maintenance and autovacuum |
| Tracking | 750 open Vercel streams imply about 1,000 scheduled reads per second before additional refreshes. | Pool wait, read duration and concurrent function count |
| Dispatch | 100 riders at capacity two can reserve at most 200 loads at once. The rest of a 300-order burst must wait for slots. | Oldest due job, retries, time to acceptance and expired offers |

The [hosted simulation](README.md#measured-on-vercel) tests short bursts and paced delivery with a five-second simulated trip. At two slots per rider, 100 riders can carry 200 simultaneous orders. Delivering 300 in that workload depends on releasing and reusing slots. To assess a full day, measure peak traffic with realistic trip durations, reconnecting subscribers and a backlog during recovery.

The public deployment is an isolated evaluation environment. It uses synthetic actors, a known test signing secret and customer-supplied totals. Before a commercial rollout, address pricing, identity, refunds, data retention and peak-load testing. See [deployment boundaries](docs/operations.md#deployment-boundaries).

| Verification | Evidence |
| --- | --- |
| State transitions, route planning and tool choice | [Domain suite](tests/domain.test.ts) |
| Concurrency, real expiry, cancellation, replay and SSE | [PostgreSQL integration suite](tests/api.test.ts) |
| Hosted HTTP entry point and streamed delivery | [Hosted test](tests/hosted.test.ts) with a local queue transport |
| Startup recovery and simulator isolation | [Cold start](tests/startup.test.ts) and [unrelated offer rejection](tests/simulator.test.ts) |
| Cross-process assignment and database audit | [Two-process test](tests/replicas.ts) |
| End-to-end throughput, duplicate accepts and customer reads | [Simulator](scripts/simulate.ts) and [measured results](README.md#measured-on-vercel) |

Start with `/health/live` for process availability and `/health/ready` for database readiness. Neither endpoint exercises queue delivery. Run `npm run demo` against an isolated evaluation fleet to test the complete path.
