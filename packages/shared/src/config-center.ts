import { z } from 'zod';
import { Id, Timestamp } from './common.js';
import { REF_KEY_PATTERN } from './refs.js';

export const ConfigScopeLevel = z.enum(['global', 'environment', 'app']);
export type ConfigScopeLevel = z.infer<typeof ConfigScopeLevel>;

/** Scope precedence: global < environment < app (later overrides earlier). */
export const ConfigScope = z.object({
  level: ConfigScopeLevel,
  environment: z.string().min(1).max(32).optional(),
  appId: Id.optional(),
});
export type ConfigScope = z.infer<typeof ConfigScope>;

export const CONFIG_KEY_PATTERN = REF_KEY_PATTERN;

export const ConfigKey = z
  .string()
  .min(1)
  .max(200)
  .regex(REF_KEY_PATTERN, 'key must match [A-Za-z0-9_][A-Za-z0-9_.-/]*');

export const ConfigVariable = z.object({
  id: Id,
  key: ConfigKey,
  value: z.string(),
  scope: ConfigScope,
  description: z.string().max(500).optional(),
  updatedBy: z.string().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ConfigVariable = z.infer<typeof ConfigVariable>;

export const ConfigVariableInput = z.object({
  key: ConfigKey,
  value: z.string().max(20_000),
  scope: ConfigScope,
  description: z.string().max(500).optional(),
});
export type ConfigVariableInput = z.infer<typeof ConfigVariableInput>;

export const ConfigSecret = z.object({
  id: Id,
  key: ConfigKey,
  scope: ConfigScope,
  /** Masked hint only, e.g. `sk****`. */
  maskedValue: z.string(),
  version: z.number().int().min(1),
  description: z.string().max(500).optional(),
  updatedBy: z.string().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ConfigSecret = z.infer<typeof ConfigSecret>;

export const ConfigSecretInput = z.object({
  key: ConfigKey,
  value: z.string().min(1).max(65_536),
  scope: ConfigScope,
  description: z.string().max(500).optional(),
});
export type ConfigSecretInput = z.infer<typeof ConfigSecretInput>;

export const ConfigSecretVersion = z.object({
  id: Id,
  secretId: Id,
  key: ConfigKey,
  scope: ConfigScope,
  version: z.number().int().min(1),
  maskedValue: z.string(),
  updatedBy: z.string().optional(),
  createdAt: Timestamp,
});
export type ConfigSecretVersion = z.infer<typeof ConfigSecretVersion>;

export const ConfigGroupEntry = z.object({
  variables: z.record(z.string(), z.string()).default({}),
  /** Secret placeholders only: masked value + version. */
  secrets: z.record(z.string(), z.object({ maskedValue: z.string(), version: z.number().int() })).default({}),
});
export type ConfigGroupEntry = z.infer<typeof ConfigGroupEntry>;

export const ConfigGroup = z.object({
  id: Id,
  /** Reference name used as `${group:NAME}`. */
  name: ConfigKey,
  scope: ConfigScope,
  description: z.string().max(500).optional(),
  entries: ConfigGroupEntry,
  updatedBy: z.string().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ConfigGroup = z.infer<typeof ConfigGroup>;

export const ConfigGroupInput = z.object({
  name: ConfigKey,
  scope: ConfigScope,
  description: z.string().max(500).optional(),
  variables: z.record(z.string(), z.string()).default({}),
  /** Plaintext secrets; encrypted at rest, never returned. */
  secrets: z.record(z.string(), z.string()).default({}),
});
export type ConfigGroupInput = z.infer<typeof ConfigGroupInput>;

export const ConfigResolveRequest = z.object({
  appId: Id.optional(),
  environment: z.string().max(32).optional(),
  keys: z.array(z.string()).optional(),
});
export type ConfigResolveRequest = z.infer<typeof ConfigResolveRequest>;

export const ConfigResolveResult = z.object({
  appId: Id.optional(),
  environment: z.string().optional(),
  values: z.record(z.string(), z.string()),
  warnings: z.array(z.string()).default([]),
});
export type ConfigResolveResult = z.infer<typeof ConfigResolveResult>;

export const ConfigUsage = z.object({
  refKind: z.enum(['var', 'secret', 'group']),
  key: z.string(),
  appId: Id,
  appName: z.string(),
  environment: z.string(),
  where: z.string().describe('env key or group entry that references it'),
});
export type ConfigUsage = z.infer<typeof ConfigUsage>;

export const ConfigReferencesResult = z.object({
  usages: z.array(ConfigUsage).default([]),
  requiresRedeploy: z
    .array(z.object({ appId: Id, appName: z.string(), environment: z.string() }))
    .default([]),
});
export type ConfigReferencesResult = z.infer<typeof ConfigReferencesResult>;

export const AppConfigToken = z.object({
  id: Id,
  appId: Id,
  name: z.string(),
  prefix: z.string(),
  createdAt: Timestamp,
  lastUsedAt: Timestamp.optional(),
  revokedAt: Timestamp.optional(),
});
export type AppConfigToken = z.infer<typeof AppConfigToken>;

export const AppConfigTokenCreated = z.object({
  token: z.string(),
  record: AppConfigToken,
});
export type AppConfigTokenCreated = z.infer<typeof AppConfigTokenCreated>;
