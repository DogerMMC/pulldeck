import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { ImagePullInput, LogSearchQuery } from '@pulldeck/shared';
import type { AppContext } from '../../context.js';
import { getPrincipal } from '../auth-middleware.js';

export function registerContainerRoutes(app: Hono, context: AppContext): void {
  // ---------------- containers ----------------

  app.get('/containers', async (c) => {
    const items = await context.containers.list({
      all: c.req.query('all') === 'true',
      ...(c.req.query('search') ? { search: c.req.query('search')! } : {}),
      ...(c.req.query('appId') ? { appId: c.req.query('appId')! } : {}),
    });
    return c.json({ items });
  });

  app.get('/containers/:id', async (c) => {
    return c.json(await context.containers.get(c.req.param('id')));
  });

  app.post('/containers/:id/start', async (c) => {
    await context.containers.start(c.req.param('id'), getPrincipal(c).actor);
    return c.json({ ok: true });
  });

  app.post('/containers/:id/stop', async (c) => {
    await context.containers.stop(c.req.param('id'), getPrincipal(c).actor);
    return c.json({ ok: true });
  });

  app.post('/containers/:id/restart', async (c) => {
    await context.containers.restart(c.req.param('id'), getPrincipal(c).actor);
    return c.json({ ok: true });
  });

  app.delete('/containers/:id', async (c) => {
    await context.containers.remove(c.req.param('id'), c.req.query('force') === 'true', getPrincipal(c).actor);
    return c.json({ ok: true, id: c.req.param('id') });
  });

  app.get('/containers/:id/logs', async (c) => {
    const tail = Number(c.req.query('tail') ?? 200);
    const entries = await context.containers.logs(c.req.param('id'), {
      tail: Number.isFinite(tail) ? Math.min(Math.max(1, tail), 5000) : 200,
      ...(c.req.query('since') ? { since: c.req.query('since')! } : {}),
    });
    context.containers.persistLogs(c.req.param('id'), entries);
    return c.json({ items: entries });
  });

  app.get('/containers/:id/stats', async (c) => {
    return c.json(await context.containers.stats(c.req.param('id')));
  });

  // ---------------- images ----------------

  app.get('/images', async (c) => {
    return c.json({ items: await context.containers.listImages() });
  });

  app.post('/images/pull', zValidator('json', ImagePullInput), async (c) => {
    const input = c.req.valid('json');
    const result = await context.containers.pullImage(input.reference, getPrincipal(c).actor);
    return c.json(result);
  });

  app.delete('/images/:id', async (c) => {
    await context.containers.removeImage(decodeURIComponent(c.req.param('id')), getPrincipal(c).actor);
    return c.json({ ok: true, id: c.req.param('id') });
  });

  // ---------------- log history search ----------------

  app.get('/logs/search', (c) => {
    const parsed = LogSearchQuery.safeParse({
      q: c.req.query('q') ?? '',
      ...(c.req.query('containerId') ? { containerId: c.req.query('containerId') } : {}),
      ...(c.req.query('appId') ? { appId: c.req.query('appId') } : {}),
      ...(c.req.query('from') ? { from: c.req.query('from') } : {}),
      ...(c.req.query('to') ? { to: c.req.query('to') } : {}),
      ...(c.req.query('limit') ? { limit: c.req.query('limit') } : {}),
    });
    if (!parsed.success) {
      return c.json({ error: 'invalid search query', code: 'validation_failed', details: parsed.error.issues }, 422);
    }
    return c.json({ items: context.containers.searchLogs(parsed.data) });
  });

  // ---------------- misc: data dir volumes ----------------

  app.get('/system/disk', (c) => {
    return c.json(context.disk.status());
  });

  app.post('/system/disk/cleanup', zValidator('json', z.object({
    kinds: z.array(z.enum(['app_images', 'dangling_images', 'build_cache', 'container_logs', 'backups', 'vacuum', 'all'])).min(1),
    keepVersions: z.number().int().min(1).max(50).optional(),
  })), async (c) => {
    const input = c.req.valid('json');
    return c.json(await context.disk.runNow(input.kinds, input.keepVersions));
  });
}
