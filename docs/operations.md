# Running Tomato

[API and quick start](../README.md) · [Architecture](../ARCHITECTURE.md) · [Configuration template](../.env.example) · [Migrations](../db)

## Development and evaluation

`npm run setup` writes an ignored `.env` on first use. The [Compose stack](../compose.yaml) publishes the API at `127.0.0.1:3000` and PostgreSQL at `127.0.0.1:54329`. The Postgres image initializes a second database for tests on first volume creation.

| Command | Purpose |
| --- | --- |
| `docker compose up --build --wait` | Build and start both services, then wait for readiness |
| `docker compose logs -f api` | Inspect request and worker logs |
| `docker compose exec api npm run admin` | Issue a one-hour admin JWT in the container |
| `docker compose down` | Stop the stack and retain the database volume |
| `npm run build && npm start` | Compile and run directly with Node |
| `npm run admin` | Issue an admin JWT from the compiled local checkout |
| `npm run check` | Lint, compile and test against `TEST_DATABASE_URL` |
| `npm run test:replicas` | Run two local processes, exercise cross-process delivery and audit 501 orders in a disposable schema |
| `npm run demo` | Exercise a complete order and its live stream |

The admin CLI requires database and signing-key access. It creates an admin row and prints a bearer token. Keep its output out of logs and issue individual actors through `POST /api/admin/actors`. The evaluator provisions all three non-admin roles without an admin JWT.

### Configuration

| Variable | Default or requirement |
| --- | --- |
| `DATABASE_URL` | Required PostgreSQL URI. Docker needs a direct or session-pooled connection for LISTEN. Vercel supports a transaction pooler |
| `TEST_DATABASE_URL` | Disposable database ending in `_test`. Tests create and drop only their own random schema |
| `POSTGRES_PASSWORD` | Generated for local Compose. Use URL-safe characters in this profile |
| `JWT_SECRET` | Required, at least 32 characters. The setup script generates 48 random bytes |
| `WEBHOOK_SECRET` | Required, at least 16 characters. Evaluation uses `whsec_aiopen_r2_test` |
| `ENABLE_EVAL` | Off unless the value is exactly `true`. Local setup enables it |
| `HOST`, `PORT` | Native server uses `127.0.0.1` and `3000`. The container listens on `0.0.0.0:3000` |
| `DISPATCH_WORKERS` | Four loops per process. Range 0–16. Use zero for an API-only replica |
| `DISPATCH_RADIUS_M`, `SURGE_RADIUS_M` | Local setup and Compose use 5000 and 7500 metres. If the surge radius is unset in Node, it defaults to 1.5 times the base radius, capped at 50,000 metres. Set equal values for a fixed radius |
| `RATE_LIMIT_PER_MINUTE` | 1200 requests per actor or anonymous IP, per process |
| `OPENAI_API_KEY`, `SUPPORT_MODEL` | Optional tool selection. Default model `gpt-4.1-mini`. Omit the key for offline operation |

The evaluation route allows 30 requests per minute per IP. General and evaluation limits are local to each process. Under a reverse proxy the API can see the proxy IP for anonymous traffic. Apply a shared ingress policy for fleet-wide IP limits. Support uses a [PostgreSQL counter](../src/support/quota.ts) per actor shared across all instances. Each one-minute window starts on the first question and permits 60 requests. Rejected attempts cannot extend it.

## Deploy on Vercel

Use a separate project and isolated database for evaluation. Anyone with the test secret can sign mock payments. Never use this profile with real customer data or live money.

