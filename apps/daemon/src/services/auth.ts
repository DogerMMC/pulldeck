import type {
  ApiToken,
  ApiTokenCreateInput,
  ApiTokenCreated,
  LoginInput,
  LoginResult,
  MeResponse,
  Role,
  User,
} from '@pulldeck/shared';
import { ROLE_RULES } from '@pulldeck/shared';
import type { DaemonEnv } from '../config/env.js';
import {
  ApiTokenRepository,
  SessionRepository,
  UserRepository,
  type StoredApiToken,
  type UserRecord,
} from '../db/repos/users.js';
import { conflict, forbidden, notFound, unauthorized } from '../lib/errors.js';
import { newId, nowIso } from '../lib/ids.js';
import { generateToken, hashPassword, hashToken, tokenPrefix, verifyPassword } from '../security/crypto.js';
import type { SettingsService } from './settings.js';

export interface Principal {
  actor: string;
  actorType: 'user' | 'token' | 'system';
  authType: 'session' | 'desktop-token' | 'bootstrap';
  role: Role | null;
  scopes: string[];
  userId?: string;
  tokenId?: string;
  canWrite: boolean;
  isAdmin: boolean;
}

export function publicUser(user: UserRecord): User {
  const { passwordHash: _passwordHash, ...rest } = user;
  return rest;
}

export function publicToken(token: StoredApiToken): ApiToken {
  const { tokenHash: _hash, userId: _userId, ...rest } = token;
  return { ...rest, scopes: rest.scopes };
}

const DEFAULT_DESKTOP_SCOPES = ['deploy', 'machines', 'push'];

export class AuthService {
  private readonly authDisabled: boolean;

  constructor(
    private readonly users: UserRepository,
    private readonly sessions: SessionRepository,
    private readonly tokens: ApiTokenRepository,
    private readonly settings: SettingsService,
    private readonly env: DaemonEnv,
  ) {
    this.authDisabled = process.env.PULLDECK_AUTH_DISABLED === 'true';
  }

  /** Create the first admin from env vars when the users table is empty. */
  bootstrap(): { created: boolean; username?: string } {
    if (this.users.count() > 0) return { created: false };
    const existing = this.users.findByUsername(this.env.adminUsername);
    if (existing) return { created: false, username: existing.username };
    this.users.create({
      username: this.env.adminUsername,
      passwordHash: hashPassword(this.env.adminPassword),
      role: 'admin',
      displayName: 'Administrator',
    });
    return { created: true, username: this.env.adminUsername };
  }

  // ---------------- login / sessions ----------------

  login(input: LoginInput, userAgent?: string): LoginResult {
    const user = this.users.findByUsername(input.username);
    // Always run a hash comparison to keep timing roughly constant for unknown users.
    const stored = user?.passwordHash ?? 'scrypt:16384:8:1:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAA==';
    const ok = verifyPassword(input.password, stored);
    if (!user || !ok) throw unauthorized('invalid username or password');
    if (user.disabled) throw forbidden('user is disabled');

    const ttlMinutes = this.settings.get().sessionTtlMinutes;
    const token = generateToken('pds');
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
    this.sessions.create({
      tokenHash: hashToken(token),
      userId: user.id,
      expiresAt,
      ...(userAgent ? { userAgent } : {}),
    });
    this.users.touchLogin(user.id);
    this.sessions.purgeExpired();
    return { token, expiresAt, user: publicUser({ ...user, lastLoginAt: nowIso() }) };
  }

  logout(rawToken: string): void {
    if (rawToken.startsWith('pds_')) this.sessions.delete(hashToken(rawToken));
  }

  // ---------------- token verification ----------------

  authenticate(rawToken: string | undefined): Principal {
    if (!rawToken) {
      if (this.authDisabled) return this.bootstrapPrincipal();
      throw unauthorized();
    }
    if (rawToken.startsWith('pds_')) {
      const session = this.sessions.find(hashToken(rawToken));
      if (!session) throw unauthorized('session expired or invalid');
      const user = this.users.findById(session.user_id);
      if (!user || user.disabled) throw unauthorized('user unavailable');
      this.sessions.touch(session.token_hash);
      return this.principalForUser(user, 'session');
    }

    const token = this.tokens.findByHash(hashToken(rawToken));
    if (!token) throw unauthorized('invalid token');
    if (token.revokedAt) throw unauthorized('token revoked');
    if (token.expiresAt && Date.parse(token.expiresAt) < Date.now()) throw unauthorized('token expired');
    this.tokens.touch(token.id);

    if (token.userId) {
      const user = this.users.findById(token.userId);
      if (user && !user.disabled) return this.principalForUser(user, 'desktop-token', token);
    }
    return {
      actor: `token:${token.name}`,
      actorType: 'token',
      authType: 'desktop-token',
      role: 'operator',
      scopes: token.scopes,
      tokenId: token.id,
      canWrite: true,
      isAdmin: false,
    };
  }

