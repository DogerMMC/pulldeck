import { createHash } from 'node:crypto';
import type {
  AppConfig,
  AppConfigToken,
  AppConfigTokenCreated,
  ConfigGroup,
  ConfigGroupInput,
  ConfigReferencesResult,
  ConfigResolveResult,
  ConfigScope,
  ConfigSecret,
  ConfigSecretInput,
  ConfigSecretVersion,
  ConfigUsage,
  ConfigVariable,
  ConfigVariableInput,
} from '@pulldeck/shared';
import { maskSecret, parseRefs, resolveTemplate, wholeRef, type RefKind } from '@pulldeck/shared';
import type { AppRepository } from '../db/repos/apps.js';
import type { ConfigRepository, GroupEntryRow, SecretRow } from '../db/repos/config.js';
import { conflict, notFound, validationFailed } from '../lib/errors.js';
import { newId, nowIso } from '../lib/ids.js';
import { generateToken, hashToken, tokenPrefix, type SecretBox } from '../security/crypto.js';
import type { AuditService } from './audit.js';

export class ConfigResolutionError extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`unresolved config references: ${missing.join(', ')}`);
    this.name = 'ConfigResolutionError';
    this.missing = missing;
  }
}

export interface ResolvedConfig {
  values: Record<string, string>;
  version: string;
  warnings: string[];
  /** Per-key origin, used by the deploy log and audit trail. */
  sources: Record<string, string>;
}

function hashValues(values: Record<string, string>): string {
  const sorted = Object.keys(values)
    .sort()
    .map((key) => `${key}=${values[key]}`);
  return createHash('sha256').update(sorted.join('\n')).digest('hex').slice(0, 16);
}

export class ConfigCenterService {
  constructor(
    private readonly repo: ConfigRepository,
    private readonly apps: AppRepository,
    private readonly box: SecretBox,
    private readonly audit: AuditService,
  ) {}

  // ================= variables =================

  listVariables(): ConfigVariable[] {
    return this.repo.listVariables();
  }

  upsertVariable(input: ConfigVariableInput, actor: string): ConfigVariable {
    this.assertScope(input.scope);
    const result = this.repo.upsertVariable({ ...input, actor });
    this.audit.record({
      actor,
      actorType: 'user',
      action: 'config.variable.set',
      target: `var:${input.key}`,
      method: 'PUT',
      path: '/api/v1/config/variables',
      details: { key: input.key, scope: input.scope },
    });
    return result;
  }

  deleteVariable(id: string, actor: string): void {
    const variable = this.repo.findVariableById(id);
    if (!variable) throw notFound('variable', id);
    this.repo.deleteVariable(id);
    this.audit.record({
      actor,
      actorType: 'user',
      action: 'config.variable.delete',
      target: `var:${variable.key}`,
      method: 'DELETE',
      path: `/api/v1/config/variables/${id}`,
    });
  }

  // ================= secrets =================

  listSecrets(): ConfigSecret[] {
    return this.repo.listSecrets();
  }

  setSecret(input: ConfigSecretInput, actor: string): ConfigSecret {
    this.assertScope(input.scope);
    const cipher = this.box.encrypt(input.value);
    const hint = maskSecret(input.value);
    const existing = this.repo.findSecretRow(input.key, input.scope);
    let record;
    if (existing) {
      record = this.repo.updateSecret({
        id: existing.id,
        cipher,
        hint,
        ...(input.description !== undefined ? { description: input.description } : {}),
        actor,
      });
    } else {
      record = this.repo.createSecret({
        key: input.key,
        cipher,
        hint,
        scope: input.scope,
        ...(input.description !== undefined ? { description: input.description } : {}),
        actor,
      });
    }
    this.audit.record({
      actor,
      actorType: 'user',
      action: existing ? 'config.secret.update' : 'config.secret.create',
      target: `secret:${input.key}`,
      method: existing ? 'PUT' : 'POST',
      path: '/api/v1/config/secrets',
      details: { key: input.key, scope: input.scope, version: record!.version },
    });
    return record!;
  }

  deleteSecret(id: string, actor: string): void {
    const secret = this.repo.findSecretRowById(id);
    if (!secret) throw notFound('secret', id);
    this.repo.deleteSecret(id);
    this.audit.record({
      actor,
      actorType: 'user',
      action: 'config.secret.delete',
      target: `secret:${secret.key}`,
      method: 'DELETE',
      path: `/api/v1/config/secrets/${id}`,
    });
  }

