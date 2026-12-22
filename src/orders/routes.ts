import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { type Api, allow, byId, coords, errors, id, money, object } from '../http.js';
import { place, transition } from './service.js';
import { orderSchema, snapshot, statusSchema } from './view.js';

export function orders(api: Api, pool: Pool, enqueue?: (orderId: string) => Promise<void>) {
  const all = allow('customer', 'restaurant', 'admin', 'rider');
  const response = { 200: orderSchema, ...errors };
  api.post(
    '/api/orders',
    {
      onRequest: allow('customer'),
      schema: {
        tags: ['Orders'],
        summary: 'Place an order as a customer',
        headers: Type.Object({
          'idempotency-key': Type.String({ minLength: 1, maxLength: 128, pattern: '^[!-~]+$' }),
        }),
        body: object({ restaurant_id: id, total: money, delivery_location: Type.Optional(coords) }),
        response: { 201: orderSchema, ...response },
      },
    },
    async (req, reply) => {
      const { restaurant_id, total, delivery_location } = req.body;
      const { order, created } = await place(
        pool,
        req.user,
        req.headers['idempotency-key'],
        restaurant_id,
        total,
        delivery_location,
      );
      return reply.code(created ? 201 : 200).send(order);
    },
  );
  api.get(
    '/api/orders/:id',
    {
      onRequest: all,
      schema: { tags: ['Orders'], summary: 'Read your current order snapshot', params: byId, response },
    },
    (req) => snapshot(pool, req.params.id, req.user),
  );
  api.post(
    '/api/orders/:id/status',
    {
      onRequest: all,
      schema: {
        tags: ['Orders'],
        summary: 'Advance the order or cancel before pickup',
        params: byId,
        body: object({ status: statusSchema }),
        response,
      },
    },
    (req) => transition(pool, req.user, req.params.id, req.body.status, enqueue),
  );
}
