import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { createContext, type AppContext, type CreateContextOptions } from '../context.js';
import { SimulatedDockerRuntime } from '../docker/simulated.js';

/**
 * Test harness: in-memory SQLite, silent logger, simulated docker runtime.
 * Each call gets an isolated temp data dir so filesystem side effects don't leak.
 */
export async function createTestContext(overrides: CreateContextOptions = {}): Promise<AppContext> {
  const dataDir = overrides.env?.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pulldeck-test-'));
  const logger = overrides.logger ?? pino({ level: 'silent' });
  const docker =
    overrides.docker ??
    new SimulatedDockerRuntime(path.join(dataDir, 'simulated-docker.json'), logger);
  const context = await createContext({
    ...overrides,
    test: true,
    logger,
    docker,
    env: { ...overrides.env, dataDir },
  });
  context.auth.bootstrap();
  return context;
}

export async function disposeTestContext(context: AppContext): Promise<void> {
  await context.shutdown({ silent: true });
  try {
    if (context.env.dataDir && context.env.dataDir.startsWith(os.tmpdir())) {
      fs.rmSync(context.env.dataDir, { recursive: true, force: true });
    }
  } catch {
    // best effort cleanup
  }
}

/** Build a minimal valid AppInput for tests. */
export function appInput(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Demo API',
    slug: 'demo-api',
    environment: 'prod',
    repoUrl: 'https://github.com/acme/demo.git',
    branch: 'main',
    imageRepo: 'ghcr.io/acme/demo',
    imageTagTemplate: '{sha8}',
    containerPort: 3000,
    portMode: 'auto',
    env: {},
    volumes: [],
    build: { mode: 'pull', dockerfile: 'Dockerfile', context: '.', args: {} },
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
    domains: [],
    restartPolicy: 'unless-stopped',
    keepImageVersions: 3,
    autoPull: { enabled: false, intervalSeconds: 120, webhook: { enabled: false } },
    enabled: true,
    ...overrides,
  };
}