  listSecretVersions(id: string): ConfigSecretVersion[] {
    const secret = this.repo.findSecretRowById(id);
    if (!secret) throw notFound('secret', id);
    return this.repo.listSecretVersions(id);
  }

  rollbackSecret(id: string, version: number, actor: string): ConfigSecret {
    const secret = this.repo.findSecretRowById(id);
    if (!secret) throw notFound('secret', id);
    const record = this.repo.rollbackSecret(id, version, actor);
    if (!record) throw notFound('secret version', `${id}@${version}`);
    this.audit.record({
      actor,
      actorType: 'user',
      action: 'config.secret.rollback',
      target: `secret:${secret.key}`,
      method: 'POST',
      path: `/api/v1/config/secrets/${id}/rollback`,
      details: { key: secret.key, toVersion: version },
    });
    return record;
  }

  // ================= groups =================

  listGroups(): ConfigGroup[] {
    return this.repo.listGroups();
  }

  findGroup(id: string): ConfigGroup {
    const group = this.repo.findGroupById(id);
    if (!group) throw notFound('group', id);
    return group;
  }

  createGroup(input: ConfigGroupInput, actor: string): ConfigGroup {
    this.assertScope(input.scope);
    if (this.repo.findGroupRow(input.name, input.scope)) {
      throw conflict(`group ${input.name} already exists in this scope`);
    }
    const entries = this.groupEntriesToRows(input.variables, input.secrets, actor);
    const group = this.repo.createGroup(
      {
        name: input.name,
        scope: input.scope,
        ...(input.description !== undefined ? { description: input.description } : {}),
        actor,
      },
      entries,
    );
    this.audit.record({
      actor,
      actorType: 'user',
      action: 'config.group.create',
      target: `group:${input.name}`,
      method: 'POST',
      path: '/api/v1/config/groups',
      details: { name: input.name, scope: input.scope, keys: Object.keys(input.variables).concat(Object.keys(input.secrets)) },
    });
    return group;
  }

  updateGroup(id: string, input: ConfigGroupInput, actor: string): ConfigGroup {
    const existing = this.repo.findGroupById(id);
    if (!existing) throw notFound('group', id);
    this.assertScope(input.scope);
    const priorSecrets = new Map<string, GroupEntryRow>();
    for (const entry of this.repo.groupEntriesRaw(id)) {
      if (entry.kind === 'secret') priorSecrets.set(entry.key, entry);
    }
    const entries = this.groupEntriesToRows(input.variables, input.secrets, actor, priorSecrets);
    const updated = this.repo.replaceGroupEntries(id, entries, {
      actor,
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
    });
    this.audit.record({
      actor,
      actorType: 'user',
      action: 'config.group.update',
      target: `group:${input.name}`,
      method: 'PUT',
      path: `/api/v1/config/groups/${id}`,
    });
    return updated!;
  }

  deleteGroup(id: string, actor: string): void {
    const group = this.repo.findGroupById(id);
    if (!group) throw notFound('group', id);
    this.repo.deleteGroup(id);
    this.audit.record({
      actor,
      actorType: 'user',
      action: 'config.group.delete',
      target: `group:${group.name}`,
      method: 'DELETE',
      path: `/api/v1/config/groups/${id}`,
    });
  }

  private groupEntriesToRows(
    variables: Record<string, string>,
    secrets: Record<string, string>,
    actor: string,
    priorSecrets?: Map<string, GroupEntryRow>,
  ): Array<{ key: string; kind: 'var' | 'secret'; value: string; hint?: string; version?: number }> {
    const entries: Array<{ key: string; kind: 'var' | 'secret'; value: string; hint?: string; version?: number }> = [];
    for (const [key, value] of Object.entries(variables)) {
      entries.push({ key, kind: 'var', value });
    }
    for (const [key, value] of Object.entries(secrets)) {
      // An empty secret value means "keep the previously stored secret".
      if (value === '') {
        const prior = priorSecrets?.get(key);
        if (prior) {
          entries.push({ key, kind: 'secret', value: prior.value, hint: prior.hint ?? '****', version: (prior.version ?? 1) + 1 });
          continue;
        }
        throw validationFailed(`secret ${key} requires a value on first creation`);
      }
      entries.push({
        key,
        kind: 'secret',
        value: this.box.encrypt(value),
        hint: maskSecret(value),
        version: (priorSecrets?.get(key)?.version ?? 0) + 1,
      });
    }
    void actor;
    return entries;
  }

