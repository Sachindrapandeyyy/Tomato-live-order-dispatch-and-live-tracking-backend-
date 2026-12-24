import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';

import {
  type Actor,
  Conflict,
  createClient,
  type Offer,
  type Order,
  origin,
  type Rider,
  type Seed,
} from './client.js';

const controller = new AbortController();
const { call, status, pay } = createClient(controller.signal);
const wait = (ms: number) => pause(ms, undefined, { signal: controller.signal });

const orderCount = Number(process.argv[2] ?? 200);
const riderCount = Number(process.argv[3] ?? 100);
assert.ok(Number.isInteger(orderCount) && orderCount >= 1 && orderCount <= 500);
assert.ok(Number.isInteger(riderCount) && riderCount >= 1 && riderCount <= 500);
const near = { lat: Number(process.env.SIM_LAT ?? 12.97), lng: Number(process.env.SIM_LNG ?? 77.59) };
const paced = process.argv.includes('--paced');
const started = Date.now();
const deadline = started + 120000;
const orders = new Map<string, { readyAt: number; customer: Actor; total: number }>();
const owners = new Map<string, string>();
const latency: number[] = [];
let completed = 0;
let peakLoad = 0;
let pings = 0;
let rejected = 0;

async function parallel<T>(values: T[], fn: (item: T, index: number) => Promise<void>, limit = 20) {
  const queue = values.entries();
  await Promise.all(
    Array.from({ length: Math.min(values.length, limit) }, async () => {
      for (const [i, value] of queue) await fn(value, i);
    }),
  );
}

async function create(customer: Actor, restaurant: Actor, i: number) {
  const order = await call<Order>(
    'orders',
    customer,
    {
      restaurant_id: restaurant.id,
      total: 1000 + i,
      delivery_location: { lat: near.lat + 0.01 * Math.sin(i), lng: near.lng + 0.01 * Math.cos(i) },
    },
    { 'Idempotency-Key': randomUUID() },
  );
  await pay(order);
  await status(order.id, restaurant, 'ACCEPTED');
  orders.set(order.id, { readyAt: Date.now(), customer, total: order.total });
  await status(order.id, restaurant, 'READY');
}

async function drive(rider: Rider, i: number) {
  const base = `riders/${rider.id}`;
  const loads = new Map<string, number>();
  let nextPing = 0;
  while (completed < orderCount) {
    assert.ok(Date.now() < deadline, `Timed out after ${completed} deliveries, ${owners.size} claims`);
    if (Date.now() >= nextPing) {
      const angle = i * 2.4 + (Date.now() - started) / 45000;
      nextPing = Date.now() + 5000;
      await call(`${base}/location`, rider, {
        lat: near.lat + 0.002 * Math.sin(angle),
        lng: near.lng + 0.002 * Math.cos(angle),
      });
      pings++;
    }
    for (const [id, due] of loads) {
      if (due > Date.now()) continue;
      const result = await status(id, rider, 'DELIVERED');
      assert.equal(result.rider_id, rider.id);
      assert.equal(result.status, 'DELIVERED');
      loads.delete(id);
      completed++;
    }
    if (loads.size < rider.capacity) {
      const { offers } = await call<{ offers: Offer[] }>(`${base}/offers`, rider);
      assert.ok(offers.length + loads.size <= rider.capacity, 'Over-reserved rider');
      for (const { offer_id, order_id: id } of offers) {
        // A shared evaluation fleet can deliver offers from a different run.
        const ready = orders.get(id)?.readyAt;
        assert.ok(ready, 'Found unrelated offer. Use an isolated evaluation database.');
        const claim = () =>
          call<Order>(`${base}/offers/${offer_id}/accept`, rider, {}).catch((err) => {
            if (!(err instanceof Conflict)) throw err;
            rejected++;
            return null;
          });
        const results = (await Promise.all([claim(), claim()])).filter((x) => x !== null);
        assert.equal(results.length, 1, 'Expected exactly one successful acceptance');
        assert.equal(results[0]?.rider_id, rider.id);
        assert.equal(results[0]?.id, id);
        assert.ok(!owners.has(id), 'Duplicate assignment');
        owners.set(id, rider.id);
        latency.push(Date.now() - ready);
        loads.set(id, Date.now() + 5000);
        peakLoad = Math.max(peakLoad, loads.size);
        assert.ok(loads.size <= rider.capacity, 'Capacity breached');
        await status(id, rider, 'PICKED_UP');
      }
    }
    await wait(paced ? 900 : 400);
  }
}

async function run() {
  const seed = await call<Seed>('eval/actors', undefined, {
    riders: riderCount,
    restaurants: 10,
    customers: orderCount,
    near,
    rider_capacity: 2,
  });
  console.log(`Running ${orderCount} orders with ${riderCount} moving riders at ${origin}`);
  await Promise.all([
    parallel(seed.customers, async (customer, i) => {
      const restaurant = seed.restaurants[i % seed.restaurants.length];
      assert.ok(restaurant);
      // Pace against one origin so individual HTTP latencies do not accumulate.
      if (paced) await wait(Math.max(0, started + i * (105000 / orderCount) - Date.now()));
      await create(customer, restaurant, i);
    }),
    parallel(seed.riders, drive, riderCount),
  ]);
  const finished = Date.now();
  assert.ok(finished <= deadline, 'Workload exceeded the 120 second budget');
  assert.equal(orders.size, orderCount);
  assert.equal(owners.size, orderCount);
  assert.equal(rejected, orderCount);
  assert.equal(completed, orderCount);
  // A successful write alone cannot establish what a customer subsequently sees.
  // Read every order back outside the timed window using its own customer token.
  await parallel(
    [...orders],
    async ([id, { customer, total }]) => {
      const view = await call<Order>(`orders/${id}`, customer);
      assert.equal(view.id, id);
      assert.equal(view.total, total);
      assert.equal(view.paid, true);
      assert.equal(view.rider_id, owners.get(id));
      assert.equal(view.status, 'DELIVERED');
      assert.equal(view.eta_seconds, 0);
    },
    10,
  );
  latency.sort((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        delivered: completed,
        unique_assignments: owners.size,
        duplicate_accepts_rejected: rejected,
        peak_load: peakLoad,
        location_pings: pings,
        verified_customer_reads: orders.size,
        elapsed_ms: finished - started,
        ready_to_accept_p50_ms: latency[Math.ceil(orderCount * 0.5) - 1],
        ready_to_accept_p95_ms: latency[Math.ceil(orderCount * 0.95) - 1],
      },
      null,
      2,
    ),
  );
}
await run().catch((error) => {
  // Stop paced producers and rider requests before letting the event loop drain.
  controller.abort();
  console.error(error);
  process.exitCode = 1;
});
