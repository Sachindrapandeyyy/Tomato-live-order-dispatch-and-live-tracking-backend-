import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

test('the simulator stops before accepting another run’s offer and cancels paced work', async (t) => {
  const actor = { id: 'fixture', token: 'fixture', capacity: 2 };
  const claims: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/eval/actors') {
      return res.end(
        JSON.stringify({ riders: [actor], restaurants: [actor], customers: [actor, actor] }),
      );
    }
    if (req.url === '/api/orders') return res.end(JSON.stringify({ id: 'local', total: 1000 }));
    if (req.url?.endsWith('/offers')) {
      return res.end(JSON.stringify({ offers: [{ order_id: 'foreign', offer_id: 'unrelated' }] }));
    }
    if (req.url?.endsWith('/accept')) claims.push(req.url);
    res.end('{}');
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  // The second producer would otherwise sleep for 52.5 seconds after the first error.
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'scripts/simulate.ts', '2', '1', '--paced'],
    {
      env: { ...process.env, BASE_URL: `http://127.0.0.1:${address.port}`, WEBHOOK_SECRET: 'fixture' },
      timeout: 15000,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let error = '';
  child.stderr.on('data', (chunk) => {
    error += chunk;
  });
  const [code, signal] = await once(child, 'close');
  assert.deepEqual(claims, []);
  assert.equal(signal, null);
  assert.equal(code, 1, error);
  assert.match(error, /Found unrelated offer/);
});
