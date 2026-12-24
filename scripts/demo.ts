import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { createClient, type Offer, type Order, origin, type Seed } from './client.js';

const { call, status, pay } = createClient();

const near = { lat: 19.076, lng: 72.8777 };
const {
  customers: [customer],
  riders: [rider],
  restaurants: [restaurant],
} = await call<Seed>('eval/actors', undefined, {
  riders: 1,
  customers: 1,
  restaurants: 1,
  rider_capacity: 2,
  near,
});
assert.ok(customer && rider && restaurant);
const order = await call<Order>(
  'orders',
  customer,
  { restaurant_id: restaurant.id, total: 34900, delivery_location: { ...near, lat: 19.09 } },
  { 'Idempotency-Key': randomUUID() },
);
console.log('Tracking order', order.id);
const stream = await fetch(`${origin}/api/orders/${order.id}/track`, {
  headers: { authorization: `Bearer ${customer.token}` },
  signal: AbortSignal.timeout(20000),
});
assert.ok(stream.ok && stream.body);
const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
let buffer = '';
async function next(): Promise<void> {
  while (!buffer.includes('\n\n')) {
    const { value, done } = await reader.read();
    if (done) throw new Error('SSE closed too early');
    buffer += value;
  }
  const index = buffer.indexOf('\n\n');
  const frame = buffer.slice(0, index);
  buffer = buffer.slice(index + 2);
  if (frame.startsWith(':')) return next();
  const event = JSON.parse(frame.slice(6));
  console.log(event.status, {
    paid: event.paid,
    assigned: Boolean(event.rider_id),
    eta_seconds: event.eta_seconds,
  });
}
await next();
await pay(order);
await next();
for (const step of ['ACCEPTED', 'READY']) {
  await status(order.id, restaurant, step);
  await next();
}
const base = `riders/${rider.id}`;
let offer: Offer | undefined;
for (let i = 0; i < 40 && !offer; i++) {
  await pause(150);
  const inbox = await call<{ offers: Offer[] }>(`${base}/offers`, rider);
  offer = inbox.offers.find((value) => value.order_id === order.id);
}
assert.ok(offer, 'No offer received. Run against an isolated evaluation database.');
await call(`${base}/offers/${offer.offer_id}/accept`, rider, {});
await next();
await status(order.id, rider, 'PICKED_UP');
await next();
for (const lat of [19.08, 19.088]) {
  await call(`${base}/location`, rider, { ...near, lat });
  await next();
}
const support = await call<{ answer: string }>('support/ask', customer, {
  order_id: order.id,
  question: 'Where is my order?',
});
console.log(support.answer);
await status(order.id, rider, 'DELIVERED');
await next();
assert.equal((await reader.read()).done, true);
