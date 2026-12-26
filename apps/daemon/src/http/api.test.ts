import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppContext } from '../context.js';
import { startServer, type RunningServer } from '../server.js';
import { createTestContext, disposeTestContext, appInput } from '../test/helpers.js';

describe('HTTP API', () => {
  let context: AppContext;
  let server: RunningServer;
  let token: string;

  beforeAll(async () => {
    context = await createTestContext();
    server = await startServer(context, { port: 0, host: '127.0.0.1', webDistDir: '/nonexistent-web-dist' });
    const login = await fetch(`${server.url}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'change-me-now' }),
    });
    expect(login.status).toBe(200);
    const body = (await login.json()) as { token: string };
    token = body.token;
  });

  afterAll(async () => {
    await server.close();
    await disposeTestContext(context);
  });

  const api = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (token) headers.set('authorization', `Bearer ${token}`);
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    return fetch(`${server.url}${path}`, { ...init, headers });
  };

  it('serves /api/v1/health publicly', async () => {
    const response = await fetch(`${server.url}/api/v1/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; version: string; docker: { mode: string } };
    expect(body.status).toBe('ok');
    expect(body.docker.mode).toBe('simulated');
    expect(response.headers.get('x-request-id')).toBeTruthy();
  });

  it('rejects unauthenticated access with the unified error envelope', async () => {
    const response = await fetch(`${server.url}/api/v1/apps`);
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: string; code: string; requestId: string };
    expect(body.code).toBe('unauthorized');
    expect(body.requestId).toBeTruthy();
  });

  it('returns 404 with the unified envelope for unknown API routes', async () => {
    const response = await api('/api/v1/does-not-exist');
    expect(response.status).toBe(404);
    const body = (await response.json()) as { code: string };
    expect(body.code).toBe('not_found');
  });

  it('validates input with zod and returns validation_failed', async () => {
    const response = await api('/api/v1/apps', { method: 'POST', body: JSON.stringify({ name: 'x' }) });
    expect(response.status).toBe(422);
    const body = (await response.json()) as { code: string; details: unknown[] };
    expect(body.code).toBe('validation_failed');
    expect(Array.isArray(body.details)).toBe(true);
  });

  it('creates, lists, updates and deletes an app', async () => {
    const create = await api('/api/v1/apps', { method: 'POST', body: JSON.stringify(appInput({ name: 'API', slug: 'api' })) });
    expect(create.status).toBe(201);
    const app = (await create.json()) as { id: string; slug: string; runtime: { port: number } };
    expect(app.slug).toBe('api');
    expect(app.runtime.port).toBeGreaterThanOrEqual(20_000);

    const list = await api('/api/v1/apps');
    expect(((await list.json()) as { items: unknown[] }).items).toHaveLength(1);

    const update = await api(`/api/v1/apps/${app.id}`, { method: 'PUT', body: JSON.stringify({ containerPort: 8080 }) });
    expect(update.status).toBe(200);
    expect(((await update.json()) as { containerPort: number }).containerPort).toBe(8080);

    const del = await api(`/api/v1/apps/${app.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect((await api('/api/v1/apps')).status === 200).toBe(true);
  });

  it('deploys an app and exposes deployment logs + rollback', async () => {
    const create = await api('/api/v1/apps', {
      method: 'POST',
      body: JSON.stringify(appInput({ name: 'Deploy', slug: 'deploy', healthCheck: { ...appInput().healthCheck, intervalMs: 500, timeoutMs: 2000, retries: 3 } })),
    });
    const app = (await create.json()) as { id: string };

    const deploy = await api(`/api/v1/apps/${app.id}/deploy`, {
      method: 'POST',
      body: JSON.stringify({ commit: 'abcdef1234567890', rebuild: false, skipHealthcheck: false }),
    });
    expect(deploy.status).toBe(202);
    const accepted = (await deploy.json()) as { deploymentId: string; state: string };
    expect(accepted.state).toBe('pending');

    await context.deploy.drain();
    const detail = await api(`/api/v1/deployments/${accepted.deploymentId}`);
    const body = (await detail.json()) as { state: string; logs: Array<{ message: string }>; digest: string };
    expect(body.state).toBe('success');
    expect(body.digest).toMatch(/^sha256:/);
    expect(body.logs.length).toBeGreaterThan(3);

    // Second deploy creates a rollback target distinct from the latest one.
    const second = await api(`/api/v1/apps/${app.id}/deploy`, {
      method: 'POST',
      body: JSON.stringify({ commit: 'fedcba0987654321', rebuild: false, skipHealthcheck: false }),
    });
    expect(second.status).toBe(202);
    await context.deploy.drain();

    const rollback = await api(`/api/v1/apps/${app.id}/rollback`, { method: 'POST', body: JSON.stringify({}) });
    expect(rollback.status).toBe(202);
    await context.deploy.drain();
    const deployments = await api(`/api/v1/deployments?appId=${app.id}`);
    const items = ((await deployments.json()) as { items: Array<{ trigger: string; state: string; imageRef?: string }> }).items;
    const rolledBack = items.find((item) => item.trigger === 'rollback');
    expect(rolledBack?.state).toBe('success');
    expect(rolledBack?.imageRef).toContain('abcdef12');
  });

  it('manages machines with write-only tokens and health probes', async () => {
    const create = await api('/api/v1/machines', {
      method: 'POST',
      body: JSON.stringify({ name: 'node-1', address: server.url, environment: 'prod', tags: ['edge'], token: 'pdk_supersecrettoken' }),
    });
    expect(create.status).toBe(201);
    const machine = (await create.json()) as { id: string; hasToken: boolean; tokenHint: string };
    expect(machine.hasToken).toBe(true);
    expect(JSON.stringify(machine)).not.toContain('supersecrettoken');
    expect(machine.tokenHint).toContain('pdk_');

    const health = await api(`/api/v1/machines/${machine.id}/health`);
    const healthBody = (await health.json()) as { status: string; httpStatus: number; latencyMs: number };
    expect(healthBody.status).toBe('ok');
    expect(healthBody.httpStatus).toBe(200);
    expect(healthBody.latencyMs).toBeGreaterThanOrEqual(0);

    const updated = await api(`/api/v1/machines/${machine.id}`, { method: 'PUT', body: JSON.stringify({ tags: ['edge', 'prod'] }) });
    expect(((await updated.json()) as { tags: string[] }).tags).toEqual(['edge', 'prod']);
  });

  it('stores config variables, masks secrets and reports references', async () => {
    const variable = await api('/api/v1/config/variables', {
      method: 'PUT',
      body: JSON.stringify({ key: 'REGION', value: 'eu-west-1', scope: { level: 'global' } }),
    });
    expect(variable.status).toBe(200);
    const secret = await api('/api/v1/config/secrets', {
      method: 'PUT',
      body: JSON.stringify({ key: 'SMTP_PASSWORD', value: 'hunter2-hunter2', scope: { level: 'global' } }),
    });
    expect(secret.status).toBe(200);
    const secretBody = (await secret.json()) as { maskedValue: string };
    expect(secretBody.maskedValue).toBe('hu********');

    const list = await api('/api/v1/config/secrets');
    expect(JSON.stringify(await list.json())).not.toContain('hunter2');

    const refs = await api('/api/v1/config/references?key=REGION');
    expect(refs.status).toBe(200);
  });

  it('rejects viewers from write operations', async () => {
    await api('/api/v1/users', {
      method: 'POST',
      body: JSON.stringify({ username: 'viewer', password: 'password123', role: 'viewer' }),
    });
    const login = await fetch(`${server.url}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'viewer', password: 'password123' }),
    });
    const viewerToken = ((await login.json()) as { token: string }).token;
    const response = await fetch(`${server.url}/api/v1/apps`, {
      method: 'POST',
      headers: { authorization: `Bearer ${viewerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(appInput({ name: 'Nope', slug: 'nope' })),
    });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { code: string }).code).toBe('forbidden');
    const read = await fetch(`${server.url}/api/v1/apps`, { headers: { authorization: `Bearer ${viewerToken}` } });
    expect(read.status).toBe(200);
  });

  it('verifies GitHub webhook HMAC signatures and triggers a deploy', async () => {
    const { createHmac } = await import('node:crypto');
    const create = await api('/api/v1/apps', {
      method: 'POST',
      body: JSON.stringify(
        appInput({
          name: 'Hooked',
          slug: 'hooked',
          autoPull: { enabled: false, intervalSeconds: 120, webhook: { enabled: true, secret: 'whsec_test_123' } },
        }),
      ),
    });
    const app = (await create.json()) as { id: string; autoPull: { webhook: { hasSecret: boolean; secret?: string } } };
    expect(app.autoPull.webhook.hasSecret).toBe(true);
    expect(JSON.stringify(app)).not.toContain('whsec_test_123');

    const body = JSON.stringify({ ref: 'refs/heads/main', after: 'abcdef1234567890abcdef1234567890abcdef12' });
    const bad = await fetch(`${server.url}/api/v1/webhooks/github/${app.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef', 'x-github-event': 'push' },
      body,
    });
    expect(bad.status).toBe(401);

    const signature = `sha256=${createHmac('sha256', 'whsec_test_123').update(body).digest('hex')}`;
    const good = await fetch(`${server.url}/api/v1/webhooks/github/${app.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature, 'x-github-event': 'push' },
      body,
    });
    expect(good.status).toBe(202);
    const accepted = (await good.json()) as { deploymentId: string };
    expect(accepted.deploymentId).toBeTruthy();
    await context.deploy.drain();
    const detail = await api(`/api/v1/deployments/${accepted.deploymentId}`);
    expect(((await detail.json()) as { state: string; trigger: string }).trigger).toBe('webhook');
  });

  it('resolves runtime config with an app token scoped to that app', async () => {
    const create = await api('/api/v1/apps', {
      method: 'POST',
      body: JSON.stringify(appInput({ name: 'Runtime', slug: 'runtime', env: { REGION: '${var:REGION}', SECRET_X: '${secret:SMTP_PASSWORD}' } })),
    });
    const app = (await create.json()) as { id: string };
    const tokenResponse = await api(`/api/v1/apps/${app.id}/config-tokens`, { method: 'POST', body: JSON.stringify({ name: 'runtime' }) });
    const created = (await tokenResponse.json()) as { token: string };
    expect(created.token.startsWith('pdc_')).toBe(true);

    const resolved = await fetch(`${server.url}/api/v1/config/resolve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${created.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ appId: 'some-other-app' }),
    });
    expect(resolved.status).toBe(200);
    const body = (await resolved.json()) as { values: Record<string, string>; appId: string };
    expect(body.appId).toBe(app.id);
    expect(body.values.REGION).toBe('eu-west-1');
    expect(body.values.SECRET_X).toBe('hunter2-hunter2');
  });

  it('records audit entries for mutations and supports filtering', async () => {
    const response = await api('/api/v1/audit?limit=100');
    const body = (await response.json()) as { items: Array<{ action: string; actor: string }> };
    expect(body.items.length).toBeGreaterThan(3);
    expect(body.items.some((item) => item.action.startsWith('app.create'))).toBe(true);
    expect(body.items.every((item) => item.actor.length > 0)).toBe(true);
  });

  it('updates settings and exposes system info', async () => {
    const update = await api('/api/v1/settings', { method: 'PUT', body: JSON.stringify({ deploy: { keepImageVersions: 5 } }) });
    expect(update.status).toBe(200);
    expect(((await update.json()) as { deploy: { keepImageVersions: number } }).deploy.keepImageVersions).toBe(5);
    const info = await api('/api/v1/system/info');
    const infoBody = (await info.json()) as { version: string; dockerMode: string };
    expect(infoBody.version).toBe('0.1.0');
    expect(infoBody.dockerMode).toBe('simulated');
  });
});
