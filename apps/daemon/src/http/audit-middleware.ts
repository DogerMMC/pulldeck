import type { Context } from 'hono';
import type { AppContext } from '../context.js';
import { clientIp, getPrincipal } from './auth-middleware.js';

/** Map HTTP method + path to a stable audit action name. */
export function actionFor(method: string, path: string): string {
  const cleaned = path.replace(/^\/api\/v1/, '').replace(/^\/+/, '');
  const segments = cleaned.split('/').filter(Boolean);
  const [resource, id, verb] = segments;
  const name = resource ?? 'unknown';
  const isParam = (value: string | undefined) => Boolean(value && /^(app|mch|dep|rule|ch|job|bkp|cln|usr|tok|grp|var|sec|act|rt|tpl|ct)_/.test(value));
  if (verb) return `${name}.${verb}`;
  if (id && isParam(id)) return `${name}.update`;
  return `${name}.${method === 'POST' ? 'create' : method === 'DELETE' ? 'delete' : 'update'}`;
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Audit every mutating request after it succeeds (status < 400).
 * GET requests that expose decrypted secrets are audited explicitly by the services.
 */
export function auditMiddleware(context: AppContext) {
  return async (c: Context, next: () => Promise<void>) => {
    const method = c.req.method;
    const isMutation = MUTATING.has(method);
    if (!isMutation) {
      await next();
      return;
    }
    await next();
    if (c.res.status >= 400) return;
    // Login/logout are handled explicitly and never contain a principal.
    if (c.req.path === '/api/v1/auth/login') return;
    const principal = c.get('principal') as ReturnType<typeof getPrincipal> | undefined;
    context.audit.record({
      actor: principal?.actor ?? 'anonymous',
      actorType: principal?.actorType ?? 'system',
      action: actionFor(method, c.req.path),
      method,
      path: c.req.path,
      statusCode: c.res.status,
      ip: clientIp(c),
    });
  };
}
