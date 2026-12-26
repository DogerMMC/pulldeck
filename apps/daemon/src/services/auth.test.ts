import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppContext } from '../context.js';
import { createTestContext, disposeTestContext, appInput } from '../test/helpers.js';
import { SecretBox, hashPassword, hashToken, verifyHmacSignature, verifyPassword } from '../security/crypto.js';

describe('security/crypto', () => {
  it('hashes and verifies passwords', () => {
    const hash = hashPassword('correct horse battery staple');
    expect(hash.startsWith('scrypt:')).toBe(true);
    expect(verifyPassword('correct horse battery staple', hash)).toBe(true);
    expect(verifyPassword('wrong password', hash)).toBe(false);
  });

  it('encrypts/decrypts with AES-256-GCM and detects tampering', () => {
    const box = new SecretBox(Buffer.alloc(32, 7));
    const cipher = box.encrypt('super-secret');
    expect(cipher.startsWith('v1:')).toBe(true);
    expect(cipher).not.toContain('super-secret');
    expect(box.decrypt(cipher)).toBe('super-secret');
    const tampered = cipher.slice(0, -2) + (cipher.endsWith('A') ? 'BB' : 'AA');
    expect(() => box.decrypt(tampered)).toThrow();
  });

  it('verifies GitHub-style HMAC signatures', () => {
    const secret = 'webhook-secret';
    const body = '{"ref":"refs/heads/main"}';
    const { createHmac } = require('node:crypto') as typeof import('node:crypto');
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    expect(verifyHmacSignature(body, signature, secret)).toBe(true);
    expect(verifyHmacSignature(body, signature, 'other-secret')).toBe(false);
    expect(verifyHmacSignature(body, undefined, secret)).toBe(false);
  });

  it('hashes tokens deterministically', () => {
    expect(hashToken('abc')).toBe(hashToken('abc'));
    expect(hashToken('abc')).not.toBe(hashToken('abd'));
  });
});

describe('auth service', () => {
  let context: AppContext;
  beforeAll(async () => {
    context = await createTestContext();
  });
  afterAll(async () => {
    await disposeTestContext(context);
  });

  it('bootstraps an admin and logs in with a session token', () => {
    const result = context.auth.login({ username: 'admin', password: 'change-me-now' }, 'vitest');
    expect(result.token.startsWith('pds_')).toBe(true);
    expect(result.user.role).toBe('admin');
    const principal = context.auth.authenticate(result.token);
    expect(principal.actor).toBe('admin');
    expect(principal.isAdmin).toBe(true);
  });

  it('rejects bad credentials and revoked sessions', () => {
    expect(() => context.auth.login({ username: 'admin', password: 'nope' })).toThrow(/invalid/);
    const login = context.auth.login({ username: 'admin', password: 'change-me-now' });
    context.auth.logout(login.token);
    expect(() => context.auth.authenticate(login.token)).toThrow(/expired or invalid/);
  });

  it('creates desktop tokens with scopes and can revoke them', () => {
    const created = context.auth.createToken({ name: 'laptop', kind: 'desktop' }, 'admin');
    expect(created.token.startsWith('pdk_')).toBe(true);
    expect(created.record.prefix).toBe(created.token.slice(0, 12));
    const principal = context.auth.authenticate(created.token);
    expect(principal.authType).toBe('desktop-token');
    context.auth.revokeToken(created.record.id);
    expect(() => context.auth.authenticate(created.token)).toThrow(/revoked/);
  });

  it('enforces roles for write and admin operations', () => {
    const viewer = context.auth.createUser({ username: 'viewer1', password: 'password123', role: 'viewer' });
    const login = context.auth.login({ username: 'viewer1', password: 'password123' });
    const principal = context.auth.authenticate(login.token);
    expect(principal.canWrite).toBe(false);
    expect(() => context.auth.requireWrite(principal)).toThrow(/role does not allow/);
    expect(() => context.auth.requireAdmin(principal)).toThrow(/admin role required/);
    const updated = context.auth.updateUser(viewer.id, { role: 'operator' }, 'admin-id');
    expect(updated.role).toBe('operator');
  });

  it('prevents removing the last admin', () => {
    const admins = context.auth.listUsers().filter((user) => user.role === 'admin');
    expect(admins.length).toBeGreaterThan(0);
    expect(() => context.auth.deleteUser(admins[0]!.id, 'someone-else')).toThrow(/last admin/);
  });
});
