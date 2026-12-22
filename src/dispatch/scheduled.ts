import type { Pool } from 'pg';
import type { Config } from '../config.js';
import { dispatchOne } from './worker.js';

export type Publish = (orderId: string, delaySeconds: number, idempotencyKey?: string) => Promise<void>;

// PostgreSQL remains authoritative. A callback only gives a due job a chance to run.
// A duplicate or early callback cannot move an offer deadline or steal another order.
export async function dispatchScheduled(
  pool: Pool,
  config: Pick<Config, 'radius' | 'surgeRadius'>,
  orderId: string,
  messageId: string,
  publish: Publish,
) {
  await dispatchOne(pool, config.radius, config.surgeRadius, orderId);
  const {
    rows: [job],
  } = await pool.query<{ delay: number; attempts: number }>(
    `
    SELECT greatest(1, ceil(extract(epoch FROM (due_at-clock_timestamp())))::int) AS delay,
           attempts FROM dispatch_jobs WHERE order_id=$1`,
    [orderId],
  );
  if (!job) return;
  // Empty searches for abandoned orders should not keep a function running.
  // A pending offer resets attempts to zero and always uses its actual deadline.
  const idleBackoff = job.attempts > 120 ? 60 : job.attempts > 30 ? 10 : 1;
  await publish(orderId, Math.max(job.delay, idleBackoff), `follow-${messageId}`);
}
