import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { dispatchScheduled } from '../src/dispatch/scheduled.js';

// The Node test runner isolates this file in its own process. Use real HTTP,
// migrations and PostgreSQL. Only the transport to Vercel Queues is replaced.
test('Vercel entry point serves a signed order through SSE with a separately scheduled worker', async (t) => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost/missing');
  assert.ok(url.pathname.endsWith('_test'), 'Set TEST_DATABASE_URL to a disposable *_test database');
  const schema = `hosted_${randomUUID().replaceAll('-', '')}`;
  url.searchParams.set('options', `-c search_path=${schema}`);
  Object.assign(process.env, {
    DATABASE_URL: url.href,
    JWT_SECRET: randomUUID(),
    ENABLE_EVAL: 'true',
    WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
    OPENAI_API_KEY: '',
    VERCEL_REGION: 'sin1',
  });
  const { runtime, queue, publish } = await import('../src/hosting/vercel.js');
  const { default: handler } = await import('../api/index.js');
  const { pool, settings } = runtime();
  const server = createServer(handler);
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  });
  await pool.query(`CREATE SCHEMA ${schema}`);
  const messages: { id: string; delay: number }[] = [];
  let worker: Promise<void> | undefined;
  t.mock.method(
    queue,
    'send',
    async (topic: string, body: { orderId: string }, options: { delaySeconds: number }) => {
      assert.equal(topic, 'tomato-dispatch');
      const messageId = randomUUID();
      messages.push({ id: body.orderId, delay: options.delaySeconds });
      if (!options.delaySeconds) {
        // Exercise delivery before the publishing transaction releases its lock.
        worker = dispatchScheduled(pool, settings, body.orderId, messageId, publish);
        worker.catch(() => {}); // awaited below after the HTTP demo
      }
      return { messageId };
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  process.env.BASE_URL = `http://127.0.0.1:${addr.port}`;
  const probes = await Promise.all(
    Array.from({ length: 4 }, () => fetch(`${process.env.BASE_URL}/health/ready`)),
  );
  for (const res of probes) assert.equal(res.status, 200);
  await import('../scripts/demo.js');
  await worker;
  assert.equal(messages.length, 2);
  assert.equal(messages[0]?.delay, 0);
  assert.equal(messages[0]?.id, messages[1]?.id);
  assert.equal(messages[1]?.delay, 30);
  const { rows } = await pool.query('SELECT id, status FROM orders');
  assert.deepEqual(rows, [{ id: messages[0]?.id, status: 'DELIVERED' }]);
  assert.equal((await pool.query('SELECT * FROM dispatch_jobs')).rowCount, 0);
});
