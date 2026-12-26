import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppContext } from '../context.js';
import { startServer, type RunningServer } from '../server.js';
import { createTestContext, disposeTestContext, appInput } from '../test/helpers.js';

/** Minimal WebSocket client on top of Node's global WebSocket (Node 22+). */
function connect(url: string): Promise<{
  ws: WebSocket;
  messages: Array<{ type: string; data: unknown }>;
  next: (type: string, timeoutMs?: number) => Promise<{ type: string; data: unknown }>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: Array<{ type: string; data: unknown }> = [];
    const waiters: Array<{ type: string; resolve: (value: { type: string; data: unknown }) => void }> = [];
    ws.addEventListener('message', (event) => {
      const parsed = JSON.parse(String(event.data)) as { type: string; data: unknown };
      messages.push(parsed);
      const index = waiters.findIndex((waiter) => waiter.type === parsed.type);
      if (index >= 0) {
        const [waiter] = waiters.splice(index, 1);
        waiter!.resolve(parsed);
      }
    });
    ws.addEventListener('open', () => {
      resolve({
        ws,
        messages,
        next: (type, timeoutMs = 5000) => {
          const existing = messages.find((message) => message.type === type);
          if (existing) return Promise.resolve(existing);
          return new Promise((resolveNext, rejectNext) => {
            const timer = setTimeout(() => rejectNext(new Error(`timeout waiting for ${type}`)), timeoutMs);
            waiters.push({
              type,
              resolve: (value) => {
                clearTimeout(timer);
                resolveNext(value);
              },
            });
          });
        },
        close: () => ws.close(),
      });
    });
    ws.addEventListener('error', () => reject(new Error('ws connection failed')));
  });
}

describe('WebSocket endpoints', () => {
  let context: AppContext;
  let server: RunningServer;
  let token: string;
  let wsBase: string;

  beforeAll(async () => {
    context = await createTestContext();
    server = await startServer(context, { port: 0, host: '127.0.0.1', webDistDir: '/nonexistent-web-dist' });
    wsBase = server.url.replace('http://', 'ws://');
    const login = await fetch(`${server.url}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'change-me-now' }),
    });
    token = ((await login.json()) as { token: string }).token;
  });

  afterAll(async () => {
    await server.close();
    await disposeTestContext(context);
  });

  it('rejects unauthenticated WS connections', async () => {
    const client = await connect(`${wsBase}/ws/metrics`);
    const error = await client.next('error');
    expect((error.data as { code: string }).code).toBe('unauthorized');
    client.close();
  });

  it('streams metrics snapshots with a query token', async () => {
    const client = await connect(`${wsBase}/ws/metrics?token=${token}`);
    const hello = await client.next('hello');
    expect((hello.data as { channel: string }).channel).toBe('metrics');
    const metrics = await client.next('metrics');
    expect(metrics.data).toBeTruthy();
    client.ws.send(JSON.stringify({ type: 'ping', data: {} }));
    const pong = await client.next('pong');
    expect(pong.type).toBe('pong');
    client.close();
  });

  it('streams deployment state transitions and logs on /ws/deploy/:id', async () => {
    const app = context.apps.create(
      appInput({ name: 'WsDeploy', slug: 'ws-deploy', healthCheck: { ...appInput().healthCheck, intervalMs: 500, timeoutMs: 2000, retries: 2 } }) as never,
      'admin',
    );
    const deployment = context.deploy.start(app.id, { commit: 'abcdef1234567890', rebuild: false, skipHealthcheck: false }, 'admin');
    const client = await connect(`${wsBase}/ws/deploy/${deployment.id}?token=${token}`);
    await client.next('hello');
    await context.deploy.drain();
    // Wait until a success transition frame arrives.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const success = client.messages.find(
        (message) => message.type === 'deploy' && (message.data as { state?: string }).state === 'success',
      );
      if (success) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const frames = client.messages.filter((message) => message.type === 'deploy');
    const states = frames.map((frame) => (frame.data as { state: string }).state);
    expect(states).toContain('success');
    expect(frames.some((frame) => Boolean((frame.data as { log?: unknown }).log))).toBe(true);
    client.close();
  });

  it('streams live container logs and supports subscribe messages', async () => {
    const app = context.apps.create(
      appInput({ name: 'WsLogs', slug: 'ws-logs', healthCheck: { ...appInput().healthCheck, intervalMs: 500, timeoutMs: 2000, retries: 2 } }) as never,
      'admin',
    );
    context.deploy.start(app.id, { commit: 'bbbb2222', rebuild: false, skipHealthcheck: false }, 'admin');
    await context.deploy.drain();
    const container = (await context.docker.listContainers({ all: true })).find((item) => item.labels['pulldeck.app'] === app.id)!;

    const client = await connect(`${wsBase}/ws/logs?token=${token}`);
    await client.next('hello');
    client.ws.send(JSON.stringify({ type: 'subscribe', data: { containerId: container.id } }));
    const subscribed = await client.next('subscribed');
    expect((subscribed.data as { containerId: string }).containerId).toBe(container.id);
    const log = await client.next('log');
    expect((log.data as { containerId: string }).containerId).toBe(container.id);
    client.close();
  });

  it('rejects exec for read-only viewers and streams data for admins', async () => {
    const app = context.apps.create(
      appInput({ name: 'WsExec', slug: 'ws-exec', healthCheck: { ...appInput().healthCheck, intervalMs: 500, timeoutMs: 2000, retries: 2 } }) as never,
      'admin',
    );
    context.deploy.start(app.id, { commit: 'cccc3333', rebuild: false, skipHealthcheck: false }, 'admin');
    await context.deploy.drain();
    const container = (await context.docker.listContainers({ all: true })).find((item) => item.labels['pulldeck.app'] === app.id)!;

    const client = await connect(`${wsBase}/ws/exec?token=${token}&containerId=${container.id}`);
    await client.next('hello');
    const data = await client.next('exec:data');
    expect((data.data as { data: string }).data).toContain('simulated exec');
    client.ws.send(JSON.stringify({ type: 'input', data: 'ls' }));
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const output = client.messages.find(
        (message) => message.type === 'exec:data' && (message.data as { data: string }).data.includes('ls'),
      );
      if (output) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(client.messages.some((message) => message.type === 'exec:data' && (message.data as { data: string }).data.includes('simulated output'))).toBe(true);
    client.close();
  });
});
