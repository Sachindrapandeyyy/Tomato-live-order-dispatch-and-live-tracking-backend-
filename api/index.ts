import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { finished } from 'node:stream/promises';
import { build } from '../src/app.js';
import { publish, runtime } from '../src/hosting/vercel.js';
import { ApiError } from '../src/http.js';

async function start() {
  const { settings, pool, ensureDatabase } = runtime();
  return build(settings, pool, true, {
    ensureDatabase,
    streamLifetimeMs: 270000,
    enqueue: async (orderId) => {
      try {
        await publish(orderId, 0);
      } catch (error) {
        console.error(
          'Dispatch publication failed',
          error instanceof Error ? error.name : 'QueueError',
          error instanceof Error
            ? error.message.replace(/\S*:\/\/\S+|[\w.-]{48,}/g, '[redacted]').slice(0, 230)
            : undefined,
        );
        throw new ApiError(
          503,
          'QUEUE_UNAVAILABLE',
          'Dispatch unavailable. Retry the READY transition.',
        );
      }
    },
  });
}
let starting: ReturnType<typeof start> | undefined;

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  starting ??= start().catch((error) => {
    starting = undefined;
    throw error;
  });
  try {
    const api = await starting;
    const done = finished(res, { cleanup: true });
    api.server.emit('request', req, res);
    await done;
  } catch (error) {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) {
      res.end();
      return;
    }
    const request_id = randomUUID();
    console.error(
      'Tomato initialization failed',
      request_id,
      error instanceof Error ? error.name : 'UnknownError',
      error instanceof Error
        ? error.message
            .split('\n')[0]
            ?.replace(/\S*:\/\/\S+/g, '[redacted]')
            .slice(0, 220)
        : undefined,
      error instanceof Error
        ? error.stack
            ?.split('\n')
            .filter((line) => line.trim().startsWith('at ') && !line.includes('/opt/rust'))
            .slice(0, 5)
        : undefined,
    );
    res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(
      JSON.stringify({
        error: { code: 'NOT_READY', message: 'Service temporarily unavailable', request_id },
      }),
    );
  }
}
