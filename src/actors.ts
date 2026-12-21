import { Type } from '@sinclair/typebox';
import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.js';
import { type Api, allow, type Coords, coords, errors, id, object, type Role } from './http.js';

export async function createActors(
  tx: PoolClient,
  role: Role,
  count: number,
  near: Coords,
  capacity: number,
  seedLocation = false,
) {
  const { rows } = await tx.query<{ id: string; capacity: number }>(
    `
    WITH created AS (
      INSERT INTO actors(role,lat,lng,capacity)
      SELECT $1,$2,$3,$4 FROM generate_series(1,$5::int) RETURNING *
    ), slots AS (
      INSERT INTO rider_slots(rider_id,capacity,slot)
      SELECT id,capacity,generate_series(1,capacity) FROM created
    ), online AS (
      INSERT INTO locations(rider_id,position)
      SELECT id,point(lng,lat) FROM created WHERE role='rider' AND $6::boolean
    )
    SELECT id,capacity FROM created`,
    [role, near.lat, near.lng, role === 'rider' ? capacity : 0, count, seedLocation],
  );
  return rows;
}

export function actors(api: Api, pool: Pool, evaluation: boolean) {
  const token = Type.String();
  const actor = object({ id, token });
  const rider = object({ id, token, capacity: Type.Integer() });
  const count = Type.Integer({ minimum: 0, maximum: 500 });
  const capacity = Type.Integer({ minimum: 1, maximum: 10 });
  function issue(role: Role, rows: { id: string; capacity: number }[]) {
    return rows.map((row) => ({ ...row, token: api.jwt.sign({ sub: row.id, role }) }));
  }
  api.post(
    '/api/admin/actors',
    {
      onRequest: allow('admin'),
      schema: {
        tags: ['Actors'],
        summary: 'Provision a single actor as an administrator',
        body: object({
          role: Type.Union([
            Type.Literal('customer'),
            Type.Literal('restaurant'),
            Type.Literal('rider'),
          ]),
          near: coords,
          capacity: Type.Optional(capacity),
        }),
        response: { 201: rider, ...errors },
      },
    },
    async (req, reply) => {
      const { role, near, capacity } = req.body;
      const rows = await transaction(pool, (tx) => createActors(tx, role, 1, near, capacity ?? 1));
      const [created] = issue(role, rows);
      if (!created) throw new Error('Actor creation failed');
      return reply.code(201).send(created);
    },
  );
  if (!evaluation) return;
  api.post(
    '/api/eval/actors',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['Actors'],
        security: [],
        summary: 'Seed evaluation actors with one-day tokens',
        body: object({
          riders: count,
          restaurants: count,
          customers: count,
          near: coords,
          rider_capacity: capacity,
        }),
        response: {
          200: object({
            riders: Type.Array(rider),
            restaurants: Type.Array(actor),
            customers: Type.Array(actor),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const { riders, restaurants, customers, near, rider_capacity } = req.body;
      return transaction(pool, async (tx) => ({
        riders: issue('rider', await createActors(tx, 'rider', riders, near, rider_capacity, true)),
        restaurants: issue('restaurant', await createActors(tx, 'restaurant', restaurants, near, 0)),
        customers: issue('customer', await createActors(tx, 'customer', customers, near, 0)),
      }));
    },
  );
}