1. Link the repository root with `vercel link`. Use Node 24 and the settings in [vercel.json](../vercel.json). The API and the worker run separately. Keep the function region close to the database.
2. Connect a PostgreSQL database, for example Neon, to **Production**. Set `DATABASE_URL` to its pooled TLS URI. Use a role allowed to apply the [SQL migrations](../db). The first readiness check or data request migrates under a PostgreSQL advisory lock. Each warm function shares a pool of up to eight connections.
3. In the project's environment settings add a fresh, private `JWT_SECRET` of at least 32 characters. For the challenge only, set `ENABLE_EVAL=true` and `WEBHOOK_SECRET=whsec_aiopen_r2_test`. Use a private webhook secret and disable evaluation elsewhere. Keep preview databases, secrets and queues isolated from production.
4. Run `vercel deploy --prod` from the project root after any environment change. Check [Queues](https://vercel.com/docs/queues/quickstart) for the `tomato-dispatch` topic and the consumer at `api/dispatch.ts`. This function receives queue callbacks. Keep its path outside the Fastify rewrite.
5. Check `/docs/json`, `/health/live` and `/health/ready`. The first two work before database connection. A `503 NOT_READY` means data requests are unavailable. A successful readiness probe verifies the schema and database connection. Run the following end-to-end check against a dedicated evaluation deployment to verify queue delivery and SSE too.

```sh
BASE_URL=https://your-project.vercel.app npm run demo
```

In PowerShell use `$env:BASE_URL = 'https://your-project.vercel.app'` and run `npm run demo`. The script expects an isolated fleet and the matching test secret. Wait 60 seconds between runs for previous riders to go offline. After testing a remote deployment, clear the override with `Remove-Item Env:BASE_URL` in PowerShell or `unset BASE_URL` in a POSIX shell before running local simulations.

### Hosted dispatch and tracking

- The API locks the order, writes the job and publishes its ID through the deployment-pinned QueueClient. Keep old consumers available until their delayed messages have drained. If initial publication fails, the transaction rolls back with `503 QUEUE_UNAVAILABLE`. Retry the transition. If the response is lost, read the order first. A worker that arrives before commit waits for the same order lock and then reads the committed job.
- The consumer runs the same SQL reservation transaction as the Docker workers. The consumer requests a follow-up for the pending offer deadline. If scheduling fails after the reservation commits, callback redelivery uses the original expiry. Acceptance and cancellation delete the job. Late or duplicated callbacks check PostgreSQL before doing work. Message delivery latency can delay the next offer but cannot extend the 30-second window.
- Empty searches use a minimum one-second delay, rising to 10 seconds after 30 attempts and 60 seconds after 120 attempts. Monitor queue retries and overdue rows. If a delivery expires during a prolonged outage, republish the affected order ID to the queue after recovery. Running the native worker against the same database can also drain due jobs.
- A transaction pooler cannot preserve a LISTEN session. Active streams refresh every 750 ms and send changed snapshots. The stream ends after 270 seconds, before the [function deadline](https://vercel.com/docs/functions/limitations). Reconnect using the same bearer token while valid. The first frame restores current state. Polling cost scales with active streams. Budget queue usage, database connections and function time before sustained traffic.
- The 60-question support quota is shared across warm instances. General HTTP limits are per instance. Monitor the oldest due job across rollouts as well as API readiness.

## Deploy the image

1. Build with `docker build -t tomato:local .`. The multi-stage image runs compiled JavaScript as the unprivileged `node` user. It includes SQL migrations and production dependencies.
2. Provision PostgreSQL 17 and supply `DATABASE_URL`, `JWT_SECRET` and `WEBHOOK_SECRET` through the deployment's secret store. Use a database role with rights to create schema objects on first start. Keep the working directory at `/service`. All replicas must share the same database and signing secrets.
3. For a dedicated automated evaluation, set `ENABLE_EVAL=true` and `WEBHOOK_SECRET=whsec_aiopen_r2_test`. Use synthetic data only. For any other environment, disable the hook and replace the public test secret. Startup rejects that public key outside evaluation.
4. Route TLS traffic to container port 3000. Preserve the Authorization and X-Signature headers and the exact webhook bytes. Disable response buffering and transformation on SSE paths. Set proxy idle timeouts above the 10-second heartbeat.
5. Check `GET /health/live` and `GET /health/ready`. Both bypass API rate limits. Readiness returns `503` if its database query fails. Confirm at least one replica has active workers and check queue age separately. Run `npm run demo` only on the isolated evaluation deployment.

Migrations run in filename order inside an advisory-locked transaction. Add a numbered SQL migration for each change. Keep rollouts compatible with older replicas, back up first and rehearse restores. SIGTERM closes streams and stops worker loops. PostgreSQL rolls back uncommitted work after abrupt termination. Persisted jobs and deadlines are picked up by another worker.

## Observe and troubleshoot

Fastify emits JSON request logs with request IDs. Match `error.request_id` from a failed response to its log entry. Use the following read-only checks against the application database. Readiness checks the database connection. A growing backlog can still indicate stalled queue delivery.

```sql
-- A growing oldest due age indicates worker lag or repeated failure.
SELECT count(*) AS due, now() - min(due_at) AS oldest_due
FROM dispatch_jobs WHERE due_at <= now();

-- Find overdue jobs with their retry counts and any pending reservation.
SELECT j.order_id, j.attempts, now() - j.due_at AS overdue, o.expires_at
FROM dispatch_jobs j
LEFT JOIN offers o ON o.order_id = j.order_id AND o.state = 'PENDING'
WHERE j.due_at <= now()
ORDER BY j.due_at LIMIT 20;

-- Count fresh rider locations and inspect recent offer outcomes.
SELECT count(*) AS online
FROM locations WHERE seen_at > now() - interval '60 seconds';

SELECT state, count(*) FROM offers
WHERE created_at > now() - interval '5 minutes' GROUP BY state;

-- These two checks should return no rows.
SELECT order_id, count(*) FROM offers
WHERE state IN ('PENDING','ACCEPTED')
GROUP BY order_id HAVING count(*) > 1;

SELECT a.id, a.capacity, count(*) AS occupied
FROM actors a JOIN offers o ON o.rider_id = a.id
WHERE o.state IN ('PENDING','ACCEPTED')
GROUP BY a.id HAVING count(*) > a.capacity;
```

| Symptom | First checks |
| --- | --- |
| READY with no offer | Check worker count, due jobs, last GPS receipt, radius, cooldown and reserved slots |
| Late accept returns 409 | Read the inbox again. A new offer always has a new ID |
| Webhook returns 401 | Compare exact UTF-8 bytes, clock skew, signature header and environment secret |
| SSE is quiet | Check the initial frame, heartbeat, proxy buffering, owner token and LISTEN connection |
| ETA is null | Check assignment and GPS freshness. Cancelled orders have a null ETA, delivered orders have zero |

## Deployment boundaries

- At 50,000 orders/day, daily mean arrival is about 0.58 orders/s. Peak traffic and active rider count determine sizing. A fleet of 1,000 riders at five-second intervals produces about 200 upserts/s. Benchmark peak writes, index churn, database CPU, autovacuum, queue lag and SSE fan-out on the intended hardware.
- Budget up to 24 pool connections plus one dedicated LISTEN connection per native process. Hosted instances each use a pool of up to eight and poll active streams. SQL notifications contain order IDs only. Each subscriber reads an authorized snapshot. Large fan-out can benefit from sharing reads per order per process.
- Prices are customer-supplied for the exercise. A commercial checkout needs server-authoritative pricing, payment reconciliation and refund handling. The mock provider has only a success event.
- Actor issuance and expiring bearer tokens cover the exercise. A production identity service would manage login, renewal and revocation. Rider coordinates are self-reported. The ETA uses geometric distance and assumptions about travel, with no traffic feed.
- When a model key is configured, the question text goes to the model provider. Tomato supplies no separate order record, GPS or credentials to the model. Tool selection falls back locally on error or after three seconds. Do not put sensitive details in questions.
- An accepted rider who loses GPS keeps the assignment. Tracking hides stale coordinates, support surfaces the offline condition, and operations can investigate. Automatic reassignment after acceptance would require an explicit release policy to prevent two riders collecting the same order.
