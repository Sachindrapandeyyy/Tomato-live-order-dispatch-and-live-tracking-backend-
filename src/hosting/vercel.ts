import { attachDatabasePool } from '@vercel/functions';
import { QueueClient } from '@vercel/queue';
import { config } from '../config.js';
import { database, migrate } from '../db.js';
import type { Publish } from '../dispatch/scheduled.js';

export const queue = new QueueClient();
export const publish: Publish = async (orderId, delaySeconds, idempotencyKey) => {
  await queue.send('tomato-dispatch', { orderId }, { delaySeconds, idempotencyKey });
};

// Swagger and liveness don't need a database connection. Share the first
// migration attempt across concurrent requests and allow retries on failure.
function createRuntime() {
  const settings = config(process.env, { deferDatabase: true });
  const pool = database(settings.url, 8);
  attachDatabasePool(pool);
  let ready: Promise<void> | undefined;
  async function ensureDatabase() {
    if (!settings.url) throw new Error('DATABASE_URL is missing');
    ready ??= migrate(pool).catch((error) => {
      ready = undefined;
      throw error;
    });
    await ready;
  }
  return { settings, pool, ensureDatabase };
}
let instance: ReturnType<typeof createRuntime> | undefined;
export function runtime() {
  instance ??= createRuntime();
  return instance;
}