  private principalForUser(user: UserRecord, authType: Principal['authType'], token?: StoredApiToken): Principal {
    const rules = ROLE_RULES[user.role];
    const principal: Principal = {
      actor: user.username,
      actorType: 'user',
      authType,
      role: user.role,
      scopes: token?.scopes ?? [],
      userId: user.id,
      canWrite: rules.write,
      isAdmin: rules.admin,
    };
    if (token) principal.tokenId = token.id;
    return principal;
  }

  private bootstrapPrincipal(): Principal {
    return {
      actor: 'bootstrap',
      actorType: 'system',
      authType: 'bootstrap',
      role: 'admin',
      scopes: [],
      canWrite: true,
      isAdmin: true,
    };
  }

  requireWrite(principal: Principal): void {
    if (!principal.canWrite) throw forbidden('role does not allow write operations');
  }

  requireAdmin(principal: Principal): void {
    if (!principal.isAdmin) throw forbidden('admin role required');
  }

  requireScope(principal: Principal, scope: string): void {
    if (principal.isAdmin || principal.role === 'operator') return;
    if (principal.scopes.length === 0 || principal.scopes.includes(scope)) return;
    throw forbidden(`token lacks scope ${scope}`);
  }

  // ---------------- user management ----------------

  listUsers(): User[] {
    return this.users.list().map(publicUser);
  }

  createUser(input: { username: string; password: string; role: Role; displayName?: string }): User {
    if (this.users.findByUsername(input.username)) throw conflict('username already exists');
    const record = this.users.create({
      username: input.username,
      passwordHash: hashPassword(input.password),
      role: input.role,
      ...(input.displayName ? { displayName: input.displayName } : {}),
    });
    return publicUser(record);
  }

  updateUser(
    id: string,
    patch: { password?: string; role?: Role; displayName?: string; disabled?: boolean },
    actingUserId?: string,
  ): User {
    const existing = this.users.findById(id);
    if (!existing) throw notFound('user', id);
    if (existing.role === 'admin' && patch.role && patch.role !== 'admin') {
      const admins = this.users.list().filter((u) => u.role === 'admin' && !u.disabled);
      if (admins.length <= 1) throw conflict('cannot demote the last admin');
    }
    if (id === actingUserId && patch.disabled) throw conflict('cannot disable your own account');
    const updated = this.users.update(id, {
      ...(patch.password ? { passwordHash: hashPassword(patch.password) } : {}),
      ...(patch.role ? { role: patch.role } : {}),
      ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
      ...(patch.disabled !== undefined ? { disabled: patch.disabled } : {}),
    });
    if (patch.password || patch.disabled) this.sessions.deleteForUser(id);
    return publicUser(updated!);
  }

  deleteUser(id: string, actingUserId?: string): void {
    if (id === actingUserId) throw conflict('cannot delete your own account');
    const existing = this.users.findById(id);
    if (!existing) throw notFound('user', id);
    if (existing.role === 'admin') {
      const admins = this.users.list().filter((u) => u.role === 'admin' && !u.disabled);
      if (admins.length <= 1) throw conflict('cannot delete the last admin');
    }
    this.sessions.deleteForUser(id);
    this.users.delete(id);
  }

  me(principal: Principal): MeResponse {
    if (principal.userId) {
      const user = this.users.findById(principal.userId);
      if (user) {
        return {
          user: publicUser(user),
          authType: principal.authType === 'bootstrap' ? 'bootstrap' : principal.authType,
          scopes: principal.scopes,
        };
      }
    }
    const synthetic: User = {
      id: principal.tokenId ?? 'token',
      username: principal.actor,
      role: principal.role ?? 'operator',
      disabled: false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    return { user: synthetic, authType: 'desktop-token', scopes: principal.scopes };
  }

  // ---------------- desktop / API tokens ----------------

  listTokens(): ApiToken[] {
    return this.tokens.list().map(publicToken);
  }

  createToken(input: ApiTokenCreateInput, actor: string): ApiTokenCreated {
    const ttlDays = input.expiresInDays ?? this.settings.get().desktopTokenTtlDays;
    const expiresAt = new Date(Date.now() + ttlDays * 86_400_000).toISOString();
    const raw = generateToken('pdk');
    const record = this.tokens.create({
      id: newId('tok'),
      name: input.name,
      kind: input.kind,
      tokenHash: hashToken(raw),
      prefix: tokenPrefix(raw),
      scopes: DEFAULT_DESKTOP_SCOPES,
      expiresAt,
    });
    return { token: raw, record: publicToken(record) };
  }

  revokeToken(id: string): ApiToken {
    const token = this.tokens.findById(id);
    if (!token) throw notFound('token', id);
    this.tokens.revoke(id);
    return publicToken(this.tokens.findById(id)!);
  }

  deleteToken(id: string): void {
    if (!this.tokens.delete(id)) throw notFound('token', id);
  }

  /** Used by the web client to check whether a token is still valid. */
  verify(rawToken: string): Principal {
    return this.authenticate(rawToken);
  }
}
