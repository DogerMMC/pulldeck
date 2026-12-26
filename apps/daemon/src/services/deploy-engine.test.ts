import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { simpleGit } from 'simple-git';
import type { AppContext } from '../context.js';
import { createTestContext, disposeTestContext, appInput } from '../test/helpers.js';

describe('deploy engine', () => {
  let context: AppContext;

  beforeAll(async () => {
    context = await createTestContext();
    context.config.upsertVariable({ key: 'LOG_LEVEL', value: 'info', scope: { level: 'global' } }, 'admin');
    context.config.setSecret({ key: 'API_TOKEN', value: 'tok-123', scope: { level: 'global' } }, 'admin');
  });

  afterAll(async () => {
    await disposeTestContext(context);
  });

  const createApp = (overrides: Record<string, unknown> = {}) =>
    context.apps.create(
      appInput({
        name: 'Deploy Test',
        slug: 'deploy-test',
        env: { LOG_LEVEL: '${var:LOG_LEVEL}', API_TOKEN: '${secret:API_TOKEN}' },
        healthCheck: {
          type: 'http',
          path: '/health',
          expectStatusMin: 200,
          expectStatusMax: 399,
          intervalMs: 500,
          timeoutMs: 2000,
          retries: 2,
          startPeriodMs: 0,
        },
        ...overrides,
      }) as never,
      'admin',
    );

  it('runs the full state machine to success and records digest + commit', async () => {
    const app = createApp();
    const deployment = context.deploy.start(app.id, { commit: 'abcdef1234567890', rebuild: false, skipHealthcheck: false }, 'admin');
    expect(deployment.state).toBe('pending');
    await context.deploy.drain();

    const finished = context.repos.deployments.findById(deployment.id)!;
    expect(finished.state).toBe('success');
    expect(finished.commit).toBe('abcdef1234567890');
    expect(finished.digest).toMatch(/^sha256:/);
    expect(finished.imageRef).toMatch(/^ghcr\.io\/acme\/demo:[0-9a-f]{8}$/);
    expect(finished.hostPort).toBeGreaterThanOrEqual(20_000);
    expect(finished.configVersion).toMatch(/^[0-9a-f]{16}$/);
    expect(finished.finishedAt).toBeDefined();

    const logs = context.repos.deployments.logs(deployment.id);
    expect(logs.some((entry) => entry.message.includes('healthcheck passed'))).toBe(true);

    const containers = await context.docker.listContainers({ all: true });
    const appContainers = containers.filter((container) => container.labels['pulldeck.app'] === app.id);
    expect(appContainers).toHaveLength(1);
    expect(appContainers[0]?.state).toBe('running');
    expect(appContainers[0]?.labels['pulldeck.deployment']).toBe(deployment.id);
    expect(appContainers[0]?.ports[0]?.publicPort).toBe(finished.hostPort);

    const detail = await context.docker.getContainer(appContainers[0]!.id);
    expect(detail?.env).toContain('LOG_LEVEL=info');
    expect(detail?.env).toContain('API_TOKEN=tok-123');
  });

  it('enforces container log quota on every created container', async () => {
    const app = createApp({ slug: 'log-quota', name: 'Log Quota' });
    context.deploy.start(app.id, { commit: 'cccc3333', rebuild: false, skipHealthcheck: false }, 'admin');
    await context.deploy.drain();
    const containers = await context.docker.listContainers({ all: true });
    const container = containers.find((item) => item.labels['pulldeck.app'] === app.id);
    const detail = await context.docker.getContainer(container!.id);
    expect(detail?.logConfig?.maxSize).toBe('10m');
    expect(detail?.logConfig?.maxFiles).toBe(3);
  });

  it('fails closed when a config reference is missing and records the failure', async () => {
    const app = createApp({ slug: 'missing-ref', name: 'Missing Ref', env: { BROKEN: '${var:NOPE}' } });
    const deployment = context.deploy.start(app.id, { rebuild: false, skipHealthcheck: false }, 'admin');
    await context.deploy.drain();
    const finished = context.repos.deployments.findById(deployment.id)!;
    expect(finished.state).toBe('failed');
    expect(finished.message).toContain('NOPE');
    const containers = await context.docker.listContainers({ all: true });
    expect(containers.filter((item) => item.labels['pulldeck.app'] === app.id)).toHaveLength(0);
  });

  it('rejects concurrent deployments for the same app', async () => {
    const app = createApp({ slug: 'busy', name: 'Busy' });
    const first = context.deploy.start(app.id, { commit: 'dddd4444', rebuild: false, skipHealthcheck: false }, 'admin');
    expect(() => context.deploy.start(app.id, { commit: 'dddd4444', rebuild: false, skipHealthcheck: false }, 'admin')).toThrow(/already in progress/);
    await context.deploy.drain();
    expect(context.repos.deployments.findById(first.id)?.state).toBe('success');
  });

  it('rolls back to the previous successful deployment', async () => {
    const app = createApp({ slug: 'rollback', name: 'Rollback' });
    context.deploy.start(app.id, { commit: '1111111111111111', rebuild: false, skipHealthcheck: false }, 'admin');
    await context.deploy.drain();
    context.deploy.start(app.id, { commit: '2222222222222222', rebuild: false, skipHealthcheck: false }, 'admin');
    await context.deploy.drain();
    const second = context.repos.deployments.latestForApp(app.id)!;
    expect(second.state).toBe('success');

    const rollback = context.deploy.rollback(app.id, undefined, 'admin');
    await context.deploy.drain();
    const finished = context.repos.deployments.findById(rollback.id)!;
    expect(finished.state).toBe('success');
    expect(finished.trigger).toBe('rollback');
    expect(finished.imageRef).toContain('11111111');
    expect(finished.digest).toBeDefined();
  });

  it('recovers interrupted deployments on restart by restoring the last good container', async () => {
    const app = createApp({ slug: 'recover', name: 'Recover' });
    context.deploy.start(app.id, { commit: 'aaaa1111', rebuild: false, skipHealthcheck: false }, 'admin');
    await context.deploy.drain();
    const good = context.repos.deployments.latestForApp(app.id)!;

    // Simulate a deployment that was in flight when the daemon died.
    const interrupted = context.repos.deployments.create({
      id: 'dep_interrupted01',
      appId: app.id,
      appName: app.name,
      environment: app.environment,
      state: 'starting',
      trigger: 'manual',
      triggeredBy: 'admin',
      startedAt: new Date().toISOString(),
      previousDeploymentId: good.id,
    });
    // The previous container is gone (crash) → recovery must bring it back.
    const containers = await context.docker.listContainers({ all: true });
    for (const container of containers.filter((item) => item.labels['pulldeck.app'] === app.id)) {
      await context.docker.removeContainer(container.id, { force: true });
    }
    const result = await context.deploy.recover();
    expect(result.recovered).toBe(1);
    expect(context.repos.deployments.findById(interrupted.id)?.state).toBe('rolled_back');
    const restored = (await context.docker.listContainers({ all: true })).filter((item) => item.labels['pulldeck.app'] === app.id);
    expect(restored).toHaveLength(1);
    expect(restored[0]?.state).toBe('running');
  });

  it('runs a build-mode deploy through the simulated builder', async () => {
    // Local git repo as build source (no network needed).
    const repoDir = path.join(context.env.dataDir, 'git-fixtures', 'built-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const git = simpleGit(repoDir);
    await git.init();
    await git.addConfig('user.email', 'test@pulldeck.local');
    await git.addConfig('user.name', 'PullDeck Test');
    fs.writeFileSync(path.join(repoDir, 'Dockerfile'), 'FROM node:20-alpine\nCMD ["node", "-e", "setInterval(()=>{},1000)"]\n');
    await git.add('.');
    await git.commit('initial commit');
    const branch = (await git.branch()).current;

    const app = createApp({
      slug: 'built',
      name: 'Built',
      repoUrl: repoDir,
      branch,
      build: { mode: 'build', dockerfile: 'Dockerfile', context: '.', args: {}, target: undefined, pushTo: undefined },
    });
    const deployment = context.deploy.start(app.id, { rebuild: false, skipHealthcheck: false }, 'admin');
    await context.deploy.drain();
    const finished = context.repos.deployments.findById(deployment.id)!;
    expect(finished.state).toBe('success');
    expect(finished.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(finished.imageRef).toBe(`ghcr.io/acme/demo:${finished.commit!.slice(0, 8)}`);
    const logs = context.repos.deployments.logs(deployment.id).map((entry) => entry.message);
    expect(logs.some((message) => message.includes('simulated build'))).toBe(true);
  });
});
