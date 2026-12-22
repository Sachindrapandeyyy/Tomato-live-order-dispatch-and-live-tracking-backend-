import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { changed, transaction } from '../db.js';
import { type Actor, type Coords, conflict, forbidden, missing } from '../http.js';
import { type OrderRow, owns, type Status, snapshot } from './view.js';

export async function lockOrder(tx: PoolClient, id: string) {
  const {
    rows: [order],
  } = await tx.query<OrderRow>('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id]);
  if (!order) missing();
  return order;
}

async function record(tx: PoolClient, id: string, status: Status, actor: Actor) {
  await tx.query('INSERT INTO order_history(order_id,status,actor_id) VALUES ($1,$2,$3)', [
    id,
    status,
    actor.sub,
  ]);
  await changed(tx, id);
}

export function place(
  pool: Pool,
  actor: Actor,
  key: string,
  restaurant: string,
  total: number,
  drop?: Coords,
) {
  const hash = createHash('sha256')
    .update(JSON.stringify([restaurant.toLowerCase(), total, drop?.lat, drop?.lng]))
    .digest('hex');
  return transaction(pool, async (tx) => {
    const result = await tx.query<{ id: string }>(
      `
      INSERT INTO orders(customer_id,restaurant_id,idempotency_key,request_hash,total,destination)
      SELECT c.id,r.id,$3,$4,$5,point(coalesce($6,c.lng),coalesce($7,c.lat))
      FROM actors c,actors r WHERE c.id=$1 AND c.role='customer' AND r.id=$2 AND r.role='restaurant'
      ON CONFLICT (customer_id,idempotency_key) DO NOTHING RETURNING id`,
      [actor.sub, restaurant, key, hash, total, drop?.lng, drop?.lat],
    );
    const created = result.rows[0];
    if (created) await record(tx, created.id, 'PLACED', actor);
    const {
      rows: [order],
    } = await tx.query<OrderRow>(
      'SELECT id,request_hash FROM orders WHERE customer_id=$1 AND idempotency_key=$2',
      [actor.sub, key],
    );
    if (!order) missing('Restaurant');
    if (order.request_hash !== hash) conflict('Idempotency key already used with a different request');
    return { created: Boolean(created), order: await snapshot(tx, order.id, actor) };
  });
}

const next: Partial<Record<Status, Status>> = {
  PLACED: 'ACCEPTED',
  ACCEPTED: 'READY',
  READY: 'PICKED_UP',
  PICKED_UP: 'DELIVERED',
};

export function validateTransition(order: OrderRow, actor: Actor, target: Status) {
  if (!owns(actor, order)) missing();
  const admin = actor.role === 'admin';
  if (target === 'CANCELLED') {
    if (actor.role === 'rider') forbidden();
    if (actor.role === 'customer' && order.status !== 'PLACED')
      conflict('Customer cancellation closes at acceptance');
    if (!['PLACED', 'ACCEPTED', 'READY'].includes(order.status)) conflict('Cancellation is closed');
    return;
  }
  if (next[order.status] !== target) conflict(`Cannot move from ${order.status} to ${target}`);
  const kitchen = target === 'ACCEPTED' || target === 'READY';
  if (!admin && actor.role !== (kitchen ? 'restaurant' : 'rider')) forbidden();
  if (!order.paid_at) conflict('Payment is required before acceptance');
  if (!kitchen && !order.rider_id) conflict('A rider must accept the offer first');
}

export function transition(
  pool: Pool,
  actor: Actor,
  id: string,
  target: Status,
  enqueue?: (orderId: string) => Promise<void>,
) {
  return transaction(pool, async (tx) => {
    const order = await lockOrder(tx, id);
    validateTransition(order, actor, target);
    await tx.query('UPDATE orders SET status=$2,updated_at=clock_timestamp() WHERE id=$1', [id, target]);
    if (target === 'READY') {
      await tx.query('INSERT INTO dispatch_jobs(order_id) VALUES ($1)', [id]);
    }
    if (target === 'CANCELLED' || target === 'DELIVERED') {
      await tx.query(
        "UPDATE offers SET state=$2 WHERE order_id=$1 AND state IN ('PENDING','ACCEPTED')",
        [id, target === 'CANCELLED' ? 'CANCELLED' : 'COMPLETED'],
      );
      await tx.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [id]);
    }
    await record(tx, id, target, actor);
    const result = await snapshot(tx, id, actor);
    // In push mode the consumer takes this same order lock. Early delivery waits
    // for commit, and a publish failure rolls back READY with the job.
    if (target === 'READY' && enqueue) await enqueue(order.id);
    return result;
  });
}
