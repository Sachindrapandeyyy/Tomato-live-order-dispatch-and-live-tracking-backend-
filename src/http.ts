import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { type Static, type TObject, type TProperties, Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export const typed = (app: FastifyInstance) => app.withTypeProvider<TypeBoxTypeProvider>();
export type Api = ReturnType<typeof typed>;
export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Actor {
  sub: string;
  role: Role;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: Actor;
    user: Actor & { exp: number };
  }
}

export class ApiError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export function conflict(message: string): never {
  throw new ApiError(409, 'CONFLICT', message);
}
export function missing(resource = 'Order'): never {
  throw new ApiError(404, 'NOT_FOUND', `${resource} not found`);
}
export function forbidden(): never {
  throw new ApiError(403, 'FORBIDDEN', 'Insufficient permissions');
}

export function allow(...roles: Role[]) {
  return async (req: FastifyRequest) => {
    try {
      await req.jwtVerify();
    } catch {
      throw new ApiError(401, 'UNAUTHORIZED', 'A valid bearer token is required');
    }
    if (!roles.includes(req.user.role)) forbidden();
  };
}

export const object = <T extends TProperties>(properties: T): TObject<T> =>
  Type.Object(properties, { additionalProperties: false });
// The validator also accepts UUID URNs. PostgreSQL expects a bare UUID.
export const id = Type.String({ format: 'uuid', minLength: 36, maxLength: 36 });
export const byId = object({ id });
export const coords = object({
  lat: Type.Number({ minimum: -90, maximum: 90 }),
  lng: Type.Number({ minimum: -180, maximum: 180 }),
});
export type Coords = Static<typeof coords>;
export const money = Type.Integer({
  minimum: 1,
  maximum: 2147483647,
  description: 'Amount in minor currency units',
});
export const errors = {
  default: object({
    error: object({
      code: Type.String(),
      message: Type.String(),
      request_id: Type.String(),
    }),
  }),
};
export const ok = object({ ok: Type.Boolean() });
