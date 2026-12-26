import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppContext } from '../context.js';
import { createTestContext, disposeTestContext, appInput } from '../test/helpers.js';

describe('config center', () => {
  let context: AppContext;
  let appId: string;

  beforeAll(async () => {
    context = await createTestContext();
    const app = context.apps.create(
      appInput({
        name: 'Web',
        slug: 'web',
        env: {
          DATABASE_URL: '${group:postgres}',
          STRIPE_KEY: '${secret:STRIPE_KEY}',
          LOG_LEVEL: '${var:LOG_LEVEL}',
          STATIC: 'literal',
          COMPOSITE: 'https://${var:API_HOST}:${var:API_PORT}',
        },
      }) as never,
      'admin',
    );
    appId = app.id;

    // globals
    context.config.upsertVariable({ key: 'LOG_LEVEL', value: 'info', scope: { level: 'global' } }, 'admin');
    context.config.upsertVariable({ key: 'API_HOST', value: 'api.example.com', scope: { level: 'global' } }, 'admin');
    context.config.upsertVariable({ key: 'API_PORT', value: '8443', scope: { level: 'global' } }, 'admin');
    // environment scope overrides global
    context.config.upsertVariable({ key: 'LOG_LEVEL', value: 'debug', scope: { level: 'environment', environment: 'prod' } }, 'admin');
    // secrets + group
    context.config.setSecret({ key: 'STRIPE_KEY', value: 'sk_live_supersecret123', scope: { level: 'global' } }, 'admin');
    context.config.createGroup(
      {
        name: 'postgres',
        scope: { level: 'global' },
        variables: { DB_HOST: 'db.internal', DB_PORT: '5432', DB_USER: 'app' },
        secrets: { DB_PASSWORD: 'pg-secret' },
      },
      'admin',
    );
  });

  afterAll(async () => {
    await disposeTestContext(context);
  });

  it('creates variables with scope precedence global < environment < app', () => {
    let resolved = context.config.resolveForApp(context.apps.findRaw(appId));
    expect(resolved.values.LOG_LEVEL).toBe('debug');
    expect(resolved.values.STATIC).toBe('literal');

    context.config.upsertVariable({ key: 'LOG_LEVEL', value: 'warn', scope: { level: 'app', appId } }, 'admin');
    resolved = context.config.resolveForApp(context.apps.findRaw(appId));
    expect(resolved.values.LOG_LEVEL).toBe('warn');
  });

  it('encrypts secrets at rest and masks them in API responses', () => {
    const secret = context.config.listSecrets().find((item) => item.key === 'STRIPE_KEY')!;
    expect(secret.maskedValue).toBe('sk********');
    expect(JSON.stringify(context.config.listSecrets())).not.toContain('sk_live_supersecret123');
    const row = context.repos.config.findSecretRow('STRIPE_KEY', { level: 'global' });
    expect(row?.cipher.startsWith('v1:')).toBe(true);
    expect(row?.cipher).not.toContain('supersecret');

    const resolved = context.config.resolveForApp(context.apps.findRaw(appId));
    expect(resolved.values.STRIPE_KEY).toBe('sk_live_supersecret123');
  });

  it('versions secrets and rolls back to an older value', () => {
    const row = context.repos.config.findSecretRow('STRIPE_KEY', { level: 'global' })!;
    context.config.setSecret({ key: 'STRIPE_KEY', value: 'sk_live_newvalue999', scope: { level: 'global' } }, 'admin');
    expect(context.config.resolveForApp(context.apps.findRaw(appId)).values.STRIPE_KEY).toBe('sk_live_newvalue999');
    const versions = context.config.listSecretVersions(row.id);
    expect(versions.map((item) => item.version)).toEqual([2, 1]);
    expect(JSON.stringify(versions)).not.toContain('sk_live');
    context.config.rollbackSecret(row.id, 1, 'admin');
    expect(context.config.resolveForApp(context.apps.findRaw(appId)).values.STRIPE_KEY).toBe('sk_live_supersecret123');
    expect(context.config.listSecretVersions(row.id).map((item) => item.version)).toEqual([3, 2, 1]);
  });

  it('expands groups (vars + encrypted secrets) into env vars', () => {
    const resolved = context.config.resolveForApp(context.apps.findRaw(appId));
    expect(resolved.values.DB_HOST).toBe('db.internal');
    expect(resolved.values.DB_PORT).toBe('5432');
    expect(resolved.values.DB_PASSWORD).toBe('pg-secret');
    expect(resolved.sources.DATABASE_URL).toBe('group:postgres');
    // group secrets are encrypted at rest
    const group = context.config.listGroups().find((item) => item.name === 'postgres')!;
    expect(JSON.stringify(group)).not.toContain('pg-secret');
    expect(group.entries.secrets.DB_PASSWORD?.maskedValue).toBe('pg****');
  });

  it('resolves composite templates and fails closed on missing refs', () => {
    const resolved = context.config.resolveForApp(context.apps.findRaw(appId));
    expect(resolved.values.COMPOSITE).toBe('https://api.example.com:8443');
    expect(resolved.version).toMatch(/^[0-9a-f]{16}$/);

    // Add an app that references a missing var → strict resolution must throw.
    const broken = context.apps.create(
      appInput({ name: 'Broken', slug: 'broken', env: { BROKEN: '${var:DOES_NOT_EXIST}' } }) as never,
      'admin',
    );
    expect(() => context.config.resolveForApp(context.apps.findRaw(broken.id))).toThrow(/unresolved config references: var:DOES_NOT_EXIST/);
    const validation = context.config.validateApp(context.apps.findRaw(broken.id));
    expect(validation.ok).toBe(false);
    expect(validation.missing).toContain('var:DOES_NOT_EXIST');
    const relaxed = context.config.resolveForApp(context.apps.findRaw(broken.id), { strict: false });
    expect(relaxed.warnings.some((warning) => warning.includes('DOES_NOT_EXIST'))).toBe(true);
    context.apps.delete(broken.id, 'admin');
  });

  it('reports reference impact for vars/secrets/groups', () => {
    const result = context.config.references({ key: 'LOG_LEVEL' });
    expect(result.usages.length).toBeGreaterThanOrEqual(1);
    expect(result.usages[0]?.appId).toBe(appId);
    expect(result.requiresRedeploy[0]?.appName).toBe('Web');

    const group = context.config.references({ group: 'postgres' });
    expect(group.usages[0]?.refKind).toBe('group');
    expect(group.usages[0]?.where).toBe('DATABASE_URL');
  });

  it('audits secret reads during deploy resolution', () => {
    const app = context.apps.findRaw(appId);
    context.config.resolveForApp(app, { auditActor: 'system:deploy' });
    const audit = context.audit.query({ action: 'config.secret.read' });
    expect(audit.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(audit)).not.toContain('sk_live');
  });

  it('issues runtime app tokens that only resolve their own scope', () => {
    const created = context.config.createConfigToken(appId, 'runtime', 'admin');
    expect(created.token.startsWith('pdc_')).toBe(true);
    const identity = context.config.authenticateConfigToken(created.token);
    expect(identity.appId).toBe(appId);
    const resolved = context.config.resolveForRuntime(identity.appId, ['LOG_LEVEL']);
    expect(resolved.values.LOG_LEVEL).toBe('warn');
    expect(Object.keys(resolved.values)).toEqual(['LOG_LEVEL']);
    context.config.revokeConfigToken(created.record.id, 'admin');
    expect(() => context.config.authenticateConfigToken(created.token)).toThrow();
  });
});
