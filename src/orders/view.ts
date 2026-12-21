import { Type } from '@sinclair/typebox';
import type { Pool, PoolClient } from 'pg';
import { type Load, plan } from '../dispatch/route.js';
import { type Actor, type Coords, coords, id, missing, money, object } from '../http.js';

export const states = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof states)[number];
export const statusSchema = Type.Union(states.map((s) => Type.Literal(s)));
const timestamp = Type.String({ format: 'date-time' });
export const orderSchema = object({
  id,
  customer_id: id,
  restaurant_id: id,
  rider_id: Type.Union([id, Type.Null()]),
  status: statusSchema,
  total: money,
  paid: Type.Boolean(),
  delivery_location: coords,
  rider_location: Type.Union([object({ ...coords.properties, seen_at: timestamp }), Type.Null()]),
  eta_seconds: Type.Union([Type.Integer(), Type.Null()]),
  created_at: timestamp,
  updated_at: timestamp,
});

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: Status;
  paid_at: Date | null;
  total: number;
  request_hash: string;
}
interface SnapshotRow extends OrderRow {
  lat: number;
  lng: number;
  rider_lat: number | null;
  rider_lng: number | null;
  seen_at: Date | null;
  loads: Load[] | null;
  created_at: Date;
  updated_at: Date;
}
export function owns(actor: Actor, row: OrderRow) {
  return (
    actor.role === 'admin' ||
    (actor.role === 'restaurant' && actor.sub === row.restaurant_id) ||
    (actor.role === 'customer' && actor.sub === row.customer_id) ||
    (actor.role === 'rider' && actor.sub === row.rider_id)
  );
}

export function terminal(status: Status) {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

function estimate(row: SnapshotRow) {
  if (row.status === 'DELIVERED') return 0;
  if (!row.loads || row.rider_lat === null || row.rider_lng === null) return null;
  const route = plan({ lat: row.rider_lat, lng: row.rider_lng }, row.loads);
  return (
    route.stops.find((stop) => stop.order_id === row.id && stop.action === 'DROPOFF')?.eta_seconds ??
    null
  );
}

export async function snapshot(db: Pool | PoolClient, orderId: string, actor: Actor) {
  const {
    rows: [row],
  } = await db.query<SnapshotRow>(
    `
    SELECT o.*,o.destination[0] AS lng,o.destination[1] AS lat,
      l.position[0] AS rider_lng,l.position[1] AS rider_lat,l.seen_at,
      route_loads(l.rider_id) AS loads
    FROM orders o
    LEFT JOIN locations l ON l.rider_id=o.rider_id AND o.status IN ('READY','PICKED_UP')
      AND l.seen_at > statement_timestamp() - interval '60 seconds'
    WHERE o.id=$1`,
    [orderId],
  );
  if (!row || !owns(actor, row)) missing();
  const delivery_location: Coords = { lat: row.lat, lng: row.lng };
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    total: row.total,
    paid: row.paid_at !== null,
    delivery_location,
    rider_location: row.seen_at
      ? {
          lat: row.rider_lat as number,
          lng: row.rider_lng as number,
          seen_at: row.seen_at.toISOString(),
        }
      : null,
    eta_seconds: estimate(row),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}
export type Order = Awaited<ReturnType<typeof snapshot>>;
