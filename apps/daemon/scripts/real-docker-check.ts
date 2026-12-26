import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { DockerodeRuntime } from '../src/docker/real.js';
import { createContext } from '../src/context.js';

/**
 * Real-Docker smoke test (run inside WSL where /var/run/docker.sock is available).
 * Uses the project's own fixture app (`fixtures/demo-app`, node:20-alpine) in build
 * mode — no third-party application images — and exercises the real Dockerode driver,
 * the deploy state machine, health gate, log quota, rollback and container removal.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureSource = path.resolve(here, '../../../fixtures/demo-app');
if (!fs.existsSync(path.join(fixtureSource, 'Dockerfile'))) {
  console.error(`fixture not found: ${fixtureSource}`);
  process.exit(2);
}

// Build mode clones the branch from a git repository. In a fresh clone of this monorepo
// the fixture is just a directory inside the parent repo, so copy it to a temp dir and
// initialise a standalone repository (works in CI and on dev machines alike).
const { simpleGit } = await import('simple-git');
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulldeck-fixture-'));
for (const file of fs.readdirSync(fixtureSource)) {
  fs.copyFileSync(path.join(fixtureSource, file), path.join(fixtureDir, file));
}
const fixtureGit = simpleGit(fixtureDir);
await fixtureGit.init();
await fixtureGit.addConfig('user.email', 'ci@pulldeck.local');
await fixtureGit.addConfig('user.name', 'PullDeck CI');
await fixtureGit.add('.');
await fixtureGit.commit('chore(fixtures): demo app');
const fixtureBranch = (await fixtureGit.branch()).current;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulldeck-real-'));
const logger = pino({ level: 'warn' });
const docker = new DockerodeRuntime({ socketPath: '/var/run/docker.sock' }, logger);
if (!(await docker.ping())) {
  console.error('docker not reachable');
  process.exit(2);
}
const context = await createContext({
  env: { dataDir, dockerMode: 'docker', logLevel: 'warn' },
  logger,
  docker,
});
context.auth.bootstrap();
await context.proxy.init();

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
const check = (name: string, ok: boolean, detail: string) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
};

// 1. app configured in build mode against the project fixture repository
const app = context.apps.create(
  {
    name: 'PullDeck Demo',
    slug: 'pulldeck-demo',
    environment: 'dev',
    repoUrl: fixtureDir,
    branch: fixtureBranch,
    imageRepo: 'pulldeck/demo-app',
    imageTagTemplate: '{sha8}',
    containerPort: 8080,
    portMode: 'auto',
    env: { APP_ENV: '${var:APP_ENV}', DEMO_SECRET: '${secret:DEMO_SECRET}' },
    volumes: [],
    build: { mode: 'build', dockerfile: 'Dockerfile', context: '.', args: {} },
    healthCheck: {
      type: 'http',
      path: '/health',
      expectStatusMin: 200,
      expectStatusMax: 399,
      intervalMs: 500,
      timeoutMs: 3000,
      retries: 20,
      startPeriodMs: 0,
    },
    domains: [],
    restartPolicy: 'unless-stopped',
    keepImageVersions: 3,
    autoPull: { enabled: false, intervalSeconds: 120, webhook: { enabled: false } },
    enabled: true,
  } as never,
  'admin',
);
context.config.upsertVariable({ key: 'APP_ENV', value: 'wsl-real-docker', scope: { level: 'global' } }, 'admin');
context.config.setSecret({ key: 'DEMO_SECRET', value: 'demo-secret-value', scope: { level: 'global' } }, 'admin');

const deployment = context.deploy.start(app.id, { rebuild: false, skipHealthcheck: false }, 'admin');
await context.deploy.drain();
const finished = context.repos.deployments.findById(deployment.id)!;
for (const log of context.repos.deployments.logs(deployment.id)) {
  if (log.level !== 'debug') console.log(`  [${log.level}] ${log.message}`);
}
check('deploy reaches success', finished.state === 'success', `state=${finished.state} message=${finished.message ?? ''}`);
check('commit + digest recorded', Boolean(finished.commit) && Boolean(finished.digest), `commit=${finished.commit?.slice(0, 8)} digest=${finished.digest}`);
check('host port allocated', typeof finished.hostPort === 'number' && finished.hostPort >= 20000, `port=${finished.hostPort}`);

// 2. real container state, env injection, log quota, restart policy
const containers = await docker.listContainers({ all: true });
const mine = containers.find((container) => container.labels['pulldeck.app'] === app.id);
check('real container running', mine?.state === 'running', `container=${mine?.name} state=${mine?.state}`);
const detail = mine ? await docker.getContainer(mine.id) : undefined;
check('env injected', Boolean(detail?.env.includes('APP_ENV=wsl-real-docker') && detail?.env.includes('DEMO_SECRET=demo-secret-value')), `env=${detail?.env.join(',')}`);
check('log quota enforced', detail?.logConfig?.maxSize === '10m' && detail?.logConfig?.maxFiles === 3, `logConfig=${JSON.stringify(detail?.logConfig)}`);
check('restart policy applied', detail?.restartPolicy === 'unless-stopped', `restartPolicy=${detail?.restartPolicy}`);

// 3. health endpoint really answers through the published port
if (finished.hostPort) {
  const response = await fetch(`http://127.0.0.1:${finished.hostPort}/health`).catch(() => undefined);
  check('published port serves traffic', response?.ok === true, `status=${response?.status}`);
}

// 4. real container logs (dockerode demux) + stats + image listing
if (mine) {
  const realLogs = await docker.logs(mine.id, { tail: 20 });
  check('container logs readable', realLogs.length > 0, `lines=${realLogs.length}`);
  const stats = await docker.stats(mine.id);
  check('container stats readable', stats.memLimitBytes > 0, `cpu=${stats.cpuPercent}% mem=${stats.memPercent}%`);
  const images = await docker.listImages();
  check('built image listed', images.some((image) => image.repoTags.some((tag) => tag.startsWith('pulldeck/demo-app:'))), `count=${images.length}`);
}

// 5. redeploy replaces the container
const second = context.deploy.start(app.id, { rebuild: false, skipHealthcheck: false }, 'admin');
await context.deploy.drain();
const finishedSecond = context.repos.deployments.findById(second.id)!;
check('redeploy succeeds', finishedSecond.state === 'success', `state=${finishedSecond.state} message=${finishedSecond.message ?? ''}`);
const afterSecond = (await docker.listContainers({ all: true })).filter((container) => container.labels['pulldeck.app'] === app.id);
check('old container removed, one remains', afterSecond.length === 1 && afterSecond[0]?.state === 'running', `count=${afterSecond.length}`);

// 6. rollback to the first successful deployment
const rollback = context.deploy.rollback(app.id, finished.id, 'admin');
await context.deploy.drain();
const finishedRollback = context.repos.deployments.findById(rollback.id)!;
check('rollback succeeds', finishedRollback.state === 'success', `state=${finishedRollback.state} message=${finishedRollback.message ?? ''}`);

// 7. cleanup: remove test containers + built image + temp data dir
for (const container of (await docker.listContainers({ all: true })).filter((item) => item.labels['pulldeck.app'] === app.id)) {
  await docker.removeContainer(container.id, { force: true }).catch(() => undefined);
}
for (const image of await docker.listImages()) {
  if (image.repoTags.some((tag) => tag.startsWith('pulldeck/demo-app:'))) {
    await docker.removeImage(image.id).catch(() => undefined);
  }
}
await context.shutdown({ silent: true });
fs.rmSync(dataDir, { recursive: true, force: true });
fs.rmSync(fixtureDir, { recursive: true, force: true });

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} real-docker checks passed`);
process.exit(failed.length > 0 ? 1 : 0);
