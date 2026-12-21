import { createHmac, timingSafeEqual } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { changed, transaction } from './db.js';
import { type Api, ApiError, conflict, errors, id, money, object, ok } from './http.js';
import { lockOrder } from './orders/service.js';

export function verifySignature(
  raw: Buffer,
  header: unknown,
  secret: string,
  now = Math.floor(Date.now() / 1000),
) {
  const match = typeof header === 'string' && /^t=(\d{1,12}),v1=([a-fA-F0-9]{64})$/.exec(header);
  if (!match || Math.abs(now - Number(match[1])) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${match[1]}.`).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(match[2] as string, 'hex'));
}

export function payments(api: Api, pool: Pool, secret: string) {
  // Encapsulated parser retains the exact bytes including whitespace and key order.
  api.removeContentTypeParser('application/json');
  const parse = api.getDefaultJsonParser('error', 'error');
  api.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, raw, done) => {
    if (!Buffer.isBuffer(raw) || !verifySignature(raw, req.headers['x-signature'], secret)) {
      return done(new ApiError(401, 'INVALID_SIGNATURE', 'Invalid or stale payment signature'));
    }
    parse(req, raw.toString('utf8'), done);
  });
  api.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['Payments'],
        security: [],
        summary: 'Record a signed payment success',
        headers: Type.Object({
          'x-signature': Type.String({ description: 't=unix-seconds,v1=hex-hmac-sha256' }),
        }),
        body: object({
          id: Type.String({ minLength: 1, maxLength: 160, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' }),
          type: Type.Literal('payment.succeeded'),
          data: object({ order_id: id, amount: money }),
        }),
        response: { 200: ok, ...errors },
      },
    },
    async (req) => {
      const { id, data } = req.body;
      return transaction(pool, async (tx) => {
        const order = await lockOrder(tx, data.order_id);
        if (order.status !== 'PLACED' || order.paid_at) conflict('Order is not awaiting payment');
        if (data.amount !== order.total) conflict('Amount does not match the order total');
        const event = await tx.query(
          'INSERT INTO payment_events(id,order_id,amount) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [id, order.id, data.amount],
        );
        if (!event.rowCount) conflict('Payment event already processed');
        await tx.query(
          'UPDATE orders SET paid_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1',
          [order.id],
        );
        await changed(tx, order.id);
        return { ok: true };
      });
    },
  );
}
