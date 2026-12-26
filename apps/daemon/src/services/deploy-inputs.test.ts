import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppContext } from '../context.js';
import { createTestContext, disposeTestContext, appInput } from '../test/helpers.js';

/**
 * Covers the "real business app" deployment scenario:
 *   - .env file on the server (base env, overridden by config center / app env)
 *   - existing TLS certificate files on the server (custom cert, ACME skipped)
 *   - private registry credentials (encrypted at rest, write-only)
 *   - shared docker network (app reaches its database container by alias)
 */
describe('deployment inputs: envFile / custom cert / registry / network', () => {
  let context: AppContext;

  beforeAll(async () => {
    context = await createTestContext();
  });

  afterAll(async () => {
    await disposeTestContext(context);
  });

  // ---------------- envFile ----------------

  it('parses a .env file (quotes, export, comments, inline comments)', () => {
    const file = path.join(context.env.dataDir, 'app.env');
    fs.writeFileSync(
      file,
      [
        '# database',
        'DATABASE_URL=postgres://user:pass@db:5432/app',
        'export APP_KEY="secret value with spaces"',
        "SINGLE='single quoted'",
        'PLAIN=hello # trailing comment',
        'EMPTY=',
        '',
        'NOT_A_PAIR',
      ].join('\n'),
    );
    const parsed = context.apps.readEnvFile(file);
    expect(parsed.DATABASE_URL).toBe('postgres://user:pass@db:5432/app');
    expect(parsed.APP_KEY).toBe('secret value with spaces');
    expect(parsed.SINGLE).toBe('single quoted');
    expect(parsed.PLAIN).toBe('hello');
    expect(parsed.EMPTY).toBe('');
    expect(parsed.NOT_A_PAIR).toBeUndefined();
  });

  it('injects envFile vars and lets app env override them', async () => {
    const file = path.join(context.env.dataDir, 'orders.env');
    fs.writeFileSync(file, 'DB_URL=from-file\nCACHE_URL=from-file\nONLY_FILE=1\n');
    const app = context.apps.create(
      appInput({
        name: 'Orders',
        slug: 'orders',
        envFile: file,
        env: { DB_URL: 'from-app' },
        healthCheck: { ...appInput().healthCheck, intervalMs: 500, timeoutMs: 2000, retries: 2 },
      }) as never,
      'admin',
    );
    context.deploy.start(app.id, { commit: 'abcdef1234567890', rebuild: false, skipHealthcheck: false }, 'admin');
    await context.deploy.drain();

    const deployment = context.repos.deployments.latestForApp(app.id)!;
    expect(deployment.state).toBe('success');
    const container = (await context.docker.listContainers({ all: true })).find((item) => item.labels['pulldeck.app'] === app.id)!;
    const detail = await context.docker.getContainer(container.id);
    expect(detail?.env).toContain('DB_URL=from-app'); // app env wins
    expect(detail?.env).toContain('CACHE_URL=from-file');
    expect(detail?.env).toContain('ONLY_FILE=1');
    expect(context.repos.deployments.logs(deployment.id).some((entry) => entry.message.includes('loaded 3 env vars'))).toBe(true);
  });

  it('rejects a missing envFile at create time', () => {
    expect(() =>
      context.apps.create(appInput({ name: 'Bad', slug: 'bad-env', envFile: '/definitely/missing.env' }) as never, 'admin'),
    ).toThrow(/envFile not found/);
  });

  // ---------------- custom certificates ----------------

  it('accepts existing certificate files and feeds them to the Caddy config', async () => {
    const certDir = path.join(context.env.dataDir, 'certs');
    fs.mkdirSync(certDir, { recursive: true });
    const certFile = path.join(certDir, 'app.crt');
    const keyFile = path.join(certDir, 'app.key');
    fs.writeFileSync(certFile, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
    fs.writeFileSync(keyFile, '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n');

    const app = context.apps.create(
      appInput({
        name: 'Https App',
        slug: 'https-app',
        domains: [{ host: 'app.example.com', path: '/', tls: true, certFile, keyFile }],
        healthCheck: { ...appInput().healthCheck, intervalMs: 500, timeoutMs: 2000, retries: 2 },
      }) as never,
      'admin',
    );
    // Caddy is in dry-run in tests: the generated config must reference the cert files.
    const routes = (context.proxy as unknown as { desiredRoutes(): Array<Record<string, unknown>> }).desiredRoutes();
    const route = routes.find((item) => item.host === 'app.example.com')!;
    expect(route.certFile).toBe(certFile);
    expect(route.keyFile).toBe(keyFile);

    const caddyConfig = (context.proxy as unknown as {
      buildCaddyConfig(routes: unknown[]): { apps: { tls?: { certificates?: { load_files: Array<{ certificate: string; key: string }> }; automation?: { policies: Array<Record<string, unknown>> } } } };
    }).buildCaddyConfig(routes);
    expect(caddyConfig.apps.tls?.certificates?.load_files[0]).toMatchObject({ certificate: certFile, key: keyFile });
    const policies = caddyConfig.apps.tls?.automation?.policies ?? [];
    expect(policies.some((policy) => policy.disable === true)).toBe(true);
    void app;
  });

  it('requires cert and key together and checks the files exist', () => {
    expect(() =>
      context.apps.create(
        appInput({ name: 'Half', slug: 'half-cert', domains: [{ host: 'half.example.com', path: '/', tls: true, certFile: '/tmp/x.crt' }] }) as never,
        'admin',
      ),
    ).toThrow(/certFile and keyFile must be provided together/);
    expect(() =>
      context.apps.create(
        appInput({
          name: 'Missing',
          slug: 'missing-cert',
          domains: [{ host: 'missing.example.com', path: '/', tls: true, certFile: '/tmp/nope.crt', keyFile: '/tmp/nope.key' }],
        }) as never,
        'admin',
      ),
    ).toThrow(/certificate file not found/);
  });

  // ---------------- registry credentials ----------------

  it('stores registry credentials encrypted and never returns the password', () => {
    const created = context.apps.create(
      appInput({
        name: 'Private Image',
        slug: 'private-image',
        registry: { server: 'ghcr.io', username: 'DogerMMC', password: 'ghp_supersecrettoken' },
      }) as never,
      'admin',
    );
    expect(created.registry?.username).toBe('DogerMMC');
    expect(created.registry?.hasPassword).toBe(true);
    expect(JSON.stringify(created)).not.toContain('ghp_supersecrettoken');
    expect(JSON.stringify(context.apps.list())).not.toContain('ghp_supersecrettoken');

    // Stored ciphertext, decryptable only via the service helper.
    const raw = context.repos.apps.getRawRegistry(created.id)!;
    expect(raw).toContain('passwordCipher');
    expect(raw).not.toContain('ghp_supersecrettoken');
    expect(context.apps.registryAuth(created.id)).toMatchObject({
      username: 'DogerMMC',
      password: 'ghp_supersecrettoken',
      serveraddress: 'ghcr.io',
    });

    // Updating without a password keeps the stored one.
    const updated = context.apps.update(created.id, { registry: { server: 'ghcr.io', username: 'DogerMMC' } }, 'admin');
    expect(updated.registry?.hasPassword).toBe(true);
    expect(context.apps.registryAuth(created.id)?.password).toBe('ghp_supersecrettoken');

    // Explicitly clearing the registry removes it.
    const cleared = context.apps.update(created.id, { clearRegistry: true }, 'admin');
    expect(cleared.registry).toBeUndefined();
    expect(context.apps.registryAuth(created.id)).toBeUndefined();
  });

  // ---------------- shared network ----------------

  it('attaches the app container to a user-defined network with the slug as alias', async () => {
    const app = context.apps.create(
      appInput({
        name: 'Api',
        slug: 'api',
        network: 'pulldeck-net',
        healthCheck: { ...appInput().healthCheck, intervalMs: 500, timeoutMs: 2000, retries: 2 },
      }) as never,
      'admin',
    );
    context.deploy.start(app.id, { commit: '1234abcd', rebuild: false, skipHealthcheck: false }, 'admin');
    await context.deploy.drain();
    const container = (await context.docker.listContainers({ all: true })).find((item) => item.labels['pulldeck.app'] === app.id)!;
    const detail = await context.docker.getContainer(container.id);
    expect(detail?.network).toBe('pulldeck-net');
    expect(detail?.networkAliases).toContain('api');
    expect(detail?.networkAliases).toContain(container.name);
  });

  it('rejects an invalid network name', () => {
    expect(() => context.apps.create(appInput({ name: 'BadNet', slug: 'bad-net', network: 'bad network!' }) as never, 'admin')).toThrow(/invalid docker network/);
  });
});
