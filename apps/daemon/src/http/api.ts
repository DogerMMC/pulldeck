import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger as honoLogger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import type { AppContext } from '../context.js';
import { HealthResponse } from '@pulldeck/shared';
import { newId } from '../lib/ids.js';
import { apiNotFound, handleError } from './errors.js';
import { authMiddleware, writeGuard } from './auth-middleware.js';
import { auditMiddleware } from './audit-middleware.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerAppRoutes, registerRuntimeConfigRoutes, registerWebhookRoutes } from './routes/apps.js';
import { registerMachineRoutes } from './routes/machines.js';
import { registerContainerRoutes } from './routes/containers.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerOpsRoutes } from './routes/ops.js';

/**
 * REST surface under `/api/v1`:
 *   public:      /health, /auth/login, /webhooks/github/:appId, /config/resolve (app token)
 *   secured:     everything else (session or desktop bearer token)
 * The public router is mounted before the secured one so middleware never leaks across.
 */
export function createApiRouter(context: AppContext): Hono {
  const api = new Hono();

  api.use('*', secureHeaders());
  api.use('*', cors({ origin: (origin) => origin ?? '*', credentials: false }));
  api.use('*', async (c, next) => {
    const requestId = newId('req');
    c.set('requestId' as never, requestId as never);
    c.header('x-request-id', requestId);
    await next();
  });
  if (!context.env.isTest) api.use('*', honoLogger());

  // ---------------- public router ----------------

  const publicRoutes = new Hono();
  publicRoutes.get('/health', (c) => {
    const body: HealthResponse = {
      status: 'ok',
      version: context.env.version,
      time: new Date().toISOString(),
      uptimeSeconds: Math.round((Date.now() - context.startedAt) / 1000),
      docker: { mode: context.docker.mode, available: context.docker.mode === 'docker' },
      caddy: { mode: context.proxy.isManaged() ? 'managed' : 'dry-run', available: context.proxy.isManaged() },
    };
    return c.json(body);
  });
  // Alias used as the default machine probe path.
  publicRoutes.get('/healthz', (c) => c.redirect('/api/v1/health', 307));
  registerAuthRoutes(publicRoutes, context);
  registerWebhookRoutes(publicRoutes, context);
  registerRuntimeConfigRoutes(publicRoutes, context);
  api.route('/', publicRoutes);

  // ---------------- secured router ----------------

  const secured = new Hono();
  secured.use('*', authMiddleware(context));
  secured.use('*', writeGuard(context));
  secured.use('*', auditMiddleware(context));
  registerAppRoutes(secured, context);
  registerMachineRoutes(secured, context);
  registerContainerRoutes(secured, context);
  registerConfigRoutes(secured, context);
  registerOpsRoutes(secured, context);
  api.route('/', secured);

  api.notFound(apiNotFound);
  return api;
}

export function attachErrorHandler(app: Hono, context: AppContext): void {
  app.onError(handleError(context));
}
