import jwt from '@fastify/jwt';
import Fastify from 'fastify';
import { createActors } from './actors.js';
import { config } from './config.js';
import { database, migrate, transaction } from './db.js';

const settings = config();
const pool = database(settings.url);
const api = Fastify();
try {
  await api.register(jwt, { secret: settings.jwtSecret, sign: { expiresIn: '1h', algorithm: 'HS256' } });
  await migrate(pool);
  const [admin] = await transaction(pool, (tx) => createActors(tx, 'admin', 1, { lat: 0, lng: 0 }, 0));
  if (!admin) throw new Error('Could not create administrator');
  console.log(api.jwt.sign({ sub: admin.id, role: 'admin' }));
} finally {
  await pool.end();
  await api.close();
}
