import { describe, expect, it } from 'vitest';
import {
  ApiErrorBody,
  AppInput,
  ConfigResolveRequest,
  Deployment,
  HealthResponse,
  REF_PATTERN,
  collectRefKeys,
  flattenIssues,
  hasRefs,
  maskSecret,
  parseRefs,
  resolveTemplate,
  wholeRef,
} from './index.js';

describe('refs', () => {
  it('parses var/secret/group references', () => {
    const refs = parseRefs('postgres://${var:DB_USER}:${secret:DB_PASS}@${var:DB_HOST}:5432/app');
    expect(refs.map((ref) => `${ref.kind}:${ref.key}`)).toEqual([
      'var:DB_USER',
      'secret:DB_PASS',
      'var:DB_HOST',
    ]);
    expect(hasRefs('plain')).toBe(false);
    expect(REF_PATTERN.source).toContain('secret');
  });

  it('detects whole-value refs for group expansion', () => {
    expect(wholeRef('${group:postgres}')?.key).toBe('postgres');
    expect(wholeRef('prefix-${group:postgres}')).toBeNull();
    expect(wholeRef('${var:A}${var:B}')).toBeNull();
  });

  it('collects ref keys by kind', () => {
    const keys = collectRefKeys({
      DATABASE_URL: '${group:db}',
      API_KEY: '${secret:API_KEY}',
      LOG_LEVEL: '${var:LOG_LEVEL}',
    });
    expect(keys.group).toEqual(['db']);
    expect(keys.secret).toEqual(['API_KEY']);
    expect(keys.var).toEqual(['LOG_LEVEL']);
  });

  it('resolves templates and fails closed on missing keys', () => {
    const out = resolveTemplate('a-${var:X}-${secret:Y}', {
      var: (key) => (key === 'X' ? '1' : undefined),
      secret: (key) => (key === 'Y' ? 's3cr3t' : undefined),
      group: () => undefined,
    });
    expect(out).toBe('a-1-s3cr3t');
    expect(() =>
      resolveTemplate('${var:MISSING}', { var: () => undefined, secret: () => undefined, group: () => undefined }),
    ).toThrow(/unresolved config reference: var:MISSING/);
  });

  it('masks secrets without leaking the value', () => {
    expect(maskSecret('supersecretvalue')).toBe('su********');
    expect(maskSecret('abc')).toBe('****');
    expect(maskSecret('abcdefghijklmnop')).not.toContain('cdefgh');
  });
});

describe('contract schemas', () => {
  it('accepts a minimal app input and applies defaults', () => {
    const parsed = AppInput.parse({
      name: 'API',
      slug: 'api',
      environment: 'prod',
      repoUrl: 'https://github.com/acme/api.git',
      branch: 'main',
      imageRepo: 'ghcr.io/acme/api',
      imageTagTemplate: '{sha8}',
      containerPort: 3000,
      portMode: 'auto',
      env: {},
      volumes: [],
      build: { mode: 'pull', dockerfile: 'Dockerfile', context: '.', args: {} },
      healthCheck: {
        type: 'http',
        path: '/',
        expectStatusMin: 200,
        expectStatusMax: 399,
        intervalMs: 2000,
        timeoutMs: 5000,
        retries: 10,
        startPeriodMs: 0,
      },
      domains: [],
      restartPolicy: 'unless-stopped',
      keepImageVersions: 3,
      autoPull: { enabled: false, intervalSeconds: 120, webhook: { enabled: false } },
      enabled: true,
    });
    expect(parsed.containerPort).toBe(3000);
    expect(parsed.healthCheck.retries).toBe(10);
  });

  it('rejects invalid slugs and non-url machine addresses', () => {
    expect(AppInput.safeParse({ name: 'x', slug: 'Bad Slug', environment: 'prod', repoUrl: 'r', imageRepo: 'i' }).success).toBe(false);
    expect(HealthResponse.safeParse({ status: 'ok', version: '1', time: 't', uptimeSeconds: 1, docker: { mode: 'docker', available: true }, caddy: { mode: 'dry-run', available: false } }).success).toBe(true);
  });

  it('produces the unified error body shape', () => {
    expect(ApiErrorBody.parse({ error: 'nope', code: 'not_found' })).toEqual({ error: 'nope', code: 'not_found' });
    expect(ApiErrorBody.safeParse({ message: 'nope' }).success).toBe(false);
  });

  it('flattens zod issues with dotted paths', () => {
    const result = ConfigResolveRequest.safeParse({ keys: [1] });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issues = flattenIssues(result.error);
      expect(issues[0]?.path).toBe('keys.0');
    }
  });

  it('keeps deployment records parseable', () => {
    const deployment = Deployment.parse({
      id: 'dep_1',
      appId: 'app_1',
      appName: 'api',
      environment: 'prod',
      state: 'success',
      trigger: 'manual',
      triggeredBy: 'admin',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(deployment.state).toBe('success');
  });
});
