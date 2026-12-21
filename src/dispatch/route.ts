import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { type Api, allow, byId, type Coords, coords, errors, forbidden, id, object } from '../http.js';

export interface Load {
  id: string;
  pickup: Coords | null;
  drop: Coords;
}
interface Stop {
  order_id: string;
  action: 'PICKUP' | 'DROPOFF';
  location: Coords;
}
interface Plan {
  distance: number;
  stops: Stop[];
}

function metres(a: Coords, b: Coords) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((a.lat - b.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((a.lng - b.lng) * rad) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

// Two orders have at most six legal sequences. For higher capacities bound
// planning cost by exploring the closest next legal stop at each step.
function solve(start: Coords, loads: Load[], greedy: boolean): Plan {
  if (!loads.length) return { distance: 0, stops: [] };
  const choices = loads
    .map((load) => ({ load, distance: metres(start, load.pickup ?? load.drop) }))
    .sort((a, b) => a.distance - b.distance);
  let best: Plan = { distance: Infinity, stops: [] };
  for (const { load, distance } of choices) {
    const next = load.pickup ?? load.drop;
    const remaining = load.pickup
      ? loads.map((l) => (l === load ? { ...l, pickup: null } : l))
      : loads.filter((l) => l !== load);
    const tail = solve(next, remaining, greedy);
    if (distance + tail.distance < best.distance) {
      best = {
        distance: distance + tail.distance,
        stops: [
          { order_id: load.id, action: load.pickup ? 'PICKUP' : 'DROPOFF', location: next },
          ...tail.stops,
        ],
      };
    }
    if (greedy) break;
  }
  return best;
}

export function plan(start: Coords, loads: Load[]) {
  const route = solve(start, loads, loads.length > 2);
  let from = start;
  let seconds = 0;
  const stops = route.stops.map((stop) => {
    // 25% detour at 18 km/h, plus pickup and handoff handling time.
    seconds +=
      Math.ceil((metres(from, stop.location) * 1.25) / 5) + (stop.action === 'PICKUP' ? 90 : 30);
    from = stop.location;
    return { ...stop, eta_seconds: seconds };
  });
  return { distance_m: Math.round(route.distance), stops };
}

export function routes(api: Api, pool: Pool) {
  const result = object({
    distance_m: Type.Integer(),
    stops: Type.Array(
      object({
        order_id: id,
        action: Type.Union([Type.Literal('PICKUP'), Type.Literal('DROPOFF')]),
        location: coords,
        eta_seconds: Type.Integer(),
      }),
    ),
  });
  api.get(
    '/api/riders/:id/route',
    {
      onRequest: allow('rider'),
      schema: {
        tags: ['Riders'],
        summary: 'Plan a shared pickup and delivery route from a fresh ping',
        params: byId,
        response: { 200: object({ route: Type.Union([result, Type.Null()]) }), ...errors },
      },
    },
    async (req) => {
      if (req.params.id !== req.user.sub) forbidden();
      const {
        rows: [row],
      } = await pool.query<Coords & { loads: Load[] }>(
        `
      SELECT position[0] AS lng,position[1] AS lat,route_loads(rider_id) AS loads FROM locations
      WHERE rider_id=$1 AND seen_at>statement_timestamp()-interval '60 seconds'`,
        [req.params.id],
      );
      return { route: row ? plan(row, row.loads) : null };
    },
  );
}
