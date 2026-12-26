import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { createNodeWebSocket } from '@hono/node-ws';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import type { Server } from 'node:http';
import type { AppContext } from './context.js';
import { attachErrorHandler, createApiRouter } from './http/api.js';
import { createWsHandlers } from './http/ws.js';
import { apiNotFound } from './http/errors.js';

export interface RunningServer {
  server: Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

export interface CreateServerOptions {
  /** Directory holding the built web panel (apps/web/dist). */
  webDistDir?: string;
  port?: number;
  host?: string;
}

/**
 * Hono + @hono/node-server + @hono/node-ws: REST + WS on the same port.
 * Static hosting of the built web panel with SPA fallback (no Nginx).
 */
export function createServer(context: AppContext, options: CreateServerOptions = {}): {
  app: Hono;
  injectWebSocket: (server: Server) => void;
  handlers: ReturnType<typeof createWsHandlers>;
} {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  const handlers = createWsHandlers(context);

  // ---------------- WebSocket routes (must be registered before static fallback) ----------------

  app.get('/ws/logs', upgradeWebSocket(() => handlers.logs));
  app.get('/ws/metrics', upgradeWebSocket(() => handlers.metrics));
  app.get('/ws/events', upgradeWebSocket(() => handlers.events));
  app.get('/ws/exec', upgradeWebSocket(() => handlers.exec));
  app.get('/ws/deploy/:id', upgradeWebSocket(() => handlers.deploy));

  // ---------------- REST API ----------------

  app.route('/api/v1', createApiRouter(context));

  // ---------------- static web panel + SPA fallback ----------------

  const webDist = options.webDistDir ?? findWebDist();
  if (webDist) {
    context.logger.info({ webDist }, 'serving web panel');
    app.use(
      '/assets/*',
      serveStatic({
        root: webDist,
        rewriteRequestPath: (requestPath) => requestPath.replace(/^\/assets/, '/assets'),
      }),
    );
    app.use('*', async (c, next) => {
      if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/ws/')) {
        await next();
        return;
      }
      if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
        await next();
        return;
      }
      const filePath = path.join(webDist, c.req.path === '/' ? 'index.html' : c.req.path);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        return serveStatic({ root: webDist })(c, next);
      }
      // SPA fallback: unknown paths return index.html so client-side routing works.
      const index = fs.readFileSync(path.join(webDist, 'index.html'), 'utf8');
      return c.html(index);
    });
  } else {
    app.get('/', (c) =>
      c.html(
        '<!doctype html><meta charset="utf-8"><title>PullDeck</title><body style="font-family:system-ui;padding:2rem">' +
          '<h1>PullDeck daemon</h1><p>Web panel is not built yet. Run <code>pnpm --filter @pulldeck/web build</code> ' +
          'and restart, or use the API at <code>/api/v1/health</code>.</p></body>',
      ),
    );
  }

  // Unknown API routes return the unified `{ error, code }` envelope (not index.html).
  app.all('/api/*', (c) => apiNotFound(c));

  attachErrorHandler(app, context);
  return { app, injectWebSocket, handlers };
}

/** Locate apps/web/dist relative to this package (works in dev and in the packaged layout). */
export function findWebDist(): string | undefined {
  const candidates = [
    process.env.PULLDECK_WEB_DIST,
    path.resolve(process.cwd(), 'apps/web/dist'),
    path.resolve(process.cwd(), '../web/dist'),
    path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../../web/dist'),
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'index.html'))) return candidate;
  }
  return undefined;
}

/** Start listening (used by index.ts and integration tests). */
export function startServer(context: AppContext, options: CreateServerOptions = {}): Promise<RunningServer> {
  return new Promise((resolve, reject) => {
    const { app, injectWebSocket } = createServer(context, options);
    const port = options.port ?? context.env.port;
    const host = options.host ?? context.env.host;
    const server = serve({ fetch: app.fetch, port, hostname: host }, (info) => {
      injectWebSocket(server as unknown as Server);
      const shownHost = host === '0.0.0.0' ? '127.0.0.1' : host;
      const url = `http://${shownHost}:${info.port}`;
      context.logger.info({ url, host, port: info.port }, 'daemon listening');
      resolve({
        server: server as unknown as Server,
        port: info.port,
        url,
        close: () =>
          new Promise<void>((done) => {
            (server as unknown as Server).close(() => done());
          }),
      });
    });
    server.on?.('error', reject);
  });
}
