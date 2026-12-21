# Running Tomato

[API and walkthrough](../README.md) · [Configuration template](../.env.example) · [Migrations](../db)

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
| `DATABASE_URL` | Required PostgreSQL connection URI. A direct or session-pooled connection is needed for LISTEN |
| `TEST_DATABASE_URL` | Disposable database ending in `_test`. Tests create and drop only their own random schema |
| `POSTGRES_PASSWORD` | Generated for local Compose. Use URL-safe characters in this profile |
| `JWT_SECRET` | Required, at least 32 characters. The setup script generates 48 random bytes |
| `WEBHOOK_SECRET` | Required, at least 16 characters. Evaluation uses `whsec_aiopen_r2_test` |
| `ENABLE_EVAL` | Off unless the value is exactly `true`. Local setup enables it |
| `HOST`, `PORT` | Native server uses `127.0.0.1` and `3000`. The container listens on `0.0.0.0:3000` |
| `DISPATCH_WORKERS` | Four loops per process. Range 0–16. Use zero for an API-only replica |
| `DISPATCH_RADIUS_M`, `SURGE_RADIUS_M` | 5000 and 7500 metres. Set equal to enforce one hard radius |
| `RATE_LIMIT_PER_MINUTE` | 1200 requests per actor or anonymous IP, per process |
| `OPENAI_API_KEY`, `SUPPORT_MODEL` | Optional tool selection. Default model `gpt-4.1-mini`. Omit the key for offline operation |

The evaluation route has a separate 30 requests/minute limit per IP. Support allows 60/minute per actor. The in-memory limiter resets on restart. For a fleet, set a shared limit at the ingress. Under a reverse proxy, the API sees the proxy IP for anonymous traffic.

## Deploy the image

1. Build with `docker build -t tomato:local .`. The multi-stage image runs compiled JavaScript as the unprivileged `node` user. It includes SQL migrations and production dependencies.
2. Provision PostgreSQL 17 and supply `DATABASE_URL`, `JWT_SECRET` and `WEBHOOK_SECRET` through the deployment's secret store. Use a database role with rights to create schema objects on first start. Keep the working directory at `/service`. All replicas must share the same database and signing secrets.
3. For a dedicated automated evaluation, set `ENABLE_EVAL=true` and `WEBHOOK_SECRET=whsec_aiopen_r2_test`. Use synthetic data only. For any other environment, disable the hook and replace the public test secret. Startup rejects that public key outside evaluation.
4. Route TLS traffic to container port 3000. Preserve the Authorization and X-Signature headers and the exact webhook bytes. Disable response buffering and transformation on SSE paths. Set proxy idle timeouts above the 10-second heartbeat.
5. Check `GET /health/live` and `GET /health/ready`. Both bypass API rate limits. Readiness returns `503` if its database query fails. Confirm at least one replica has active workers and check queue age separately. Run `npm run demo` only on the isolated evaluation deployment.

Migrations run in filename order inside an advisory-locked transaction. Add a numbered SQL migration for each change. Keep rollouts compatible with older replicas, back up first and rehearse restores. SIGTERM closes streams and stops worker loops. PostgreSQL rolls back uncommitted work after abrupt termination. Persisted jobs and deadlines are picked up by another worker.

## Observe and troubleshoot

Fastify emits JSON request logs with request IDs. Match `error.request_id` from a failed response to its log entry. Use the following reads against the application database during load tests.

```sql
-- A growing oldest due age indicates worker lag or repeated failure.
SELECT count(*) AS due, now() - min(due_at) AS oldest_due
FROM dispatch_jobs WHERE due_at <= now();

-- Distinguish a fleet shortage from slow acceptance.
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
| ETA is null | Check assignment, a GPS ping within 60 seconds and terminal status |

## Deployment boundaries

- At 50,000 orders/day, daily mean arrival is about 0.58 orders/s. Peak traffic and active rider count determine sizing. A fleet of 1,000 riders at five-second intervals produces about 200 upserts/s. Benchmark peak writes, index churn, database CPU, autovacuum, queue lag and SSE fan-out on the intended hardware.
- Budget up to 24 pool connections plus one dedicated LISTEN connection per process. SQL notifications contain order IDs only. Each subscriber reads an authorized snapshot. Large fan-out can benefit from sharing reads per order per process.
- Prices are customer-supplied for the exercise. A commercial checkout needs server-authoritative pricing, payment reconciliation and refund handling. The mock provider has only a success event.
- Actor issuance and expiring bearer tokens cover the exercise. A production identity service would manage login, renewal and revocation. Rider coordinates are self-reported. The ETA uses geometric distance and assumptions about travel, with no traffic feed.
- When a model key is configured, the question text goes to the model provider. Tomato supplies no separate order record, GPS or credentials to the model. Tool selection falls back locally on error or after three seconds. Do not put sensitive details in questions.
- An accepted rider who loses GPS keeps the assignment. Tracking hides stale coordinates, support surfaces the offline condition, and operations can investigate. Automatic reassignment after acceptance would require an explicit release policy to prevent two riders collecting the same order.
