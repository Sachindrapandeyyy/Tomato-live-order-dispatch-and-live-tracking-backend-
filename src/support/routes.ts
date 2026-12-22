import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import type { Config } from '../config.js';
import { type Actor, type Api, allow, byId, errors, id, object } from '../http.js';
import { type Order, snapshot, statusSchema, terminal } from '../orders/view.js';
import { reserveQuestion } from './quota.js';
import { localTool, selectTool } from './router.js';

export function classify(order: Order, now = Date.now()) {
  const age = (now - Date.parse(order.updated_at)) / 1000;
  if (terminal(order.status)) return 'CLOSED';
  if (!order.paid) return 'AWAITING_PAYMENT';
  if (order.status === 'PLACED') return 'AWAITING_RESTAURANT';
  if (order.status === 'ACCEPTED') return age >= 900 ? 'LONG_PREPARATION' : 'PREPARING';
  if (!order.rider_id) return age >= 30 ? 'DISPATCH_WAIT' : 'MATCHING_RIDER';
  if (!order.rider_location) return 'RIDER_OFFLINE';
  if (order.status === 'READY') return age >= 600 ? 'PICKUP_WAIT' : 'AWAITING_PICKUP';
  return age >= 1800 ? 'LONG_TRANSIT' : 'IN_TRANSIT';
}
const details: Record<ReturnType<typeof classify>, string> = {
  CLOSED: 'Tracking has ended.',
  AWAITING_PAYMENT: 'Payment confirmation is pending.',
  AWAITING_RESTAURANT: 'The restaurant has not accepted the paid order yet.',
  LONG_PREPARATION:
    'It has been at least 15 minutes since acceptance. The restaurant has not marked it ready.',
  PREPARING: 'The restaurant has accepted your order and has yet to mark it ready.',
  DISPATCH_WAIT: 'No rider has accepted in at least 30 seconds since the food was ready.',
  MATCHING_RIDER: 'Your food is ready and we are looking for a rider.',
  RIDER_OFFLINE: 'There is no fresh rider location. We cannot confirm the reason.',
  PICKUP_WAIT: 'At least 10 minutes have passed since assignment without pickup.',
  AWAITING_PICKUP: 'A rider is assigned. Pickup is pending.',
  LONG_TRANSIT: 'At least 30 minutes have passed since pickup. The cause is unknown.',
  IN_TRANSIT: 'The rider has picked up your order.',
};

function report(order: Order, explain: boolean) {
  const reason = classify(order);
  const location = order.rider_location;
  const position = location
    ? ` Latest rider position is ${location.lat.toFixed(5)}, ${location.lng.toFixed(5)}.`
    : '';
  const eta = terminal(order.status)
    ? ''
    : order.eta_seconds === null
      ? ' No live ETA is available.'
      : ` Estimated arrival in ${Math.ceil(order.eta_seconds / 60)} min.`;
  const explanation =
    explain && ['MATCHING_RIDER', 'IN_TRANSIT', 'PREPARING', 'AWAITING_PICKUP'].includes(reason)
      ? ' There is no confirmed delay reason.'
      : '';
  return {
    order_id: order.id,
    status: order.status,
    eta_seconds: order.eta_seconds,
    delay_reason: reason,
    answer: `Your order is ${order.status}. ${details[reason]}${explanation}${position}${eta}`,
  };
}

const readTools = {
  track_order: async (pool: Pool, id: string, actor: Actor) =>
    report(await snapshot(pool, id, actor), false),
  explain_delay: async (pool: Pool, id: string, actor: Actor) =>
    report(await snapshot(pool, id, actor), true),
};
export function support(api: Api, pool: Pool, config: Config) {
  const response = object({
    order_id: id,
    status: statusSchema,
    eta_seconds: Type.Union([Type.Integer(), Type.Null()]),
    delay_reason: Type.String(),
    answer: Type.String(),
  });
  api.post(
    '/api/support/ask',
    {
      onRequest: allow('customer', 'admin'),
      schema: {
        tags: ['Support'],
        summary: 'Ask about an order or a delay',
        body: object({
          order_id: id,
          question: Type.String({ minLength: 1, maxLength: 500, pattern: '\\S' }),
        }),
        response: { 200: object({ ...response.properties, tool: Type.String() }), ...errors },
      },
    },
    async (req) => {
      const { order_id, question } = req.body;
      await reserveQuestion(pool, req.user.sub);
      if (config.modelKey) await snapshot(pool, order_id, req.user);
      const tool = await selectTool(question, config).catch(() => {
        req.log.warn('Using local support classifier');
        return localTool(question);
      });
      return { tool, ...(await readTools[tool](pool, order_id, req.user)) };
    },
  );
  api.get(
    '/api/admin/orders/:id/delay',
    {
      onRequest: allow('admin'),
      schema: {
        tags: ['Support'],
        summary: 'Classify a delay from operational evidence',
        params: byId,
        response: { 200: response, ...errors },
      },
    },
    (req) => readTools.explain_delay(pool, req.params.id, req.user),
  );
}
