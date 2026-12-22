import type { ServerResponse } from 'node:http';
import { Client, type Pool } from 'pg';
import { type Api, ApiError, allow, byId, errors } from './http.js';
import { snapshot, terminal } from './orders/view.js';

type Subscription = { refresh: () => void; end: () => void };

// One dedicated LISTEN connection per API process. Notifications are hints,
// never a source of truth. A fresh read also heals missed updates on reconnect.
export async function tracking(api: Api, pool: Pool, url: string, streamLifetimeMs?: number) {
  const subscribers = new Map<string, Set<Subscription>>();
  let stopped = false;
  let client: Client | undefined;
  let retry: NodeJS.Timeout | undefined;

  function scheduleReconnect() {
    if (stopped || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      listen().catch((err) => {
        api.log.error({ err }, 'Tracking reconnect failed');
        scheduleReconnect();
      });
    }, 1000);
  }
  async function listen() {
    const connection = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
    client = connection;
    const reconnect = () => {
      if (connection === client) scheduleReconnect();
    };
    connection.on('error', (err) => {
      api.log.error({ err }, 'Tracking connection lost');
      reconnect();
    });
    connection.on('end', reconnect);
    connection.on('notification', ({ payload }) => {
      if (payload) for (const sub of subscribers.get(payload) ?? []) sub.refresh();
    });
    await connection.connect();
    await connection.query('LISTEN tracking');
    for (const group of subscribers.values()) for (const sub of group) sub.refresh();
  }
  // A transaction pooler cannot preserve LISTEN across serverless invocations.
  // Only active streams poll snapshots in that mode.
  if (!streamLifetimeMs) await listen();
  api.addHook('preClose', async () => {
    stopped = true;
    clearTimeout(retry);
    for (const group of subscribers.values()) for (const sub of group) sub.end();
    await client?.end();
  });

  api.get(
    '/api/orders/:id/track',
    {
      onRequest: allow('customer', 'admin'),
      schema: {
        tags: ['Tracking'],
        summary: 'SSE stream of full order snapshots',
        description:
          'Authenticate with Bearer JWT. Each data frame is a GET order response. Terminal states close the stream.',
        params: byId,
        produces: ['text/event-stream'],
        response: { 200: { type: 'string' }, ...errors },
      },
    },
    async (req, reply) => {
      const started = Date.now();
      const initial = await snapshot(pool, req.params.id, req.user);
      // Notifications use PostgreSQL's canonical lowercase UUID spelling.
      const id = initial.id;
      const expiresAt = req.user.exp * 1000;
      if (Date.now() >= expiresAt) throw new ApiError(401, 'UNAUTHORIZED', 'Token expired');
      if (stopped) throw new ApiError(503, 'NOT_READY', 'Tracking is shutting down');
      reply.hijack();
      const stream = reply.raw;
      // A client may have disconnected while the first snapshot was in flight.
      if (stream.destroyed) return;
      stream.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      });
      const group = subscribers.get(id) ?? new Set<Subscription>();
      subscribers.set(id, group);
      let previous = '';
      let running = false;
      let dirty = false;
      let closed = false;
      let gpsExpiry: NodeJS.Timeout | undefined;
      function end() {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        clearInterval(poll);
        clearTimeout(expiry);
        clearTimeout(gpsExpiry);
        group.delete(subscription);
        if (!group.size) subscribers.delete(id);
        if (!stream.destroyed) stream.end();
      }
      function send(order: typeof initial) {
        if (Date.now() >= expiresAt) return end();
        const data = JSON.stringify(order);
        if (data !== previous) {
          write(stream, `data: ${data}\n\n`);
          previous = data;
          clearTimeout(gpsExpiry);
          // Silence generates no NOTIFY. Re-read at expiry so a newer ping wins.
          if (order.rider_location) {
            const ttl = Date.parse(order.rider_location.seen_at) + 60_000 - Date.now();
            gpsExpiry = setTimeout(refresh, Math.max(1, ttl + 10));
          }
        }
        if (terminal(order.status)) end();
      }
      async function refresh() {
        dirty = true;
        if (running || closed) return;
        running = true;
        try {
          while (dirty && !closed) {
            dirty = false;
            const order = await snapshot(pool, id, req.user);
            if (!closed) send(order);
          }
        } catch (err) {
          req.log.warn({ err }, 'Tracking read failed');
          end();
        } finally {
          running = false;
        }
      }
      const subscription = { refresh, end };
      group.add(subscription);
      stream.once('close', end);
      const deadline = streamLifetimeMs ? Math.min(expiresAt, started + streamLifetimeMs) : expiresAt;
      const expiry = setTimeout(end, Math.max(1, deadline - Date.now()));
      const poll = streamLifetimeMs ? setInterval(refresh, 750) : undefined;
      const heartbeat = setInterval(() => {
        write(stream, ': heartbeat\n\n');
        if (!poll) void refresh();
      }, 10000);
      send(initial);
      await refresh(); // close the gap between the first read and subscription
    },
  );
}

function write(stream: ServerResponse, data: string) {
  if (!stream.write(data)) stream.destroy(); // slow consumers reconnect to a fresh snapshot
}
