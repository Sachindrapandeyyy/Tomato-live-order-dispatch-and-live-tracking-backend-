import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import { actors } from './actors.js';
import type { Config } from './config.js';
import { riders } from './dispatch/riders.js';
import { startWorkers } from './dispatch/worker.js';
import { docs } from './docs.js';
import { ApiError, typed } from './http.js';
import { orders } from './orders/routes.js';
import { payments } from './payments.js';
import { support } from './support/routes.js';
import { tracking } from './tracking.js';

export interface Hosting {
  enqueue: (orderId: string) => Promise<void>;
  streamLifetimeMs: number;
  ensureDatabase?: () => Promise<void>;
}
export async function build(config: Config, pool: Pool, logging = false, hosting?: Hosting) {
  const api = typed(
    Fastify({
      logger: logging,
      bodyLimit: 65536,
      requestTimeout: 15000,
      ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
    }),
  );
  api.setErrorHandler((err, req, reply) => {
    const error = err as { statusCode?: number; validation?: unknown; message?: string };
    const status =
      err instanceof ApiError
        ? err.statusCode
        : error.statusCode && error.statusCode >= 400 && error.statusCode < 500
          ? error.statusCode
          : 500;
    if (status === 500) req.log.error({ err }, 'Request failed');
    const code =
      err instanceof ApiError
        ? err.code
        : status === 500
          ? 'INTERNAL_ERROR'
          : status === 429
            ? 'RATE_LIMITED'
            : 'INVALID_REQUEST';
    const message = status === 500 ? 'Internal server error' : (error.message ?? 'Invalid request');
    return reply.code(status).send({ error: { code, message, request_id: req.id } });
  });
  api.setNotFoundHandler(async () => {
    throw new ApiError(404, 'NOT_FOUND', 'Route not found');
  });
  await api.register(jwt, {
    secret: config.jwtSecret,
    sign: { expiresIn: '24h', algorithm: 'HS256' },
    verify: { algorithms: ['HS256'] },
  });
  await api.register(rateLimit, {
    max: config.rateLimit,
    timeWindow: '1 minute',
    hook: 'preHandler',
    keyGenerator: (req) => req.user?.sub ?? req.ip,
  });
  await api.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato • Dispatch and tracking',
        version: '1.0.0',
        description:
          'Money is in minor units. All timestamps are UTC. Use a bearer token from the evaluation or admin endpoints.',
      },
      components: {
        securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
      security: [{ bearer: [] }],
    },
  });
  docs(api);
  api.get('/health/live', { config: { rateLimit: false }, schema: { hide: true } }, async () => ({
    ok: true,
  }));
  if (hosting?.ensureDatabase) {
    const ensureDatabase = hosting.ensureDatabase;
    api.addHook('preHandler', async (req) => {
      const path = req.routeOptions.url;
      if (path !== '/health/ready' && !path?.startsWith('/api/')) return;
      try {
        await ensureDatabase();
      } catch (error) {
        req.log.warn(
          { reason: error instanceof Error ? error.name : 'DatabaseError' },
          'Database initialization failed',
        );
        throw new ApiError(503, 'NOT_READY', 'Database unavailable');
      }
    });
  }
  api.get('/health/ready', { config: { rateLimit: false }, schema: { hide: true } }, async (req) => {
    try {
      await pool.query('SELECT 1');
      return { ok: true };
    } catch (err) {
      req.log.warn({ err }, 'Readiness probe failed');
      throw new ApiError(503, 'NOT_READY', 'Database unavailable');
    }
  });
  api.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'));
  actors(api, pool, config.evaluation);
  orders(api, pool, hosting?.enqueue);
  riders(api, pool);
  support(api, pool, config);
  await api.register(async (scoped) => payments(typed(scoped), pool, config.webhookSecret));
  await tracking(api, pool, config.url, hosting?.streamLifetimeMs);
  const stop = startWorkers(
    pool,
    hosting ? 0 : config.workers,
    config.radius,
    config.surgeRadius,
    api.log,
  );
  api.addHook('onClose', async () => {
    await stop();
  });
  await api.ready();
  return api;
}
