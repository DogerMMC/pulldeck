import type { Role, User } from '@pulldeck/shared';
import { nowIso, newId } from '../../lib/ids.js';
import { toBool, toIntBool, type Database, type Row } from '../database.js';

interface UserRow extends Row {
  id: string;
  username: string;
  password_hash: string;
  role: string;
  display_name: string | null;
  disabled: number;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

interface TokenRow extends Row {
  id: string;
  name: string;
  kind: string;
  token_hash: string;
  prefix: string;
  scopes: string;
  user_id: string | null;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}

interface SessionRow extends Row {
  token_hash: string;
  user_id: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
}

export interface UserRecord extends User {
  passwordHash: string;
}

function rowToUser(row: UserRow): UserRecord {
  const user: UserRecord = {
    id: row.id,
    username: row.username,
    role: row.role as Role,
    disabled: toBool(row.disabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    passwordHash: row.password_hash,
  };
  if (row.display_name) user.displayName = row.display_name;
  if (row.last_login_at) user.lastLoginAt = row.last_login_at;
  return user;
}

export class UserRepository {
  constructor(private readonly db: Database) {}

  count(): number {
    const row = this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM users');
    return row?.c ?? 0;
  }

  findByUsername(username: string): UserRecord | undefined {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE username = ?', username);
    return row ? rowToUser(row) : undefined;
  }

  findById(id: string): UserRecord | undefined {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id);
    return row ? rowToUser(row) : undefined;
  }

  list(): UserRecord[] {
    return this.db.all<UserRow>('SELECT * FROM users ORDER BY created_at ASC').map(rowToUser);
  }

  create(input: {
    id?: string;
    username: string;
    passwordHash: string;
    role: Role;
    displayName?: string;
    disabled?: boolean;
  }): UserRecord {
    const id = input.id ?? newId('usr');
    const ts = nowIso();
    this.db.run(
      `INSERT INTO users (id, username, password_hash, role, display_name, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.username,
      input.passwordHash,
      input.role,
      input.displayName ?? null,
      toIntBool(input.disabled ?? false),
      ts,
      ts,
    );
    return this.findById(id)!;
  }

  update(
    id: string,
    patch: { passwordHash?: string; role?: Role; displayName?: string | null; disabled?: boolean },
  ): UserRecord | undefined {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.passwordHash !== undefined) {
      sets.push('password_hash = ?');
      params.push(patch.passwordHash);
    }
    if (patch.role !== undefined) {
      sets.push('role = ?');
      params.push(patch.role);
    }
    if (patch.displayName !== undefined) {
      sets.push('display_name = ?');
      params.push(patch.displayName);
    }
    if (patch.disabled !== undefined) {
      sets.push('disabled = ?');
      params.push(toIntBool(patch.disabled));
    }
    if (sets.length === 0) return this.findById(id);
    sets.push('updated_at = ?');
    params.push(nowIso(), id);
    this.db.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...params);
    return this.findById(id);
  }

  delete(id: string): boolean {
    const res = this.db.run('DELETE FROM users WHERE id = ?', id);
    return res.changes > 0;
  }

  touchLogin(id: string): void {
    this.db.run('UPDATE users SET last_login_at = ? WHERE id = ?', nowIso(), id);
  }
}

export class SessionRepository {
  constructor(private readonly db: Database) {}

  create(input: { tokenHash: string; userId: string; expiresAt: string; userAgent?: string }): void {
    this.db.run(
      `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at, user_agent)
       VALUES (?, ?, ?, ?, ?, ?)`,
      input.tokenHash,
      input.userId,
      nowIso(),
      input.expiresAt,
      nowIso(),
      input.userAgent ?? null,
    );
  }

  find(tokenHash: string): (SessionRow & { user_id: string }) | undefined {
    return this.db.get<SessionRow>(
      'SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?',
      tokenHash,
      nowIso(),
    ) as (SessionRow & { user_id: string }) | undefined;
  }

  touch(tokenHash: string): void {
    this.db.run('UPDATE sessions SET last_used_at = ? WHERE token_hash = ?', nowIso(), tokenHash);
  }

  delete(tokenHash: string): void {
    this.db.run('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
  }

  deleteForUser(userId: string): void {
    this.db.run('DELETE FROM sessions WHERE user_id = ?', userId);
  }

  purgeExpired(): number {
    const res = this.db.run('DELETE FROM sessions WHERE expires_at <= ?', nowIso());
    return res.changes;
  }
}

export interface StoredApiToken {
  id: string;
  name: string;
  kind: 'session' | 'desktop';
  tokenHash: string;
  prefix: string;
  scopes: string[];
  userId?: string;
  createdAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
  revokedAt?: string;
}

function rowToToken(row: TokenRow): StoredApiToken {
  const token: StoredApiToken = {
    id: row.id,
    name: row.name,
    kind: row.kind === 'session' ? 'session' : 'desktop',
    tokenHash: row.token_hash,
    prefix: row.prefix,
    scopes: JSON.parse(row.scopes || '[]') as string[],
    createdAt: row.created_at,
  };
  if (row.user_id) token.userId = row.user_id;
  if (row.last_used_at) token.lastUsedAt = row.last_used_at;
  if (row.expires_at) token.expiresAt = row.expires_at;
  if (row.revoked_at) token.revokedAt = row.revoked_at;
  return token;
}

export class ApiTokenRepository {
  constructor(private readonly db: Database) {}

  create(input: {
    id: string;
    name: string;
    kind: 'session' | 'desktop';
    tokenHash: string;
    prefix: string;
    scopes: string[];
    userId?: string;
    expiresAt?: string;
  }): StoredApiToken {
    const ts = nowIso();
    this.db.run(
      `INSERT INTO api_tokens (id, name, kind, token_hash, prefix, scopes, user_id, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.name,
      input.kind,
      input.tokenHash,
      input.prefix,
      JSON.stringify(input.scopes),
      input.userId ?? null,
      ts,
      input.expiresAt ?? null,
    );
    return this.findByHash(input.tokenHash)!;
  }

  findByHash(tokenHash: string): StoredApiToken | undefined {
    const row = this.db.get<TokenRow>('SELECT * FROM api_tokens WHERE token_hash = ?', tokenHash);
    return row ? rowToToken(row) : undefined;
  }

  findById(id: string): StoredApiToken | undefined {
    const row = this.db.get<TokenRow>('SELECT * FROM api_tokens WHERE id = ?', id);
    return row ? rowToToken(row) : undefined;
  }

  list(): StoredApiToken[] {
    return this.db.all<TokenRow>('SELECT * FROM api_tokens ORDER BY created_at DESC').map(rowToToken);
  }

  touch(id: string): void {
    this.db.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', nowIso(), id);
  }

  revoke(id: string): boolean {
    const res = this.db.run(
      'UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      nowIso(),
      id,
    );
    return res.changes > 0;
  }

  delete(id: string): boolean {
    return this.db.run('DELETE FROM api_tokens WHERE id = ?', id).changes > 0;
  }
}
