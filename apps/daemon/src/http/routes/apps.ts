import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import {
  AppInput,
  AppUpdateInput,
  DeployInput,
  RollbackInput,
  WebhookDeployInput,
} from '@pulldeck/shared';
import type { AppContext } from '../../context.js';
import { getPrincipal } from '../auth-middleware.js';
import { verifyHmacSignature } from '../../security/crypto.js';
import { conflict, notFound, validationFailed } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { ConfigResolutionError } from '../../services/config-center.js';

export function registerAppRoutes(app: Hono, context: AppContext): void {
  // ---------------- apps CRUD ----------------

  app.get('/apps', (c) => {
    return c.json({ items: context.apps.list() });
  });

  app.get('/apps/:id', (c) => {
    return c.json(context.apps.get(c.req.param('id')));
  });

  app.post('/apps', zValidator('json', AppInput), (c) => {
    const principal = getPrincipal(c);
    const created = context.apps.create(c.req.valid('json'), principal.actor);
    return c.json(created, 201);
  });

  app.put('/apps/:id', zValidator('json', AppUpdateInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.apps.update(c.req.param('id'), c.req.valid('json'), principal.actor));
  });

  app.delete('/apps/:id', (c) => {
    const principal = getPrincipal(c);
    const id = c.req.param('id');
    context.apps.delete(id, principal.actor);
    void context.proxy.removeApp(id);
    return c.json({ ok: true, id });
  });

  // ---------------- config reference preflight ----------------

  app.get('/apps/:id/config-check', (c) => {
    const app = context.apps.findRaw(c.req.param('id'));
    return c.json(context.apps.validateConfigRefs(app));
  });

  // ---------------- deploy / rollback ----------------

  app.post('/apps/:id/deploy', zValidator('json', DeployInput), (c) => {
    const principal = getPrincipal(c);
    const id = c.req.param('id');
    const deployment = context.deploy.start(id, c.req.valid('json'), principal.actor, 'manual');
    return c.json({ deploymentId: deployment.id, state: deployment.state, appId: deployment.appId }, 202);
  });

  app.post('/apps/:id/rollback', zValidator('json', RollbackInput), (c) => {
    const principal = getPrincipal(c);
    const deployment = context.deploy.rollback(c.req.param('id'), c.req.valid('json').deploymentId, principal.actor);
    return c.json({ deploymentId: deployment.id, state: deployment.state, appId: deployment.appId }, 202);
  });

  // ---------------- webhook (HMAC verified) ----------------

  app.post('/webhooks/github/:appId', async (c) => {
    const appId = c.req.param('appId');
    const app = context.repos.apps.findById(appId);
    if (!app) throw notFound('app', appId);
    if (!app.autoPull.webhook.enabled) throw conflict('webhook is not enabled for this app');
    const secret = context.apps.webhookSecret(appId);
    if (!secret) throw validationFailed('webhook secret is not configured');
    const rawBody = await c.req.text();
    const signature = c.req.header('x-hub-signature-256') ?? c.req.header('x-hub-signature');
    if (!verifyHmacSignature(rawBody, signature, secret)) {
      context.audit.record({
        actor: 'webhook:github',
        actorType: 'system',
        action: 'webhook.rejected',
        target: `app:${appId}`,
        method: 'POST',
        path: c.req.path,
        statusCode: 401,
      });
      return c.json({ error: 'invalid signature', code: 'unauthorized' }, 401);
    }
    let payload: z.infer<typeof WebhookDeployInput> = {};
    try {
      payload = WebhookDeployInput.parse(JSON.parse(rawBody));
    } catch {
      throw validationFailed('invalid webhook payload');
    }
    const event = c.req.header('x-github-event');
    if (event && event !== 'push') return c.json({ ok: true, ignored: `event ${event}` });
    const ref = payload.ref ?? '';
    const branch = ref.replace(/^refs\/heads\//, '');
    if (branch && branch !== app.branch) return c.json({ ok: true, ignored: `branch ${branch}` });
    if (app.autoPull.webhook.branchFilter && branch !== app.autoPull.webhook.branchFilter) {
      return c.json({ ok: true, ignored: `branch filter ${app.autoPull.webhook.branchFilter}` });
    }
    if (context.deploy.isAppBusy(appId)) return c.json({ ok: true, ignored: 'deployment in progress' });
    const deployment = context.deploy.start(
      appId,
      { ...(payload.after ? { commit: payload.after } : {}), rebuild: false, skipHealthcheck: false },
      'webhook:github',
      'webhook',
    );
    return c.json({ ok: true, deploymentId: deployment.id, state: deployment.state }, 202);
  });

  // ---------------- deployments ----------------

  app.get('/deployments', (c) => {
    const appId = c.req.query('appId');
    const state = c.req.query('state') as never;
    const limit = Number(c.req.query('limit') ?? 50);
    return c.json({
      items: context.repos.deployments.list({
        ...(appId ? { appId } : {}),
        ...(state ? { state } : {}),
        limit: Number.isFinite(limit) ? Math.min(Math.max(1, limit), 200) : 50,
      }),
    });
  });

  app.get('/deployments/:id', (c) => {
    const deployment = context.repos.deployments.findById(c.req.param('id'));
    if (!deployment) throw notFound('deployment', c.req.param('id'));
    return c.json({ ...deployment, logs: context.repos.deployments.logs(deployment.id) });
  });

  app.post('/deployments/:id/cancel', (c) => {
    // Cancel is best-effort: only queued (pending) deployments can be cancelled safely.
    const deployment = context.repos.deployments.findById(c.req.param('id'));
    if (!deployment) throw notFound('deployment', c.req.param('id'));
    if (deployment.state !== 'pending') throw conflict(`cannot cancel a deployment in state ${deployment.state}`);
    return c.json(context.repos.deployments.transition(deployment.id, 'cancelled', 'cancelled by user'));
  });

  // ---------------- app config tokens (runtime pull) ----------------

  app.get('/apps/:id/config-tokens', (c) => {
    return c.json({ items: context.config.listConfigTokens(c.req.param('id')) });
  });

  app.post('/apps/:id/config-tokens', zValidator('json', z.object({ name: z.string().min(1).max(120).default('runtime') })), (c) => {
    const principal = getPrincipal(c);
    const created = context.config.createConfigToken(c.req.param('id'), c.req.valid('json').name, principal.actor);
    return c.json(created, 201);
  });

  app.post('/config-tokens/:id/revoke', (c) => {
    const principal = getPrincipal(c);
    context.config.revokeConfigToken(c.req.param('id'), principal.actor);
    return c.json({ ok: true, id: c.req.param('id') });
  });

  // ---------------- runtime resolve (app token auth) ----------------

  app.post('/config/resolve', async (c) => {
    const rawToken = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
    if (!rawToken) return c.json({ error: 'app token required', code: 'unauthorized' }, 401);
    let identity: { appId: string; tokenId: string };
    try {
      identity = context.config.authenticateConfigToken(rawToken);
    } catch {
      return c.json({ error: 'invalid app token', code: 'unauthorized' }, 401);
    }
    const body = await c.req.json().catch(() => ({}));
    const keys = Array.isArray(body?.keys) ? (body.keys as string[]).filter((key) => typeof key === 'string') : undefined;
    // The app token only ever resolves its own scope; body.appId is ignored.
    const resolved = context.config.resolveForRuntime(identity.appId, keys, `app-token:${identity.tokenId}`);
    return c.json(resolved);
  });

  void newId;
  void ConfigResolutionError;
}
