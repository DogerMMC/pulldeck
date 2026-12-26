import type {
  ConfigGroup,
  ConfigGroupEntry,
  ConfigScope,
  ConfigSecret,
  ConfigSecretVersion,
  ConfigVariable,
  AppConfigToken,
} from '@pulldeck/shared';
import { nowIso, newId } from '../../lib/ids.js';
import { type Database, type Row } from '../database.js';

export interface VariableRow extends Row {
  id: string;
  key: string;
  scope_level: string;
  environment: string;
  app_id: string;
  value: string;
  description: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface SecretRow extends Row {
  id: string;
  key: string;
  scope_level: string;
  environment: string;
  app_id: string;
  cipher: string;
  hint: string;
  version: number;
  description: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

interface SecretVersionRow extends Row {
  id: string;
  secret_id: string;
  key: string;
  scope_level: string;
  environment: string;
  app_id: string;
  version: number;
  cipher: string;
  hint: string;
  created_by: string | null;
  created_at: string;
}

interface GroupRow extends Row {
  id: string;
  name: string;
  scope_level: string;
  environment: string;
  app_id: string;
  description: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface GroupEntryRow extends Row {
  group_id: string;
  key: string;
  kind: string;
  value: string;
  hint: string | null;
  version: number | null;
}

interface ConfigTokenRow extends Row {
  id: string;
  app_id: string;
  name: string;
  token_hash: string;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export function scopeToColumns(scope: ConfigScope): { level: string; environment: string; appId: string } {
  return {
    level: scope.level,
    environment: scope.level === 'environment' ? (scope.environment ?? '') : '',
    appId: scope.level === 'app' ? (scope.appId ?? '') : '',
  };
}

function columnsToScope(row: { scope_level: string; environment: string; app_id: string }): ConfigScope {
  if (row.scope_level === 'environment') {
    return { level: 'environment', environment: row.environment };
  }
  if (row.scope_level === 'app') return { level: 'app', appId: row.app_id };
  return { level: 'global' };
}

export function scopeScore(scope: ConfigScope): number {
  return scope.level === 'app' ? 2 : scope.level === 'environment' ? 1 : 0;
}

function toVariable(row: VariableRow): ConfigVariable {
  const variable: ConfigVariable = {
    id: row.id,
    key: row.key,
    value: row.value,
    scope: columnsToScope(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.description) variable.description = row.description;
  if (row.updated_by) variable.updatedBy = row.updated_by;
  return variable;
}

function toSecret(row: SecretRow): ConfigSecret {
  const secret: ConfigSecret = {
    id: row.id,
    key: row.key,
    scope: columnsToScope(row),
    maskedValue: row.hint,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.description) secret.description = row.description;
  if (row.updated_by) secret.updatedBy = row.updated_by;
  return secret;
}

export interface SecretRecord extends ConfigSecret {
  cipher: string;
}

function toSecretRecord(row: SecretRow): SecretRecord {
  return { ...toSecret(row), cipher: row.cipher };
}

export class ConfigRepository {
  constructor(private readonly db: Database) {}

  // ---------------- variables ----------------

  listVariables(): ConfigVariable[] {
    return this.db
      .all<VariableRow>('SELECT * FROM config_variables ORDER BY key COLLATE NOCASE ASC')
      .map(toVariable);
  }

  findVariableById(id: string): ConfigVariable | undefined {
    const row = this.db.get<VariableRow>('SELECT * FROM config_variables WHERE id = ?', id);
    return row ? toVariable(row) : undefined;
  }

  findVariable(key: string, scope: ConfigScope): VariableRow | undefined {
    const cols = scopeToColumns(scope);
    return this.db.get<VariableRow>(
      `SELECT * FROM config_variables WHERE key = ? AND scope_level = ? AND environment = ? AND app_id = ?`,
      key,
      cols.level,
      cols.environment,
      cols.appId,
    );
  }

  upsertVariable(input: {
    key: string;
    value: string;
    scope: ConfigScope;
    description?: string;
    actor?: string;
  }): ConfigVariable {
    const cols = scopeToColumns(input.scope);
    const existing = this.findVariable(input.key, input.scope);
    const ts = nowIso();
    if (existing) {
      this.db.run(
        `UPDATE config_variables SET value = ?, description = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
        input.value,
        input.description ?? existing.description,
        input.actor ?? null,
        ts,
        existing.id,
      );
      return this.findVariableById(existing.id)!;
    }
    const id = newId('var');
    this.db.run(
      `INSERT INTO config_variables (id, key, scope_level, environment, app_id, value, description, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.key,
      cols.level,
      cols.environment,
      cols.appId,
      input.value,
      input.description ?? null,
      input.actor ?? null,
      ts,
      ts,
    );
    return this.findVariableById(id)!;
  }

  deleteVariable(id: string): boolean {
    return this.db.run('DELETE FROM config_variables WHERE id = ?', id).changes > 0;
  }

  /** All variables visible to a given app environment (global + matching env + matching app). */
  variablesForScope(environment: string, appId?: string): VariableRow[] {
    return this.db.all<VariableRow>(
      `SELECT * FROM config_variables
       WHERE scope_level = 'global'
          OR (scope_level = 'environment' AND environment = ?)
          OR (scope_level = 'app' AND app_id = ?)`,
      environment,
      appId ?? '',
    );
  }

  // ---------------- secrets ----------------

  listSecrets(): ConfigSecret[] {
    return this.db
      .all<SecretRow>('SELECT * FROM config_secrets ORDER BY key COLLATE NOCASE ASC')
      .map(toSecret);
  }

  findSecretRowById(id: string): SecretRow | undefined {
    return this.db.get<SecretRow>('SELECT * FROM config_secrets WHERE id = ?', id);
  }

  findSecretRow(key: string, scope: ConfigScope): SecretRow | undefined {
    const cols = scopeToColumns(scope);
    return this.db.get<SecretRow>(
      `SELECT * FROM config_secrets WHERE key = ? AND scope_level = ? AND environment = ? AND app_id = ?`,
      key,
      cols.level,
      cols.environment,
      cols.appId,
    );
  }

  secretsForScope(environment: string, appId?: string): SecretRow[] {
    return this.db.all<SecretRow>(
      `SELECT * FROM config_secrets
       WHERE scope_level = 'global'
          OR (scope_level = 'environment' AND environment = ?)
          OR (scope_level = 'app' AND app_id = ?)`,
      environment,
      appId ?? '',
    );
  }

  createSecret(input: {
    key: string;
    cipher: string;
    hint: string;
    scope: ConfigScope;
    description?: string;
    actor?: string;
  }): SecretRecord {
    const cols = scopeToColumns(input.scope);
    const ts = nowIso();
    const id = newId('sec');
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO config_secrets (id, key, scope_level, environment, app_id, cipher, hint, version, description, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        id,
        input.key,
        cols.level,
        cols.environment,
        cols.appId,
        input.cipher,
        input.hint,
        input.description ?? null,
        input.actor ?? null,
        ts,
        ts,
      );
      this.db.run(
        `INSERT INTO config_secret_versions (id, secret_id, key, scope_level, environment, app_id, version, cipher, hint, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        newId('secv'),
        id,
        input.key,
        cols.level,
        cols.environment,
        cols.appId,
        input.cipher,
        input.hint,
        input.actor ?? null,
        ts,
      );
    });
    return toSecretRecord(this.findSecretRowById(id)!);
  }

  updateSecret(input: {
    id: string;
    cipher: string;
    hint: string;
    description?: string;
    actor?: string;
  }): SecretRecord | undefined {
    const existing = this.findSecretRowById(input.id);
    if (!existing) return undefined;
    const nextVersion = existing.version + 1;
    const ts = nowIso();
    this.db.transaction(() => {
      this.db.run(
        `UPDATE config_secrets SET cipher = ?, hint = ?, version = ?, description = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
        input.cipher,
        input.hint,
        nextVersion,
        input.description ?? existing.description,
        input.actor ?? null,
        ts,
        input.id,
      );
      this.db.run(
        `INSERT INTO config_secret_versions (id, secret_id, key, scope_level, environment, app_id, version, cipher, hint, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newId('secv'),
        input.id,
        existing.key,
        existing.scope_level,
        existing.environment,
        existing.app_id,
        nextVersion,
        input.cipher,
        input.hint,
        input.actor ?? null,
        ts,
      );
    });
    return toSecretRecord(this.findSecretRowById(input.id)!);
  }

  listSecretVersions(secretId: string): ConfigSecretVersion[] {
    return this.db
      .all<SecretVersionRow>(
        'SELECT * FROM config_secret_versions WHERE secret_id = ? ORDER BY version DESC',
        secretId,
      )
      .map((row) => ({
        id: row.id,
        secretId: row.secret_id,
        key: row.key,
        scope: columnsToScope(row),
        version: row.version,
        maskedValue: row.hint,
        ...(row.created_by ? { updatedBy: row.created_by } : {}),
        createdAt: row.created_at,
      }));
  }

  /** Roll back to an older version by copying its ciphertext forward as a new version. */
  rollbackSecret(secretId: string, targetVersion: number, actor?: string): SecretRecord | undefined {
    const existing = this.findSecretRowById(secretId);
    if (!existing) return undefined;
    const target = this.db.get<SecretVersionRow>(
      'SELECT * FROM config_secret_versions WHERE secret_id = ? AND version = ?',
      secretId,
      targetVersion,
    );
    if (!target) return undefined;
    return this.updateSecret({ id: secretId, cipher: target.cipher, hint: target.hint, actor });
  }

  deleteSecret(id: string): boolean {
    this.db.transaction(() => {
      this.db.run('DELETE FROM config_secret_versions WHERE secret_id = ?', id);
      this.db.run('DELETE FROM config_secrets WHERE id = ?', id);
    });
    return true;
  }

  // ---------------- groups ----------------

  private groupEntries(groupId: string): GroupEntryRow[] {
    return this.db.all<GroupEntryRow>('SELECT * FROM config_group_entries WHERE group_id = ?', groupId);
  }

  private toGroup(row: GroupRow): ConfigGroup {
    const entries: ConfigGroupEntry = { variables: {}, secrets: {} };
    for (const entry of this.groupEntries(row.id)) {
      if (entry.kind === 'secret') {
        entries.secrets[entry.key] = { maskedValue: entry.hint ?? '****', version: entry.version ?? 1 };
      } else {
        entries.variables[entry.key] = entry.value;
      }
    }
    const group: ConfigGroup = {
      id: row.id,
      name: row.name,
      scope: columnsToScope(row),
      entries,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    if (row.description) group.description = row.description;
    if (row.updated_by) group.updatedBy = row.updated_by;
    return group;
  }

  listGroups(): ConfigGroup[] {
    return this.db
      .all<GroupRow>('SELECT * FROM config_groups ORDER BY name COLLATE NOCASE ASC')
      .map((row) => this.toGroup(row));
  }

  findGroupById(id: string): ConfigGroup | undefined {
    const row = this.db.get<GroupRow>('SELECT * FROM config_groups WHERE id = ?', id);
    return row ? this.toGroup(row) : undefined;
  }

  findGroupRow(name: string, scope: ConfigScope): GroupRow | undefined {
    const cols = scopeToColumns(scope);
    return this.db.get<GroupRow>(
      'SELECT * FROM config_groups WHERE name = ? AND scope_level = ? AND environment = ? AND app_id = ?',
      name,
      cols.level,
      cols.environment,
      cols.appId,
    );
  }

  groupsForScope(environment: string, appId?: string): GroupRow[] {
    return this.db.all<GroupRow>(
      `SELECT * FROM config_groups
       WHERE scope_level = 'global'
          OR (scope_level = 'environment' AND environment = ?)
          OR (scope_level = 'app' AND app_id = ?)`,
      environment,
      appId ?? '',
    );
  }

  groupEntriesRaw(groupId: string): GroupEntryRow[] {
    return this.groupEntries(groupId);
  }

  createGroup(
    input: { name: string; scope: ConfigScope; description?: string; actor?: string },
    entries: Array<{ key: string; kind: 'var' | 'secret'; value: string; hint?: string }>,
  ): ConfigGroup {
    const cols = scopeToColumns(input.scope);
    const id = newId('grp');
    const ts = nowIso();
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO config_groups (id, name, scope_level, environment, app_id, description, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.name,
        cols.level,
        cols.environment,
        cols.appId,
        input.description ?? null,
        input.actor ?? null,
        ts,
        ts,
      );
      for (const entry of entries) {
        this.db.run(
          `INSERT INTO config_group_entries (group_id, key, kind, value, hint, version) VALUES (?, ?, ?, ?, ?, ?)`,
          id,
          entry.key,
          entry.kind,
          entry.value,
          entry.hint ?? null,
          entry.kind === 'secret' ? 1 : null,
        );
      }
    });
    return this.findGroupById(id)!;
  }

  replaceGroupEntries(
    groupId: string,
    entries: Array<{ key: string; kind: 'var' | 'secret'; value: string; hint?: string; version?: number }>,
    meta: { description?: string; actor?: string; name?: string },
  ): ConfigGroup | undefined {
    const ts = nowIso();
    this.db.transaction(() => {
      this.db.run('DELETE FROM config_group_entries WHERE group_id = ?', groupId);
      for (const entry of entries) {
        this.db.run(
          'INSERT INTO config_group_entries (group_id, key, kind, value, hint, version) VALUES (?, ?, ?, ?, ?, ?)',
          groupId,
          entry.key,
          entry.kind,
          entry.value,
          entry.hint ?? null,
          entry.kind === 'secret' ? (entry.version ?? 1) : null,
        );
      }
      this.db.run(
        `UPDATE config_groups SET name = COALESCE(?, name), description = COALESCE(?, description),
           updated_by = ?, updated_at = ? WHERE id = ?`,
        meta.name ?? null,
        meta.description ?? null,
        meta.actor ?? null,
        ts,
        groupId,
      );
    });
    return this.findGroupById(groupId);
  }

  deleteGroup(id: string): boolean {
    this.db.transaction(() => {
      this.db.run('DELETE FROM config_group_entries WHERE group_id = ?', id);
      this.db.run('DELETE FROM config_groups WHERE id = ?', id);
    });
    return true;
  }

  // ---------------- app config tokens (runtime resolve) ----------------

  createConfigToken(input: { appId: string; name: string; tokenHash: string; prefix: string }): AppConfigToken {
    const id = newId('act');
    this.db.run(
      `INSERT INTO config_tokens (id, app_id, name, token_hash, prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      input.appId,
      input.name,
      input.tokenHash,
      input.prefix,
      nowIso(),
    );
    return this.findConfigTokenById(id)!;
  }

  findConfigTokenById(id: string): AppConfigToken | undefined {
    const row = this.db.get<ConfigTokenRow>('SELECT * FROM config_tokens WHERE id = ?', id);
    return row ? this.rowToConfigToken(row) : undefined;
  }

  findConfigTokenByHash(hash: string): (AppConfigToken & { appId: string }) | undefined {
    const row = this.db.get<ConfigTokenRow>('SELECT * FROM config_tokens WHERE token_hash = ?', hash);
    return row ? this.rowToConfigToken(row) : undefined;
  }

  listConfigTokens(appId?: string): AppConfigToken[] {
    const rows = appId
      ? this.db.all<ConfigTokenRow>('SELECT * FROM config_tokens WHERE app_id = ? ORDER BY created_at DESC', appId)
      : this.db.all<ConfigTokenRow>('SELECT * FROM config_tokens ORDER BY created_at DESC');
    return rows.map((row) => this.rowToConfigToken(row));
  }

  touchConfigToken(id: string): void {
    this.db.run('UPDATE config_tokens SET last_used_at = ? WHERE id = ?', nowIso(), id);
  }

  revokeConfigToken(id: string): boolean {
    return (
      this.db.run('UPDATE config_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', nowIso(), id)
        .changes > 0
    );
  }

  private rowToConfigToken(row: ConfigTokenRow): AppConfigToken & { appId: string } {
    const token: AppConfigToken & { appId: string } = {
      id: row.id,
      appId: row.app_id,
      name: row.name,
      prefix: row.prefix,
      createdAt: row.created_at,
    };
    if (row.last_used_at) token.lastUsedAt = row.last_used_at;
    if (row.revoked_at) token.revokedAt = row.revoked_at;
    return token;
  }
}
