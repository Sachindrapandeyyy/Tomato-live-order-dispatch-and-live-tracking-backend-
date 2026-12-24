import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

// Keep the lazy Vercel runtime in this test file's own process.
test('a failed hosted cold start returns a safe 503 and the next request can initialize', async (t) => {
  Object.assign(process.env, {
    VERCEL_REGION: 'sin1',
    JWT_SECRET: 'too-short',
    WEBHOOK_SECRET: randomUUID(),
    DATABASE_URL: '',
  });
  const { default: handler } = await import('../api/index.js');
  const { runtime } = await import('../src/hosting/vercel.js');
  const server = createServer(handler);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;
  const log = t.mock.method(console, 'error', () => {});
  const unavailable = await fetch(`${base}/health/live`);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get('cache-control'), 'no-store');
  const body = await unavailable.text();
  assert.doesNotMatch(body, /JWT_SECRET|too-short|stack/);
  const { error } = JSON.parse(body);
  assert.equal(error.code, 'NOT_READY');
  assert.ok(error.request_id);
  assert.equal(log.mock.calls[0]?.arguments[1], error.request_id);

  process.env.JWT_SECRET = randomUUID();
  const live = await fetch(`${base}/health/live`);
  assert.equal(live.status, 200);
  const { pool } = runtime();
  t.after(() => pool.end());
  assert.equal((await fetch(`${base}/health/ready`)).status, 503);
  assert.equal(pool.totalCount, 0);
});
