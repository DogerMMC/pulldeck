import { z } from 'zod';
import { Id, Timestamp } from './common.js';

export const DiskCleanupKind = z.enum([
  'app_images',
  'dangling_images',
  'build_cache',
  'container_logs',
  'backups',
  'vacuum',
  'all',
]);
export type DiskCleanupKind = z.infer<typeof DiskCleanupKind>;

export const DiskCleanupTask = z.object({
  id: Id,
  name: z.string(),
  /** Standard 5-field cron expression. */
  cron: z.string(),
  kinds: z.array(DiskCleanupKind).default([]),
  keepVersions: z.number().int().min(1).max(50).optional(),
  enabled: z.boolean().default(true),
  lastRunAt: Timestamp.optional(),
  lastStatus: z.enum(['success', 'failed', 'running']).optional(),
  nextRunAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type DiskCleanupTask = z.infer<typeof DiskCleanupTask>;

export const DiskCleanupTaskInput = z.object({
  name: z.string().min(1).max(120),
  cron: z.string().min(5).max(120),
  kinds: z.array(DiskCleanupKind).min(1),
  keepVersions: z.number().int().min(1).max(50).optional(),
  enabled: z.boolean().default(true),
});
export type DiskCleanupTaskInput = z.infer<typeof DiskCleanupTaskInput>;

export const DiskCleanupAction = z.object({
  kind: DiskCleanupKind,
  detail: z.string(),
  reclaimedBytes: z.number().default(0),
});
export type DiskCleanupAction = z.infer<typeof DiskCleanupAction>;

export const DiskCleanupRun = z.object({
  id: Id,
  taskId: z.string().optional(),
  trigger: z.enum(['schedule', 'manual', 'post_deploy', 'emergency']),
  startedAt: Timestamp,
  finishedAt: Timestamp.optional(),
  status: z.enum(['running', 'success', 'failed']),
  reclaimedBytes: z.number().default(0),
  actions: z.array(DiskCleanupAction).default([]),
  error: z.string().optional(),
});
export type DiskCleanupRun = z.infer<typeof DiskCleanupRun>;

export const DiskBudget = z.object({
  path: z.string(),
  totalBytes: z.number(),
  usedBytes: z.number(),
  freeBytes: z.number(),
  percent: z.number(),
  warnPercent: z.number(),
  criticalPercent: z.number(),
  level: z.enum(['ok', 'warning', 'critical']),
});
export type DiskBudget = z.infer<typeof DiskBudget>;

export const DiskStatus = z.object({
  budget: DiskBudget,
  dockerBytes: z.number().optional(),
  imagesBytes: z.number().optional(),
  buildCacheBytes: z.number().optional(),
  logsBytes: z.number().optional(),
  backupsBytes: z.number().optional(),
  lastCleanupAt: Timestamp.optional(),
  lastCleanupReclaimedBytes: z.number().optional(),
});
export type DiskStatus = z.infer<typeof DiskStatus>;

export const BackupStatus = z.enum(['running', 'success', 'failed']);
export type BackupStatus = z.infer<typeof BackupStatus>;

export const VolumeBackup = z.object({
  id: Id,
  volume: z.string(),
  appId: z.string().optional(),
  appName: z.string().optional(),
  path: z.string(),
  sizeBytes: z.number(),
  strategy: z.enum(['full', 'hardlink_incremental']).default('hardlink_incremental'),
  status: BackupStatus,
  createdAt: Timestamp,
  expiresAt: Timestamp.optional(),
  message: z.string().optional(),
});
export type VolumeBackup = z.infer<typeof VolumeBackup>;

export const BackupPolicy = z.object({
  id: Id,
  volume: z.string(),
  appId: z.string().optional(),
  cron: z.string(),
  keep: z.number().int().min(1).max(30).default(3),
  enabled: z.boolean().default(true),
  remote: z
    .object({ type: z.enum(['rsync', 's3']), target: z.string() })
    .optional(),
  lastRunAt: Timestamp.optional(),
  nextRunAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type BackupPolicy = z.infer<typeof BackupPolicy>;

export const BackupPolicyInput = z.object({
  volume: z.string().min(1).max(200),
  appId: z.string().optional(),
  cron: z.string().min(5).max(120),
  keep: z.number().int().min(1).max(30).default(3),
  enabled: z.boolean().default(true),
  remote: z.object({ type: z.enum(['rsync', 's3']), target: z.string() }).optional(),
});
export type BackupPolicyInput = z.infer<typeof BackupPolicyInput>;

export const BackupRunInput = z.object({
  volume: z.string().min(1).max(200),
  appId: z.string().optional(),
});
export type BackupRunInput = z.infer<typeof BackupRunInput>;

export const BackupRestoreInput = z.object({
  backupId: Id,
  targetVolume: z.string().optional(),
});
export type BackupRestoreInput = z.infer<typeof BackupRestoreInput>;

export const JobKind = z.enum(['deploy', 'backup', 'cleanup', 'custom']);
export type JobKind = z.infer<typeof JobKind>;

export const ScheduledJob = z.object({
  id: Id,
  name: z.string(),
  kind: JobKind,
  cron: z.string(),
  enabled: z.boolean().default(true),
  payload: z.record(z.string(), z.unknown()).default({}),
  lastRunAt: Timestamp.optional(),
  lastStatus: z.enum(['success', 'failed', 'running']).optional(),
  lastError: z.string().optional(),
  nextRunAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ScheduledJob = z.infer<typeof ScheduledJob>;

export const ScheduledJobInput = z.object({
  name: z.string().min(1).max(120),
  kind: JobKind,
  cron: z.string().min(5).max(120),
  enabled: z.boolean().default(true),
  payload: z.record(z.string(), z.unknown()).default({}),
});
export type ScheduledJobInput = z.infer<typeof ScheduledJobInput>;

export const JobRun = z.object({
  id: Id,
  jobId: Id,
  startedAt: Timestamp,
  finishedAt: Timestamp.optional(),
  status: z.enum(['running', 'success', 'failed']),
  output: z.string().optional(),
});
export type JobRun = z.infer<typeof JobRun>;

export const AuditEntry = z.object({
  id: Id,
  ts: Timestamp,
  actor: z.string(),
  actorType: z.enum(['user', 'token', 'system']).default('user'),
  action: z.string(),
  target: z.string().optional(),
  method: z.string(),
  path: z.string(),
  statusCode: z.number().int().optional(),
  ip: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;

export const AuditQuery = z.object({
  actor: z.string().optional(),
  action: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});
export type AuditQuery = z.infer<typeof AuditQuery>;

export const ProxyRoute = z.object({
  id: Id,
  host: z.string(),
  path: z.string().default('/'),
  upstream: z.string(),
  appId: z.string().optional(),
  tls: z.boolean().default(true),
  status: z.enum(['active', 'pending', 'error']).default('pending'),
  certificate: z
    .object({
      subject: z.string().optional(),
      issuer: z.string().optional(),
      notAfter: Timestamp.optional(),
      daysRemaining: z.number().optional(),
      status: z.enum(['valid', 'expiring', 'invalid', 'unknown']).default('unknown'),
    })
    .optional(),
  lastSyncedAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ProxyRoute = z.infer<typeof ProxyRoute>;

export const CaddyStatus = z.object({
  mode: z.enum(['managed', 'dry-run']),
  available: z.boolean(),
  adminUrl: z.string().optional(),
  version: z.string().optional(),
  routeCount: z.number().int().default(0),
  lastSyncAt: Timestamp.optional(),
  lastSyncError: z.string().optional(),
});
export type CaddyStatus = z.infer<typeof CaddyStatus>;

export const ContainerLogPolicy = z.object({
  maxSize: z.string().default('10m'),
  maxFiles: z.number().int().min(1).max(10).default(3),
  /** `local` driver keeps logs compact; `json-file` is the broadly compatible default. */
  driver: z.enum(['json-file', 'local']).default('local'),
});
export type ContainerLogPolicy = z.infer<typeof ContainerLogPolicy>;

export const DeploySettings = z.object({
  pollDefaultSeconds: z.number().int().min(30).max(3600).default(120),
  keepImageVersions: z.number().int().min(1).max(10).default(3),
  healthcheckRetries: z.number().int().min(1).max(60).default(10),
  healthcheckTimeoutMs: z.number().int().min(500).max(120_000).default(5000),
  containerLog: ContainerLogPolicy.default({}),
  concurrentDeployments: z.number().int().min(1).max(10).default(2),
});
export type DeploySettings = z.infer<typeof DeploySettings>;

export const DiskSettings = z.object({
  warnPercent: z.number().min(1).max(99).default(80),
  criticalPercent: z.number().min(1).max(100).default(90),
  buildCacheLimit: z.string().default('2GB'),
  emergencyDeletesOldestBackup: z.boolean().default(true),
  shrinkLogRetentionDays: z.number().int().min(1).max(30).default(3),
});
export type DiskSettings = z.infer<typeof DiskSettings>;

export const MonitoringSettings = z.object({
  hostIntervalMs: z.number().int().min(1000).max(60_000).default(5000),
  containerIntervalMs: z.number().int().min(1000).max(120_000).default(10_000),
  retention: z
    .object({
      rawHours: z.number().int().min(1).max(168).default(24),
      fiveMinDays: z.number().int().min(1).max(90).default(7),
      hourlyDays: z.number().int().min(1).max(365).default(30),
    })
    .default({}),
  alertDedupeSeconds: z.number().int().min(0).max(86_400).default(900),
});
export type MonitoringSettings = z.infer<typeof MonitoringSettings>;

export const CaddySettings = z.object({
  enabled: z.boolean().default(true),
  adminUrl: z.string().default('http://127.0.0.1:2019'),
  email: z.string().optional(),
  defaultTls: z.boolean().default(true),
});
export type CaddySettings = z.infer<typeof CaddySettings>;

export const SelfUpdateSettings = z.object({
  enabled: z.boolean().default(false),
  channel: z.enum(['stable', 'beta']).default('stable'),
  /** Command executed to apply an update, e.g. `systemctl restart pulldeck`. */
  applyCommand: z.string().optional(),
  checkIntervalMinutes: z.number().int().min(30).max(1440).default(360),
});
export type SelfUpdateSettings = z.infer<typeof SelfUpdateSettings>;

export const DaemonSettings = z.object({
  publicUrl: z.string(),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  sessionTtlMinutes: z.number().int().min(5).max(43_200).default(720),
  desktopTokenTtlDays: z.number().int().min(1).max(3650).default(180),
  deploy: DeploySettings.default({}),
  disk: DiskSettings.default({}),
  monitoring: MonitoringSettings.default({}),
  caddy: CaddySettings.default({}),
  selfUpdate: SelfUpdateSettings.default({}),
  updatedAt: Timestamp.optional(),
});
export type DaemonSettings = z.infer<typeof DaemonSettings>;

export const DaemonSettingsUpdate = DaemonSettings.partial().omit({ updatedAt: true });
export type DaemonSettingsUpdate = z.infer<typeof DaemonSettingsUpdate>;

export const SelfUpdateStatus = z.object({
  enabled: z.boolean(),
  currentVersion: z.string(),
  channel: z.enum(['stable', 'beta']),
  updateAvailable: z.boolean().default(false),
  remoteVersion: z.string().optional(),
  lastCheckedAt: Timestamp.optional(),
  lastAppliedAt: Timestamp.optional(),
  lastError: z.string().optional(),
});
export type SelfUpdateStatus = z.infer<typeof SelfUpdateStatus>;
