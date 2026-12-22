# Tomato architecture

[API and quick start](README.md) · [Operations and recovery](docs/operations.md) · [Schema](db) · [Tests](tests)

When several workers see the same rider, **PostgreSQL decides who gets the last free slot**. The API records the order, workers search for riders, and customers read the committed result through HTTP or Server-Sent Events.

[Runtime](#runtime-topology) · [State](#state-and-ownership) · [Data model](#data-model) · [Trade-offs](#trade-offs) · [Dispatch](#concurrent-dispatch) · [Timeouts](#deadlines-and-reassignment) · [GPS and routes](#location-and-routing) · [Tracking](#live-tracking) · [Support](#support-and-delay-classification)

Three rules guide the design.

1. A ready order has at most one live offer or assignment.
2. A pending offer already occupies capacity. A rider cannot accept more orders than there are slots.
3. An offer expires according to the database clock. A late worker cannot grant extra time.

## Runtime topology

Tomato is a modular TypeScript service. The native process and the Vercel functions share the same order, payment, dispatch and tracking code.

```mermaid
flowchart TB
    Customer[Customer] -->|Orders and support| API[Fastify API]
    Kitchen[Restaurant] -->|Status changes| API
    Provider[Payment provider] -->|Signed webhook| API
    Rider[Rider] -->|GPS, inbox and claims| API
    API -->|Transactions| DB[(PostgreSQL)]
    API -->|Vercel only| Q[Vercel Queues]
    Q -->|Order ID| Worker[Dispatch worker]
    Worker -->|Due jobs and reservations| DB
    Worker -->|Delayed follow-up on Vercel| Q
    DB -->|Authorized snapshot| SSE[Tracking gateway]
    SSE -->|Status, position and ETA| Customer
    API -->|Question| Tools[Support tools]
    Tools -->|Scoped read| DB
```

| Concern | Native Node or Docker | Vercel |
| --- | --- | --- |
| Entry point | [Long-running server](src/main.ts) | [HTTP function](api/index.ts) and [queue consumer](api/dispatch.ts) |
| Dispatch trigger | Four worker loops per process by default. Idle workers sleep 150 ms. | A message on `tomato-dispatch` wakes a worker for one order. Background loops are disabled. |
| Job and deadline | `dispatch_jobs` in PostgreSQL | The same table. Queue messages contain an order ID. |
| Tracking | One dedicated `LISTEN` connection per process plus refreshes on heartbeat | Each open stream polls every 750 ms. The function closes streams after at most 270 seconds. |
| Database connections | Pool of up to 24 plus the listener | Pool of up to eight per warm function instance. Transaction pooling is supported. |
| Migration timing | Before accepting connections | First readiness probe, data request or worker invocation. Concurrent requests share initialization. |

The [application factory](src/app.ts) wires the same routes in both profiles. The [hosted runtime](src/hosting/vercel.ts) shares its pool across warm invocations. The [deployment config](vercel.json) keeps queue callbacks out of the Fastify rewrite. See the [runbook](docs/operations.md#deploy-on-vercel) for setup and rollout.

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

### Data model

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

```mermaid
sequenceDiagram
    participant K as Restaurant
    participant A as Order API
    participant D as PostgreSQL
    participant Q as Vercel Queues
    participant W as Worker
    participant R as Rider
    K->>A: Set READY
    A->>D: Begin, lock order, write READY, history and job
    opt Vercel deployment
        A->>Q: Publish order ID
        Q-->>A: Accepted for delivery
    end
    A->>D: Commit
    A-->>K: READY snapshot
    alt Vercel deployment
        Q->>W: Wake for order ID
    else Native deployment
        W->>D: Poll for a due job
    end
    W->>D: Lock order, due job and nearest free slot
    W->>D: Insert pending offer and set next due time
    R->>A: Read inbox and accept offer
    A->>D: Lock order and check offer deadline and GPS
    A->>D: Commit assignment and remove job
    A-->>R: READY with rider ID
```

The diagram shows the successful path. The HTTP handler never searches for a rider. Native workers discover jobs after commit. On Vercel the API publishes while holding the order lock. If a consumer arrives early, it waits for that lock and reads the job in a fresh statement. If publication fails, the transaction rolls back and the API returns `503 QUEUE_UNAVAILABLE`.

PostgreSQL and the queue do not share a distributed transaction. A message can outlive a rollback. The worker checks the committed order and job before acting. If an HTTP response is lost, read the order before retrying a transition.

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

## Deadlines and reassignment

The offer's 30-second window starts when PostgreSQL creates the reservation. The worker stores `expires_at` as the job's next `due_at`. The inbox hides expired offers. The acceptance update requires `expires_at > clock_timestamp()` after obtaining the order lock, so a request that arrived early can still lose while waiting.

| Time relative to the offer | Example with two eligible riders |
| --- | --- |
| 0 s | Rider A receives the first offer. Its slot is occupied. |
| 29.9 s | A claim reaches the API but another transaction holds the order lock. |
| 30.0 s | The first offer becomes invalid. Even if the worker is late, the inbox hides it. |
| 30.1 s | The lock becomes available. A's claim fails with `409`. |
| Next worker attempt | The worker marks A's offer expired, releases the slot and creates a new 30-second offer for B if B remains eligible. |

An expired offer can occupy its slot until the worker records expiry. A delayed worker can therefore reduce available capacity temporarily. It cannot extend the acceptance window.

The worker prefers the nearest rider who has not timed out on this order. A rider who timed out is ineligible for that order for 60 seconds. When all eligible riders have been tried, the worker prioritizes the oldest timeout and uses distance to break ties.

- **Native retries.** An empty search reschedules the job after 250 ms, 500 ms, one second, then two seconds. A lost reservation race schedules a 25 ms retry. Actual processing also depends on worker availability.
- **Vercel retries.** The [scheduler](src/dispatch/scheduled.ts) reads the committed deadline and schedules a delayed message with a minimum one-second delay. Empty searches back off to 10 seconds after 30 attempts and 60 seconds after 120. Creating an offer resets the attempt count. Follow-up messages use an idempotency key derived from the incoming message ID.
- **Recovery.** Acceptance and cancellation delete the job. A duplicate callback that finds no job stops. After a prolonged outage, inspect overdue rows and queue delivery history. If a wake-up was lost, republish that order ID or drain due work with a native worker. [Recovery queries](docs/operations.md#observe-and-troubleshoot) identify overdue work and capacity violations.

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

The model assumes 18 km/h and a 25% detour allowance. It has no live traffic feed. The customer sees only the ETA for their drop-off. Route changes can alter the ETA for another order sharing the rider. Delivery returns zero. Cancellation or missing GPS returns `null`.

## Live tracking

The [SSE gateway](src/tracking.ts) authorizes the owning customer or an admin and reads the same [snapshot](src/orders/view.ts) as `GET /api/orders/:id`. The first frame gives current state. The gateway refreshes again after subscribing to close the gap between the first read and registration.

| Event | Gateway behavior |
| --- | --- |
| Transaction commits | Native processes use order IDs from PostgreSQL notifications to refresh subscribers. A heartbeat refresh and listener reconnect recover missed updates. |
| Serverless stream is open | A 750 ms poll reads fresh state because transaction pooling cannot preserve a listener session. |
| No GPS ping arrives | A timer refreshes at the last position's expiry. Stale coordinates and ETA disappear even without a notification. |
| Several updates arrive together | A stream serializes reads, combines pending refreshes and suppresses identical snapshots. Intermediate states may coalesce. |
| Terminal order, expired JWT or slow reader | The stream closes. Terminal states suppress GPS. A client with a valid token can reconnect for the latest snapshot. |

Clients receive 10-second heartbeat comments. On Vercel, reconnect after the 270-second stream budget while the order remains active. A reconnect returns current state. There is no historical frame replay. Use a streaming client that can send the bearer header, such as the [demo client](scripts/demo.ts).

## Support and delay classification

The [router](src/support/router.ts) maps the question to one of two read-only tools. A small local text classifier works offline. With `OPENAI_API_KEY` configured, the server first checks ownership and sends the question to the optional model for tool selection. The local router handles errors, unrecognized tool names or a three-second timeout.

The API supplies the authenticated actor and requested order ID. Both `track_order` and `explain_delay` fetch current data. The [response builder](src/support/routes.ts) produces the wording from the observed state, position and ETA. It cannot infer traffic, rider behavior or restaurant conditions from elapsed time alone.

| Evidence | Classification |
| --- | --- |
| Payment missing or restaurant acceptance pending | `AWAITING_PAYMENT` or `AWAITING_RESTAURANT` |
| At least 15 minutes since restaurant acceptance | `LONG_PREPARATION` |
| At least 30 seconds ready with no assigned rider | `DISPATCH_WAIT` |
| Assigned rider has no fresh GPS | `RIDER_OFFLINE` |
| At least 10 minutes since assignment without pickup, with fresh GPS | `PICKUP_WAIT` |
| At least 30 minutes since pickup, with fresh GPS | `LONG_TRANSIT` |
| Delivered or cancelled | `CLOSED` |

The admin delay endpoint uses the same rules. The [support quota](src/support/quota.ts) serializes updates to one counter per actor, so requests across instances share 60 questions per minute. General HTTP and evaluation limits are per instance.

## Trade-offs

| Decision | Benefit | Cost and when to revisit |
| --- | --- | --- |
| Keep rider positions and reservations in PostgreSQL | A worker can check freshness and reserve a slot in one transaction. | Each moving rider updates a spatial index. Measure write latency and index churn before introducing a separate location store. |
| Reserve capacity when issuing an offer | A rider can accept every outstanding offer without exceeding capacity. | An unanswered offer can hold a slot for 30 seconds. Monitor expiry rates and time to the next rider. |
| Poll snapshots for Vercel streams | A reconnect can recover current state without a dedicated database listener. | Read volume grows with open streams. Measure reads per second and pool wait time before moving to a persistent delivery gateway. |
| Compute ETA from the ordered stops | Both customers and the rider see the same route estimate. | Traffic and road restrictions can change arrival times. Compare predictions with actual delivery timestamps before adding a routing provider. |

## Capacity and verification

At 50,000 orders a day the mean is about 0.58 orders per second. The peaks, number of online riders and simultaneous tracking streams drive resource needs.

| Load source | Example | What to monitor |
| --- | --- | --- |
| GPS | 1,000 active riders at five-second intervals produce about 200 upserts per second. | Write latency, GiST maintenance and autovacuum |
| Tracking | 750 open Vercel streams imply about 1,000 scheduled reads per second before additional refreshes. | Pool wait, read duration and concurrent function count |
| Dispatch | 100 riders at capacity two can reserve at most 200 loads at once. The rest of a 300-order burst must wait for slots. | Oldest due job, retries, time to acceptance and expired offers |

The public deployment is an isolated evaluation environment. It uses synthetic actors, a known test signing secret and customer-supplied totals. Before a commercial rollout, address pricing, identity, refunds, data retention and peak-load testing. See [deployment boundaries](docs/operations.md#deployment-boundaries).

| Verification | Evidence |
| --- | --- |
| State transitions, route planning and tool choice | [Domain suite](tests/domain.test.ts) |
| Concurrency, real expiry, cancellation, replay and SSE | [PostgreSQL integration suite](tests/api.test.ts) |
| Hosted HTTP entry point and streamed delivery | [Hosted test](tests/hosted.test.ts) with a local queue transport |
| Cross-process assignment and database audit | [Two-process test](tests/replicas.ts) |
| End-to-end throughput, duplicate accepts and customer reads | [Simulator](scripts/simulate.ts) and [measured results](README.md#measured-on-vercel) |

Start with `/health/live` for process availability and `/health/ready` for database readiness. Neither endpoint exercises queue delivery. Run `npm run demo` against an isolated evaluation fleet to test the complete path.
