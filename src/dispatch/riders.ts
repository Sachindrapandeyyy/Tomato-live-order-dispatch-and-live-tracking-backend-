import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { type Api, allow, byId, coords, errors, forbidden, id, object, ok } from '../http.js';
import { orderSchema } from '../orders/view.js';
import { acceptOffer, listOffers, recordPing, routeFor } from './service.js';

export function riders(api: Api, pool: Pool) {
  const onRequest = allow('rider');
  function riderId(req: { params: { id: string }; user: { sub: string } }) {
    if (req.params.id.toLowerCase() !== req.user.sub) forbidden();
    return req.user.sub;
  }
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
      await recordPing(pool, riderId(req), req.body);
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
      return { offers: await listOffers(pool, riderId(req)) };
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
      return acceptOffer(pool, riderId(req), req.params.offerId);
    },
  );

  const result = object({
    distance_m: Type.Integer(),
    stops: Type.Array(
      object({
        order_id: id,
        action: Type.Union([Type.Literal('PICKUP'), Type.Literal('DROPOFF')]),
        location: coords,
        eta_seconds: Type.Integer(),
      }),
    ),
  });
  api.get(
    '/api/riders/:id/route',
    {
      onRequest,
      schema: {
        tags: ['Riders'],
        summary: 'Plan a shared pickup and delivery route from a fresh ping',
        params: byId,
        response: { 200: object({ route: Type.Union([result, Type.Null()]) }), ...errors },
      },
    },
    async (req) => {
      return { route: await routeFor(pool, riderId(req)) };
    },
  );
}
