import assert from 'node:assert/strict';
import { type ChildProcess, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, request } from 'node:http';
import { build } from '../src/app.js';
import { config } from '../src/config.js';
import { database, migrate } from '../src/db.js';

const host = '127.0.0.1';

async function serve() {
  const settings = config();
  const pool = database(settings.url);
  await migrate(pool);
  const api = await build(settings, pool);
  const address = await api.listen({ host, port: 0 });
  process.send?.(Number(new URL(address).port));
  process.once('disconnect', async () => {
    await api.close();
    await pool.end();
  });
}

// Each side of the proxy manages its own connection and HTTP framing.
// Forwarding Fastify's 72 s keep-alive hint makes clients reuse sockets
// beyond the proxy's much shorter idle timeout.
function forwardedHeaders(headers: IncomingHttpHeaders) {
  const copy = { ...headers };
  for (const name of headers.connection?.split(',') ?? []) delete copy[name.trim().toLowerCase()];
  delete copy.connection;
  delete copy['keep-alive'];
  delete copy['transfer-encoding'];
  return copy;
}

async function checkReplicas() {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost/missing');
  assert.ok(url.pathname.endsWith('_test'), 'Set TEST_DATABASE_URL to a disposable *_test database');
  const schema = `replicas_${randomUUID().replaceAll('-', '')}`;
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = database(url.href);
  const env = {
    ...process.env,
    DATABASE_URL: url.href,
    JWT_SECRET: randomUUID(),
    ENABLE_EVAL: 'true',
    DISPATCH_WORKERS: '6',
    WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
    OPENAI_API_KEY: '',
  };
  const children: ChildProcess[] = [];
  // Deliberately send consecutive requests (including duplicate accepts) to alternating processes.
  const counts = [0, 0];
  const ports: number[] = [];
  let next = 0;
  const proxy = createServer((req, res) => {
    const index = next++ % ports.length;
    counts[index] = (counts[index] ?? 0) + 1;
    const upstream = request(
      {
        host,
        port: ports[index],
        path: req.url,
        method: req.method,
        headers: forwardedHeaders(req.headers),
      },
      (response) => {
        res.writeHead(response.statusCode ?? 502, forwardedHeaders(response.headers));
        response.pipe(res);
      },
    );
    upstream.on('error', (err) => res.destroy(err));
    res.once('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  });

  await db.query(`CREATE SCHEMA ${schema}`);
  try {
    for (let i = 0; i < 2; i++) {
      const child = fork(new URL(import.meta.url), ['serve'], { env, execArgv: [] });
      children.push(child);
      const [port] = await once(child, 'message', { signal: AbortSignal.timeout(15000) });
      assert.ok(Number.isInteger(port) && port > 0);
      ports.push(port);
    }
    proxy.listen(0, host);
    await once(proxy, 'listening');
    const address = proxy.address();
    assert.ok(address && typeof address !== 'string');
    const BASE_URL = `http://${host}:${address.port}`;
    const health = await fetch(`${BASE_URL}/health/live`);
    assert.equal(health.status, 200);
    await health.json();
    const hint = health.headers.get('keep-alive')?.match(/timeout=(\d+)/i);
    if (hint) {
      assert.ok(Number(hint[1]) * 1000 <= proxy.keepAliveTimeout, 'Proxy overstated socket lifetime');
    }
    for (const [script, args, lat] of [
      ['demo', [], '19.076'],
      ['simulate', ['300', '100'], '22.57'],
      ['simulate', ['200', '100'], '28.64'],
    ] as const) {
      const client = fork(new URL(`../scripts/${script}.js`, import.meta.url), [...args], {
        env: { ...env, BASE_URL, SIM_LAT: lat, SIM_LNG: '77.59' },
        execArgv: [],
        timeout: 130000,
      });
      const [code] = await once(client, 'exit');
      assert.equal(code, 0, `${script} failed`);
    }
    const {
      rows: [audit],
    } = await db.query(`SELECT
      (SELECT count(*)::int FROM orders WHERE status='DELIVERED') delivered,
      (SELECT count(*)::int FROM dispatch_jobs) pending_jobs,
      (SELECT count(*)::int FROM offers WHERE state='COMPLETED') completed_offers,
      (SELECT count(*)::int FROM payment_events) payments,
      (SELECT count(*)::int FROM order_history) transitions,
      (SELECT count(*)::int FROM orders o
       WHERE o.status<>'DELIVERED'
          OR NOT EXISTS (SELECT 1 FROM payment_events e WHERE e.order_id=o.id AND e.amount=o.total)
          OR (SELECT count(*) FROM offers f WHERE f.order_id=o.id AND f.state='COMPLETED' AND f.rider_id=o.rider_id)<>1
          OR (SELECT array_agg(h.status::text ORDER BY h.sequence) FROM order_history h WHERE h.order_id=o.id)
             IS DISTINCT FROM ARRAY['PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED']) mismatches`);
    console.log({ requests_per_process: counts, audit });
    assert.deepEqual(audit, {
      delivered: 501,
      pending_jobs: 0,
      completed_offers: 501,
      payments: 501,
      transitions: 2505,
      mismatches: 0,
    });
  } finally {
    proxy.close();
    proxy.closeAllConnections();
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        if (child.connected) child.disconnect();
        const deadline = setTimeout(() => child.kill(), 5000);
        try {
          await exited;
        } finally {
          clearTimeout(deadline);
        }
      }),
    );
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  }
}

if (process.argv[2] === 'serve' && process.send) await serve();
else await checkReplicas();
