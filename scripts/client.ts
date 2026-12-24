import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

export interface Actor {
  id: string;
  token: string;
}
export interface Rider extends Actor {
  capacity: number;
}
export interface Seed {
  riders: Rider[];
  restaurants: Actor[];
  customers: Actor[];
}
export interface Offer {
  offer_id: string;
  order_id: string;
}
export interface Order {
  id: string;
  total: number;
  paid: boolean;
  status: string;
  rider_id: string | null;
  eta_seconds: number | null;
}
export const origin = process.env.BASE_URL ?? 'http://127.0.0.1:3000';

export class Conflict extends Error {}

export function createClient(signal?: AbortSignal) {
  async function call<T>(
    path: string,
    actor?: Actor,
    body?: object,
    headers: Record<string, string> = {},
  ): Promise<T> {
    const timeout = AbortSignal.timeout(15000);
    const response = await fetch(`${origin}/api/${path}`, {
      method: body ? 'POST' : 'GET',
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        ...(actor ? { authorization: `Bearer ${actor.token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
    });
    const data = await response.json();
    if (response.status === 409) throw new Conflict(path);
    assert.ok(response.ok, `${path} returned ${response.status} ${JSON.stringify(data)}`);
    return data as T;
  }

  const status = (id: string, actor: Actor, status: string) =>
    call<Order>(`orders/${id}/status`, actor, { status });

  async function pay(order: Order) {
    const payment = {
      id: randomUUID(),
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    };
    const t = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test')
      .update(`${t}.${JSON.stringify(payment)}`)
      .digest('hex');
    await call('payments/webhook', undefined, payment, { 'X-Signature': `t=${t},v1=${signature}` });
  }

  return { call, status, pay };
}
