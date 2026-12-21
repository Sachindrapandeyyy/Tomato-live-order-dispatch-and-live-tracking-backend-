import { build } from './app.js';
import { config } from './config.js';
import { database, migrate } from './db.js';

const settings = config();
const pool = database(settings.url);
try {
  await migrate(pool);
  const api = await build(settings, pool, true);
  const shutdown = async () => {
    await api.close();
    await pool.end();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  await api.listen({ host: settings.host, port: settings.port });
} catch (error) {
  console.error(error);
  process.exit(1);
}
