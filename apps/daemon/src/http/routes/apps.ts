import { Hono } from 'hono';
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
import { validate } from '../validate.js';
import { verifyHmacSignature } from '../../security/crypto.js';
import { conflict, notFound, validationFailed } from '../../lib/errors.js';

/** Secured app CRUD, deploy, rollback and app config tokens. */
export function registerAppRoutes(app: Hono, context: AppContext): void {
  app.get('/apps', (c) => c.json({ items: context.apps.list() }));

  app.get('/apps/:id', (c) => c.json(context.apps.get(c.req.param('id'))));

  app.post('/apps', validate('json', AppInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.apps.create(c.req.valid('json'), principal.actor), 201);
  });

  app.put('/apps/:id', validate('json', AppUpdateInput), (c) => {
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

  app.get('/apps/:id/config-check', (c) => {
    const app = context.apps.findRaw(c.req.param('id'));
    return c.json(context.apps.validateConfigRefs(app));
  });

  app.post('/apps/:id/deploy', validate('json', DeployInput), (c) => {
    const principal = getPrincipal(c);
    const deployment = context.deploy.start(c.req.param('id'), c.req.valid('json'), principal.actor, 'manual');
    return c.json({ deploymentId: deployment.id, state: deployment.state, appId: deployment.appId }, 202);
  });

  app.post('/apps/:id/rollback', validate('json', RollbackInput), (c) => {
    const principal = getPrincipal(c);
    const deployment = context.deploy.rollback(c.req.param('id'), c.req.valid('json').deploymentId, principal.actor);
    return c.json({ deploymentId: deployment.id, state: deployment.state, appId: deployment.appId }, 202);
  });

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
    const deployment = context.repos.deployments.findById(c.req.param('id'));
    if (!deployment) throw notFound('deployment', c.req.param('id'));
    if (deployment.state !== 'pending') throw conflict(`cannot cancel a deployment in state ${deployment.state}`);
    return c.json(context.repos.deployments.transition(deployment.id, 'cancelled', 'cancelled by user'));
  });

  app.get('/apps/:id/config-tokens', (c) => c.json({ items: context.config.listConfigTokens(c.req.param('id')) }));

  app.post(
    '/apps/:id/config-tokens',
    validate('json', z.object({ name: z.string().min(1).max(120).default('runtime') })),
    (c) => {
      const principal = getPrincipal(c);
      return c.json(context.config.createConfigToken(c.req.param('id'), c.req.valid('json').name, principal.actor), 201);
    },
  );

  app.post('/config-tokens/:id/revoke', (c) => {
    const principal = getPrincipal(c);
    context.config.revokeConfigToken(c.req.param('id'), principal.actor);
    return c.json({ ok: true, id: c.req.param('id') });
  });
}

/**
 * Public webhook endpoint (no bearer auth — verified by GitHub HMAC instead).
 * Mounted outside the secured router.
 */
export function registerWebhookRoutes(app: Hono, context: AppContext): void {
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
    let payload: { ref?: string; after?: string } = {};
    try {
      payload = WebhookDeployInput.parse(JSON.parse(rawBody));
    } catch {
      throw validationFailed('invalid webhook payload');
    }
    const event = c.req.header('x-github-event');
    if (event && event !== 'push') return c.json({ ok: true, ignored: `event ${event}` });
    const branch = (payload.ref ?? '').replace(/^refs\/heads\//, '');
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
}

/**
 * Runtime config pull (no session auth — authenticated by an app-scoped token).
 * Only ever resolves the calling app's own scope; any appId in the body is ignored.
 */
export function registerRuntimeConfigRoutes(app: Hono, context: AppContext): void {
  app.post('/config/resolve', async (c) => {
    const rawToken = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
    if (!rawToken) return c.json({ error: 'app token required', code: 'unauthorized' }, 401);
    let identity: { appId: string; tokenId: string };
    try {
      identity = context.config.authenticateConfigToken(rawToken);
    } catch {
      return c.json({ error: 'invalid app token', code: 'unauthorized' }, 401);
    }
    const body = (await c.req.json().catch(() => ({}))) as { keys?: unknown };
    const keys = Array.isArray(body.keys) ? body.keys.filter((key): key is string => typeof key === 'string') : undefined;
    const resolved = context.config.resolveForRuntime(identity.appId, keys, `app-token:${identity.tokenId}`);
    return c.json(resolved);
  });
}
