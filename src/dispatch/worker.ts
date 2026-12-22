import { setTimeout as pause } from 'node:timers/promises';
import type { FastifyBaseLogger } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../db.js';

interface Job {
  order_id: string;
  lat: number;
  lng: number;
  attempts: number;
  surge: boolean;
}
interface Slot {
  rider_id: string;
  slot: number;
}

// GiST rejects points outside the bounding square. Exact spherical distance
// filters its corners and orders candidates. Wrap the box at the date line.
async function nearest(tx: PoolClient, job: Job, radius: number) {
  const dy = radius / 111000;
  const dx = Math.min(180, dy / Math.cos(((Math.abs(job.lat) + dy) * Math.PI) / 180));
  const span = Math.abs(job.lat) + dy >= 90 ? 180 : dx;
  const wrap = Math.abs(job.lng) + span > 180;
  const other = job.lng > 0 ? job.lng - 360 : job.lng + 360;
  const {
    rows: [slot],
  } = await tx.query<Slot>(
    `
    SELECT s.rider_id,s.slot FROM locations l
      JOIN rider_slots s ON s.rider_id=l.rider_id
      LEFT JOIN (
        SELECT rider_id, max(expires_at) AS last_expiry
        FROM offers WHERE order_id=$6 AND state='EXPIRED'
        GROUP BY rider_id
      ) AS history ON history.rider_id=s.rider_id
    WHERE (l.position <@ box(point($1::float8-$3,$2::float8-$4),point($1::float8+$3,$2::float8+$4))
      OR ($7 AND l.position <@ box(point($8::float8-$3,$2::float8-$4),point($8::float8+$3,$2::float8+$4))))
      AND l.seen_at > statement_timestamp() - interval '60 seconds'
      AND metres(l.position,point($1,$2)) <= $5
      AND NOT EXISTS (SELECT 1 FROM offers o WHERE o.rider_id=s.rider_id AND o.slot=s.slot
                       AND o.state IN ('PENDING','ACCEPTED'))
      AND (history.last_expiry IS NULL OR history.last_expiry <= statement_timestamp() - interval '60 seconds')
    -- Try the closest untried rider first, then rotate by the oldest timeout.
    ORDER BY history.last_expiry NULLS FIRST, metres(l.position,point($1,$2)),s.slot,s.rider_id
    LIMIT 1 FOR UPDATE OF s SKIP LOCKED`,
    [job.lng, job.lat, span, dy, radius, job.order_id, wrap, other],
  );
  return slot;
}

export function dispatchOne(pool: Pool, radius: number, surgeRadius = radius, orderId?: string) {
  return transaction(pool, async (tx) => {
    // An external wake-up can arrive before the HTTP transaction commits.
    // Wait on its order before reading dispatch_jobs in a fresh statement.
    if (orderId) await tx.query('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    const {
      rows: [job],
    } = await tx.query<Job>(
      `
      SELECT j.order_id,j.attempts,r.lng,r.lat,
        EXISTS(SELECT 1 FROM dispatch_jobs WHERE due_at<=statement_timestamp() OFFSET 24) AS surge
      FROM dispatch_jobs j
      JOIN orders o ON o.id=j.order_id JOIN actors r ON o.restaurant_id=r.id
      WHERE j.due_at <= statement_timestamp() AND o.status='READY' AND o.rider_id IS NULL
        AND ($1::uuid IS NULL OR j.order_id=$1)
      ORDER BY j.due_at LIMIT 1 FOR UPDATE OF o,j SKIP LOCKED`,
      [orderId ?? null],
    );
    if (!job) return false;
    const id = job.order_id;
    await tx.query(
      `UPDATE offers SET state='EXPIRED'
      WHERE order_id=$1 AND state='PENDING' AND expires_at<=clock_timestamp()`,
      [id],
    );
    const slot = await nearest(tx, job, job.surge ? surgeRadius : radius);
    if (slot) {
      // The unique indexes also arbitrate stale READ COMMITTED snapshots.
      const reserved = await tx.query(
        `
        WITH reserved AS (
          INSERT INTO offers(order_id,rider_id,slot) VALUES ($1,$2,$3)
          ON CONFLICT DO NOTHING RETURNING expires_at
        )
        UPDATE dispatch_jobs SET due_at=reserved.expires_at, attempts=0
        FROM reserved WHERE order_id=$1`,
        [id, slot.rider_id, slot.slot],
      );
      if (reserved.rowCount) return true;
    }
    const wait = slot ? 25 : Math.min(2000, 250 * 2 ** Math.min(job.attempts, 3));
    await tx.query(
      `UPDATE dispatch_jobs SET due_at=clock_timestamp()+ $2 * interval '1 millisecond',
      attempts=attempts+1 WHERE order_id=$1`,
      [id, wait],
    );
    return true;
  });
}

export function startWorkers(
  pool: Pool,
  count: number,
  radius: number,
  surgeRadius: number,
  log: FastifyBaseLogger,
) {
  let stopping = false;
  async function run() {
    while (!stopping) {
      try {
        if (!(await dispatchOne(pool, radius, surgeRadius))) await pause(150);
      } catch (error) {
        log.error({ err: error }, 'Dispatch transaction rolled back');
        await pause(500);
      }
    }
  }
  const tasks = Array.from({ length: count }, run);
  return async () => {
    stopping = true;
    await Promise.all(tasks);
  };
}
