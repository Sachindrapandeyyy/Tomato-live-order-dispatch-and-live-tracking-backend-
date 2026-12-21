import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool, type PoolClient } from 'pg';

export function database(url: string, max = 24) {
  const pool = new Pool({
    connectionString: url,
    max,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    idle_in_transaction_session_timeout: 15000,
  });
  pool.on('error', (err) => console.error('Idle database connection failed', err.message));
  return pool;
}

export async function transaction<T>(pool: Pool, work: (tx: PoolClient) => Promise<T>) {
  const tx = await pool.connect();
  let discard = false;
  try {
    await tx.query('BEGIN');
    const result = await work(tx);
    await tx.query('COMMIT');
    return result;
  } catch (error) {
    // A failed rollback leaves the session in an unknown transaction state.
    await tx.query('ROLLBACK').catch(() => {
      discard = true;
    });
    throw error;
  } finally {
    tx.release(discard);
  }
}

export async function migrate(pool: Pool) {
  await transaction(pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(72862384)');
    await tx.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    const directory = resolve('db');
    for (const name of (await readdir(directory)).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()) {
      if ((await tx.query('SELECT 1 FROM schema_migrations WHERE name=$1', [name])).rowCount) continue;
      await tx.query(await readFile(resolve(directory, name), 'utf8'));
      await tx.query('INSERT INTO schema_migrations VALUES ($1)', [name]);
    }
  });
}

export async function changed(tx: PoolClient, orderId: string) {
  // Adding or removing a stop can also change another customer's ETA.
  await tx.query(
    `SELECT pg_notify('tracking',id::text) FROM orders
    WHERE id=$1 OR (status IN ('READY','PICKED_UP') AND
      rider_id=(SELECT rider_id FROM orders WHERE id=$1))`,
    [orderId],
  );
}
