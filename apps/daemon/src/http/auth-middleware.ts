import type { MiddlewareHandler } from 'hono';
import type { Principal } from '../services/auth.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../lib/errors.js';

export interface AuthVariables {
  principal: Principal;
}

/** Extract the bearer token from `Authorization` or the `token` query (WS upgrade). */
export function extractToken(headerValue: string | undefined, queryToken: string | undefined): string | undefined {
  if (headerValue) {
    const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
    if (match) return match[1]!.trim();
    return headerValue.trim();
  }
  return queryToken;
}

/** Bearer token / session auth. Throws 401 with the unified error envelope. */
export function authMiddleware(context: AppContext): MiddlewareHandler {
  return async (c, next) => {
    const token = extractToken(c.req.header('authorization'), c.req.query('token'));
    try {
      const principal = context.auth.authenticate(token);
      c.set('principal', principal);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('unauthorized', 'authentication failed');
    }
    await next();
  };
}

/** Write guard: viewer sessions may only read. */
export function writeGuard(context: AppContext): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') {
      await next();
      return;
    }
    const principal = c.get('principal') as Principal | undefined;
    if (principal) context.auth.requireWrite(principal);
    await next();
  };
}

export function adminGuard(context: AppContext): MiddlewareHandler {
  return async (c, next) => {
    const principal = c.get('principal') as Principal | undefined;
    if (principal) context.auth.requireAdmin(principal);
    await next();
  };
}

export function getPrincipal(c: { get: (key: string) => unknown }): Principal {
  const principal = c.get('principal') as Principal | undefined;
  if (!principal) throw new ApiError('unauthorized', 'authentication required');
  return principal;
}

/** Client IP from proxy headers (daemon may sit behind Caddy). */
export function clientIp(c: { req: { header: (name: string) => string | undefined } }): string {
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0]!.trim();
  return c.req.header('x-real-ip') ?? 'unknown';
}
