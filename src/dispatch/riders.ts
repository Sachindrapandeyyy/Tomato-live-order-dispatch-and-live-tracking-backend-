import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { changed, transaction } from '../db.js';
import {
  type Api,
  allow,
  byId,
  conflict,
  coords,
  errors,
  forbidden,
  id,
  missing,
  object,
  ok,
} from '../http.js';
import { lockOrder } from '../orders/service.js';
import { orderSchema, snapshot } from '../orders/view.js';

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

export function riders(api: Api, pool: Pool) {
  const onRequest = allow('rider');
  const check = (rider: string, owner: string) => {
    if (rider !== owner) forbidden();
  };
  api.post(
    '/api/riders/:id/location',
    {
      onRequest,
      schema: {
        tags: ['Riders'],
        summary: 'Upsert the latest GPS ping',
        params: byId,
        body: coords,
        response: { 200: ok, ...errors },
      },
    },
    async (req) => {
      const { id } = req.params;
      check(id, req.user.sub);
      await pool.query(
        `WITH ping AS (
      INSERT INTO locations(rider_id,position) VALUES ($1,point($2,$3))
      ON CONFLICT (rider_id) DO UPDATE SET position=excluded.position, seen_at=clock_timestamp()
      WHERE locations.seen_at <= excluded.seen_at RETURNING rider_id
    ) SELECT pg_notify('tracking',o.id::text) FROM orders o JOIN ping p ON p.rider_id=o.rider_id
      WHERE o.status IN ('READY','PICKED_UP')`,
        [id, req.body.lng, req.body.lat],
      );
      return { ok: true };
    },
  );
  api.get(
    '/api/riders/:id/offers',
    {
      onRequest,
      schema: {
        tags: ['Riders'],
        summary: 'List unexpired offers',
        params: byId,
        response: {
          200: object({ offers: Type.Array(object({ offer_id: id, order_id: id })) }),
          ...errors,
        },
      },
    },
    async (req) => {
      check(req.params.id, req.user.sub);
      const { rows } = await pool.query<{ offer_id: string; order_id: string }>(
        `SELECT id AS offer_id,order_id FROM offers
      WHERE rider_id=$1 AND state='PENDING' AND expires_at>statement_timestamp() ORDER BY created_at`,
        [req.params.id],
      );
      return { offers: rows };
    },
  );
  api.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      onRequest,
      schema: {
        tags: ['Riders'],
        summary: 'Claim a reserved slot before the 30 second deadline',
        params: object({ id, offerId: id }),
        response: { 200: orderSchema, ...errors },
      },
    },
    async (req) => {
      check(req.params.id, req.user.sub);
      return acceptOffer(pool, req.params.id, req.params.offerId);
    },
  );
}
