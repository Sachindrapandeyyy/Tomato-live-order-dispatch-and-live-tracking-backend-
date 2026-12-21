import type { Pool } from 'pg';
import { changed, transaction } from '../db.js';
import { type Coords, conflict, missing } from '../http.js';
import { lockOrder } from '../orders/service.js';
import { snapshot } from '../orders/view.js';
import { type Load, plan } from './route.js';

export function acceptOffer(pool: Pool, rider: string, offerId: string) {
  return transaction(pool, async (tx) => {
    const {
      rows: [offer],
    } = await tx.query<{ order_id: string }>('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [
      offerId,
      rider,
    ]);
    if (!offer) missing('Offer');
    // Worker, cancellation and acceptance all serialize on this order first.
    const order = await lockOrder(tx, offer.order_id);
    if (order.status !== 'READY' || order.rider_id) conflict('Order is no longer available');
    const accepted = await tx.query(
      `UPDATE offers SET state='ACCEPTED'
      WHERE id=$1 AND state='PENDING' AND expires_at>clock_timestamp()
        AND EXISTS (SELECT 1 FROM locations WHERE rider_id=$2 AND seen_at>clock_timestamp()-interval '60 seconds')`,
      [offerId, rider],
    );
    if (!accepted.rowCount) conflict('Offer expired, inactive, or rider offline');
    await tx.query('UPDATE orders SET rider_id=$2,updated_at=clock_timestamp() WHERE id=$1', [
      order.id,
      rider,
    ]);
    await tx.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [order.id]);
    await changed(tx, order.id);
    return snapshot(tx, order.id, { sub: rider, role: 'rider' });
  });
}

export async function recordPing(pool: Pool, rider: string, position: Coords) {
  await pool.query(
    `WITH ping AS (
      -- Preserve the receipt time from before any row-lock wait, even on update.
      INSERT INTO locations(rider_id,position,seen_at) VALUES ($1,point($2,$3),statement_timestamp())
      ON CONFLICT (rider_id) DO UPDATE SET position=excluded.position, seen_at=excluded.seen_at
      WHERE locations.seen_at <= excluded.seen_at RETURNING rider_id
    ) SELECT pg_notify('tracking',o.id::text) FROM orders o JOIN ping p ON p.rider_id=o.rider_id
      WHERE o.status IN ('READY','PICKED_UP')`,
    [rider, position.lng, position.lat],
  );
}

export async function listOffers(pool: Pool, rider: string) {
  const { rows } = await pool.query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id,order_id FROM offers
      WHERE rider_id=$1 AND state='PENDING' AND expires_at>statement_timestamp()
        AND EXISTS (SELECT 1 FROM locations WHERE rider_id=$1 AND seen_at>statement_timestamp()-interval '60 seconds')
      ORDER BY created_at`,
    [rider],
  );
  return rows;
}

export async function routeFor(pool: Pool, rider: string) {
  const {
    rows: [row],
  } = await pool.query<Coords & { loads: Load[] }>(
    `
      SELECT position[0] AS lng,position[1] AS lat,route_loads(rider_id) AS loads FROM locations
      WHERE rider_id=$1 AND seen_at>statement_timestamp()-interval '60 seconds'`,
    [rider],
  );
  return row ? plan(row, row.loads) : null;
}