  // ================= resolution =================

  private assertScope(scope: ConfigScope): void {
    if (scope.level === 'environment' && !scope.environment) {
      throw validationFailed('environment scope requires environment');
    }
    if (scope.level === 'app' && !scope.appId) throw validationFailed('app scope requires appId');
  }

  private resolveGroupEntries(groupId: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const entry of this.repo.groupEntriesRaw(groupId)) {
      out[entry.key] = entry.kind === 'secret' ? this.box.decrypt(entry.value) : entry.value;
    }
    return out;
  }

  /**
   * Resolve the effective env for an app:
   *   scope precedence global < environment < app, groups expanded, secrets decrypted.
   * Missing references throw ConfigResolutionError (fail closed before deploy).
   */
  resolveForApp(app: AppConfig, options: { strict?: boolean; keys?: string[]; auditActor?: string } = {}): ResolvedConfig {
    const strict = options.strict ?? true;
    const warnings: string[] = [];
    const missing: string[] = [];
    const sources: Record<string, string> = {};

    const vars = new Map<string, { value: string; score: number }>();
    for (const row of this.repo.variablesForScope(app.environment, app.id)) {
      const score = row.scope_level === 'app' ? 2 : row.scope_level === 'environment' ? 1 : 0;
      const prev = vars.get(row.key);
      if (!prev || score >= prev.score) vars.set(row.key, { value: row.value, score });
    }

    const secrets = new Map<string, { row: SecretRow; score: number }>();
    for (const row of this.repo.secretsForScope(app.environment, app.id)) {
      const score = row.scope_level === 'app' ? 2 : row.scope_level === 'environment' ? 1 : 0;
      const prev = secrets.get(row.key);
      if (!prev || score >= prev.score) secrets.set(row.key, { row, score });
    }

    const groups = new Map<string, { id: string; score: number }>();
    for (const row of this.repo.groupsForScope(app.environment, app.id)) {
      const score = row.scope_level === 'app' ? 2 : row.scope_level === 'environment' ? 1 : 0;
      const prev = groups.get(row.name);
      if (!prev || score >= prev.score) groups.set(row.name, { id: row.id, score });
    }

    const values: Record<string, string> = {};
    const wanted = options.keys ? new Set(options.keys) : null;

    for (const [envKey, raw] of Object.entries(app.env)) {
      const whole = wholeRef(raw);
      if (whole && whole.kind === 'group') {
        const group = groups.get(whole.key);
        if (!group) {
          missing.push(`group:${whole.key}`);
          continue;
        }
        const entries = this.resolveGroupEntries(group.id);
        for (const [entryKey, entryValue] of Object.entries(entries)) {
          if (wanted && !wanted.has(entryKey) && !wanted.has(envKey)) continue;
          values[entryKey] = entryValue;
          sources[entryKey] = `group:${whole.key}`;
        }
        // The env key itself is also attributable to the group (impact analysis uses this).
        if (!wanted || wanted.has(envKey)) sources[envKey] = `group:${whole.key}`;
        continue;
      }

      const refs = parseRefs(raw);
      if (refs.length === 0) {
        if (!wanted || wanted.has(envKey)) {
          values[envKey] = raw;
          sources[envKey] = 'literal';
        }
        continue;
      }

      let resolved: string;
      try {
        resolved = resolveTemplate(raw, {
          var: (key) => vars.get(key)?.value,
          secret: (key) => {
            const entry = secrets.get(key);
            if (!entry) return undefined;
            return this.box.decrypt(entry.row.cipher);
          },
          group: () => undefined,
        });
      } catch (error) {
        const match = /config reference: (\w+):(.+)$/.exec((error as Error).message);
        if (match) missing.push(`${match[1]}:${match[2]}`);
        else missing.push(raw);
        continue;
      }
      if (!wanted || wanted.has(envKey)) {
        values[envKey] = resolved;
        sources[envKey] = refs.map((ref) => `${ref.kind}:${ref.key}`).join(',');
      }
    }

    // Inline group refs are ambiguous (they expand to several variables).
    for (const [envKey, raw] of Object.entries(app.env)) {
      const whole = wholeRef(raw);
      if (!whole && parseRefs(raw).some((ref) => ref.kind === 'group')) {
        warnings.push(`env ${envKey}: ${'${group:...}'} must be the entire value to expand`);
      }
    }

    if (missing.length > 0) {
      const unique = [...new Set(missing)];
      if (strict) throw new ConfigResolutionError(unique);
      warnings.push(`missing references: ${unique.join(', ')}`);
    }

    const secretKeys = Object.entries(sources)
      .filter(([, source]) => source.includes('secret:'))
      .map(([key]) => key);
    if (secretKeys.length > 0 && options.auditActor) {
      this.audit.record({
        actor: options.auditActor,
        actorType: 'system',
        action: 'config.secret.read',
        target: `app:${app.id}`,
        method: 'SYSTEM',
        path: `/internal/deploy/${app.id}`,
        details: { keys: secretKeys, reason: 'deploy injection' },
      });
    }

    return { values, version: hashValues(values), warnings, sources };
  }

  /** Runtime pull path: only the calling app's own scope, no cross-app access. */
  resolveForRuntime(appId: string, keys?: string[], actor = 'app-token'): ConfigResolveResult {
    const app = this.apps.findById(appId);
    if (!app) throw notFound('app', appId);
    const resolved = this.resolveForApp(app, { strict: false, ...(keys ? { keys } : {}), auditActor: actor });
    return {
      appId: app.id,
      environment: app.environment,
      values: resolved.values,
      warnings: resolved.warnings,
    };
  }

  /** Preflight check used by deploy: returns missing refs without decrypting anything. */
  validateApp(app: AppConfig): { ok: boolean; missing: string[] } {
    try {
      this.resolveForApp(app, { strict: true });
      return { ok: true, missing: [] };
    } catch (error) {
      if (error instanceof ConfigResolutionError) return { ok: false, missing: error.missing };
      throw error;
    }
  }

  // ================= references / impact =================

  references(query: { key?: string; group?: string }): ConfigReferencesResult {
    const usages: ConfigUsage[] = [];
    const apps = this.apps.list();
    const redeploy = new Map<string, { appId: string; appName: string; environment: string }>();

    for (const app of apps) {
      for (const [where, raw] of Object.entries(app.env)) {
        for (const ref of parseRefs(raw)) {
          const matches =
            (query.key && ref.key === query.key && ref.kind !== 'group') ||
            (query.group && ref.kind === 'group' && ref.key === query.group);
          if (!matches) continue;
          usages.push({
            refKind: ref.kind as RefKind,
            key: ref.key,
            appId: app.id,
            appName: app.name,
            environment: app.environment,
            where,
          });
          redeploy.set(app.id, { appId: app.id, appName: app.name, environment: app.environment });
        }
      }
    }

    return { usages, requiresRedeploy: [...redeploy.values()] };
  }

  // ================= runtime app tokens =================

  listConfigTokens(appId?: string): AppConfigToken[] {
    return this.repo.listConfigTokens(appId);
  }

  createConfigToken(appId: string, name: string, actor: string): AppConfigTokenCreated {
    const app = this.apps.findById(appId);
    if (!app) throw notFound('app', appId);
    const raw = generateToken('pdc');
    const record = this.repo.createConfigToken({
      appId,
      name,
      tokenHash: hashToken(raw),
      prefix: tokenPrefix(raw),
    });
    this.audit.record({
      actor,
      actorType: 'user',
      action: 'config.token.create',
      target: `app:${appId}`,
      method: 'POST',
      path: `/api/v1/apps/${appId}/config-tokens`,
      details: { name },
    });
    return { token: raw, record };
  }

  revokeConfigToken(id: string, actor: string): void {
    if (!this.repo.revokeConfigToken(id)) throw notFound('config token', id);
    this.audit.record({
      actor,
      actorType: 'user',
      action: 'config.token.revoke',
      target: `config-token:${id}`,
      method: 'POST',
      path: `/api/v1/config-tokens/${id}/revoke`,
    });
  }

  authenticateConfigToken(rawToken: string): { appId: string; tokenId: string } {
    const token = this.repo.findConfigTokenByHash(hashToken(rawToken));
    if (!token || token.revokedAt) throw notFound('config token');
    this.repo.touchConfigToken(token.id);
    return { appId: token.appId, tokenId: token.id };
  }

  static maskSecret(value: string): string {
    return maskSecret(value);
  }

  static now(): string {
    return nowIso();
  }

  static newId(prefix: string): string {
    return newId(prefix);
  }
}
