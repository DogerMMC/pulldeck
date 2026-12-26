import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import {
  AlertRuleInput,
  BackupPolicyInput,
  BackupRunInput,
  BackupRestoreInput,
  DaemonSettingsUpdate,
  DiskCleanupTaskInput,
  NotificationChannelInput,
  ScheduledJobInput,
} from '@pulldeck/shared';
import type { AppContext } from '../../context.js';
import { getPrincipal } from '../auth-middleware.js';
import { conflict, notFound } from '../../lib/errors.js';

export function registerOpsRoutes(app: Hono, context: AppContext): void {
  // ---------------- metrics ----------------

  app.get('/metrics/latest', (c) => {
    return c.json(context.metrics.latest());
  });

  app.get('/metrics/series', (c) => {
    const range = (c.req.query('range') ?? '1h') as never;
    const containerId = c.req.query('containerId');
    if (containerId) return c.json({ series: context.metrics.containerSeries(containerId, range) });
    return c.json({ series: context.metrics.series(range) });
  });

  // ---------------- alerts ----------------

  app.get('/alerts/rules', (c) => {
    return c.json({ items: context.alerts.listRules() });
  });

  app.post('/alerts/rules', zValidator('json', AlertRuleInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.alerts.createRule(c.req.valid('json'), principal.actor), 201);
  });

  app.put('/alerts/rules/:id', zValidator('json', AlertRuleInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.alerts.updateRule(c.req.param('id'), c.req.valid('json'), principal.actor));
  });

  app.delete('/alerts/rules/:id', (c) => {
    const principal = getPrincipal(c);
    context.alerts.deleteRule(c.req.param('id'), principal.actor);
    return c.json({ ok: true, id: c.req.param('id') });
  });

  app.post('/alerts/rules/:id/test', zValidator('json', z.object({ value: z.number() })), (c) => {
    const rule = context.repos.alerts.findRule(c.req.param('id'));
    if (!rule) throw notFound('alert rule', c.req.param('id'));
    return c.json(context.alerts.testRule(rule, c.req.valid('json').value));
  });

  app.get('/alerts/events', (c) => {
    return c.json({
      items: context.alerts.listEvents({
        ...(c.req.query('status') ? { status: c.req.query('status')! } : {}),
        ...(c.req.query('ruleId') ? { ruleId: c.req.query('ruleId')! } : {}),
        ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) } : {}),
      }),
    });
  });

  // ---------------- notification channels ----------------

  app.get('/alerts/channels', (c) => {
    return c.json({ items: context.alerts.listChannels() });
  });

  app.post('/alerts/channels', zValidator('json', NotificationChannelInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.alerts.createChannel(c.req.valid('json'), principal.actor), 201);
  });

  app.put('/alerts/channels/:id', zValidator('json', NotificationChannelInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.alerts.updateChannel(c.req.param('id'), c.req.valid('json'), principal.actor));
  });

  app.delete('/alerts/channels/:id', (c) => {
    const principal = getPrincipal(c);
    context.alerts.deleteChannel(c.req.param('id'), principal.actor);
    return c.json({ ok: true, id: c.req.param('id') });
  });

  app.post('/alerts/channels/:id/test', async (c) => {
    return c.json(await context.alerts.testChannel(c.req.param('id')));
  });

  // ---------------- timeline / audit ----------------

  app.get('/events/timeline', (c) => {
    const kinds = c.req.query('kinds')?.split(',').filter(Boolean) as never;
    return c.json({
      items: context.timeline.list({
        ...(kinds ? { kinds } : {}),
        ...(c.req.query('appId') ? { appId: c.req.query('appId')! } : {}),
        ...(c.req.query('from') ? { from: c.req.query('from')! } : {}),
        ...(c.req.query('to') ? { to: c.req.query('to')! } : {}),
        ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) } : {}),
      }),
    });
  });

  app.get('/audit', (c) => {
    return c.json({
      items: context.audit.query({
        ...(c.req.query('actor') ? { actor: c.req.query('actor')! } : {}),
        ...(c.req.query('action') ? { action: c.req.query('action')! } : {}),
        ...(c.req.query('from') ? { from: c.req.query('from')! } : {}),
        ...(c.req.query('to') ? { to: c.req.query('to')! } : {}),
        ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) } : {}),
      }),
    });
  });

  // ---------------- disk governance ----------------

  app.get('/disk/status', (c) => {
    return c.json(context.disk.status());
  });

  app.get('/disk/tasks', (c) => {
    return c.json({ items: context.disk.listTasks() });
  });

  app.post('/disk/tasks', zValidator('json', DiskCleanupTaskInput), (c) => {
    return c.json(context.disk.createTask(c.req.valid('json')), 201);
  });

  app.put('/disk/tasks/:id', zValidator('json', DiskCleanupTaskInput), (c) => {
    return c.json(context.disk.updateTask(c.req.param('id'), c.req.valid('json')));
  });

  app.delete('/disk/tasks/:id', (c) => {
    context.disk.deleteTask(c.req.param('id'));
    return c.json({ ok: true, id: c.req.param('id') });
  });

  app.get('/disk/runs', (c) => {
    return c.json({ items: context.disk.listRuns(Number(c.req.query('limit') ?? 50)) });
  });

  app.post('/disk/run', zValidator('json', z.object({
    kinds: z.array(z.enum(['app_images', 'dangling_images', 'build_cache', 'container_logs', 'backups', 'vacuum', 'all'])).min(1),
    keepVersions: z.number().int().min(1).max(50).optional(),
  })), async (c) => {
    const input = c.req.valid('json');
    return c.json(await context.disk.runNow(input.kinds, input.keepVersions));
  });

  // ---------------- backups ----------------

  app.get('/backups', (c) => {
    return c.json({ items: context.backups.list(c.req.query('volume')) });
  });

  app.post('/backups', zValidator('json', BackupRunInput), async (c) => {
    const input = c.req.valid('json');
    return c.json(await context.backups.backupVolume(input), 201);
  });

  app.post('/backups/restore', zValidator('json', BackupRestoreInput), async (c) => {
    const input = c.req.valid('json');
    return c.json(await context.backups.restore(input));
  });

  app.delete('/backups/:id', (c) => {
    context.backups.deleteBackup(c.req.param('id'));
    return c.json({ ok: true, id: c.req.param('id') });
  });

  app.get('/backup-policies', (c) => {
    return c.json({ items: context.backups.listPolicies() });
  });

  app.post('/backup-policies', zValidator('json', BackupPolicyInput), (c) => {
    return c.json(context.backups.createPolicy(c.req.valid('json')), 201);
  });

  app.put('/backup-policies/:id', zValidator('json', BackupPolicyInput), (c) => {
    return c.json(context.backups.updatePolicy(c.req.param('id'), c.req.valid('json')));
  });

  app.delete('/backup-policies/:id', (c) => {
    context.backups.deletePolicy(c.req.param('id'));
    return c.json({ ok: true, id: c.req.param('id') });
  });

  // ---------------- scheduled jobs ----------------

  app.get('/jobs', (c) => {
    return c.json({ items: context.backups.listJobs() });
  });

  app.post('/jobs', zValidator('json', ScheduledJobInput), (c) => {
    return c.json(context.backups.createJob(c.req.valid('json')), 201);
  });

  app.put('/jobs/:id', zValidator('json', ScheduledJobInput), (c) => {
    return c.json(context.backups.updateJob(c.req.param('id'), c.req.valid('json')));
  });

  app.delete('/jobs/:id', (c) => {
    context.backups.deleteJob(c.req.param('id'));
    return c.json({ ok: true, id: c.req.param('id') });
  });

  app.get('/jobs/runs', (c) => {
    return c.json({ items: context.backups.listJobRuns(c.req.query('jobId')) });
  });

  app.post('/jobs/:id/run', async (c) => {
    return c.json(await context.backups.runJob(c.req.param('id'), 'manual'));
  });

  // ---------------- routes / caddy ----------------

  app.get('/routes', async (c) => {
    return c.json({ items: await context.proxy.listRoutes() });
  });

  app.get('/caddy/status', async (c) => {
    return c.json(await context.proxy.status());
  });

  app.post('/caddy/sync', async (c) => {
    await context.proxy.syncAll();
    return c.json({ ok: true });
  });

  // ---------------- settings ----------------

  app.get('/settings', (c) => {
    return c.json(context.settings.get());
  });

  app.put('/settings', zValidator('json', DaemonSettingsUpdate), (c) => {
    return c.json(context.settings.update(c.req.valid('json')));
  });

  app.post('/settings/reload', (c) => {
    return c.json(context.settings.reload());
  });

  // ---------------- self update ----------------

  app.get('/self-update', (c) => {
    return c.json(context.selfUpdate.status());
  });

  app.post('/self-update/check', async (c) => {
    return c.json(await context.selfUpdate.check());
  });

  app.post('/self-update/apply', async (c) => {
    return c.json(await context.selfUpdate.apply());
  });

  // ---------------- deploy engine diagnostics ----------------

  app.get('/system/info', (c) => {
    const settings = context.settings.get();
    return c.json({
      version: context.env.version,
      dockerMode: context.docker.mode,
      caddyMode: context.proxy.isManaged() ? 'managed' : 'dry-run',
      settings,
      uptimeSeconds: Math.round((Date.now() - context.startedAt) / 1000),
    });
  });

  app.get('/system/autopull', (c) => {
    return c.json({
      items: context.repos.apps
        .list()
        .filter((app) => app.autoPull.enabled)
        .map((app) => ({ appId: app.id, appName: app.name, ...context.autoPull.status(app.id) })),
    });
  });

  app.post('/system/autopull/poll', async (c) => {
    return c.json(await context.autoPull.poll());
  });

  app.post('/system/watchdog/run', async (c) => {
    return c.json(await context.watchdog.tick());
  });

  app.post('/system/alerts/evaluate', async (c) => {
    return c.json(await context.alerts.evaluate());
  });

  app.post('/system/metrics/rollup', (c) => {
    return c.json(context.metrics.rollup());
  });

  void conflict;
}
