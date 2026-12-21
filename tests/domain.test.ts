import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { config } from '../src/config.js';
import { plan } from '../src/dispatch/route.js';
import { validateTransition } from '../src/orders/service.js';
import { type OrderRow, states } from '../src/orders/view.js';
import { localTool, selectTool } from '../src/support/router.js';

const fixture: OrderRow = {
  id: randomUUID(),
  customer_id: randomUUID(),
  restaurant_id: randomUUID(),
  rider_id: randomUUID(),
  status: 'PLACED',
  paid_at: new Date(),
  total: 100,
  request_hash: '',
};

test('all 36 administrative state pairs obey the state machine', () => {
  const allowed = new Set([
    'PLACED ACCEPTED',
    'ACCEPTED READY',
    'READY PICKED_UP',
    'PICKED_UP DELIVERED',
    'PLACED CANCELLED',
    'ACCEPTED CANCELLED',
    'READY CANCELLED',
  ]);
  for (const status of states)
    for (const target of states) {
      const act = () =>
        validateTransition({ ...fixture, status }, { sub: randomUUID(), role: 'admin' }, target);
      if (allowed.has(`${status} ${target}`)) assert.doesNotThrow(act);
      else assert.throws(act, { statusCode: 409 });
    }
  assert.throws(
    () =>
      validateTransition(
        { ...fixture, status: 'READY', rider_id: null },
        { sub: randomUUID(), role: 'admin' },
        'PICKED_UP',
      ),
    { statusCode: 409 },
  );
});

test('route optimizer considers a second pickup before a closer drop to shorten total travel', () => {
  const at = (lng: number) => ({ lat: 0, lng: lng / 1000 });
  const route = plan(at(0), [
    { id: 'a', pickup: null, drop: at(1) },
    { id: 'b', pickup: at(-2), drop: at(4) },
  ]);
  assert.deepEqual(
    route.stops.map((s) => s.order_id),
    ['b', 'a', 'b'],
  );
  assert.ok(route.distance_m > 880 && route.distance_m < 900);
});

test('local intent selection works offline and model output is restricted to named tools', async (t) => {
  assert.equal(localTool('Where is my delivery?'), 'track_order');
  assert.equal(localTool('Why is my order delayed?'), 'explain_delay');
  const settings = config({
    JWT_SECRET: randomUUID(),
    WEBHOOK_SECRET: randomUUID(),
    DATABASE_URL: 'unused',
    OPENAI_API_KEY: 'mock',
  });
  const fake = t.mock.method(globalThis, 'fetch', async (_url: string, request: RequestInit) => {
    const body = JSON.parse(String(request.body));
    assert.equal(body.store, false);
    assert.equal(body.tools.length, 2);
    for (const tool of body.tools) assert.deepEqual(tool.parameters.properties, {});
    return Response.json({ output: [{ type: 'function_call', name: 'explain_delay' }] });
  });
  assert.equal(await selectTool('Still waiting', settings), 'explain_delay');
  fake.mock.mockImplementation(async () =>
    Response.json({ output: [{ type: 'function_call', name: 'change_order' }] }),
  );
  await assert.rejects(selectTool('Order update?', settings), /recognized tool/);
});

test('deployment refuses the public test key without explicit evaluation mode', () => {
  assert.throws(
    () =>
      config({
        DATABASE_URL: 'unused',
        JWT_SECRET: randomUUID(),
        WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      }),
    /private/,
  );
});
