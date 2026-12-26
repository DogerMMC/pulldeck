import { z } from 'zod';
import { Id, Timestamp } from './common.js';

export const HostMetrics = z.object({
  ts: Timestamp,
  hostname: z.string(),
  platform: z.string(),
  cpuPercent: z.number(),
  cpuCores: z.number().int().optional(),
  loadAvg: z.tuple([z.number(), z.number(), z.number()]).optional(),
  memUsedBytes: z.number(),
  memTotalBytes: z.number(),
  memPercent: z.number(),
  swapUsedBytes: z.number().default(0),
  swapTotalBytes: z.number().default(0),
  disks: z
    .array(
      z.object({
        mount: z.string(),
        totalBytes: z.number(),
        usedBytes: z.number(),
        freeBytes: z.number(),
        percent: z.number(),
      }),
    )
    .default([]),
  netRxBytesPerSec: z.number(),
  netTxBytesPerSec: z.number(),
  uptimeSeconds: z.number(),
});
export type HostMetrics = z.infer<typeof HostMetrics>;

export const MetricsRange = z.enum(['1h', '6h', '24h', '7d', '30d']);
export type MetricsRange = z.infer<typeof MetricsRange>;

export const MetricsQuery = z.object({
  range: MetricsRange.default('1h'),
  containerId: z.string().optional(),
});
export type MetricsQuery = z.infer<typeof MetricsQuery>;

export const MetricPoint = z.object({ ts: Timestamp, value: z.number() });
export type MetricPoint = z.infer<typeof MetricPoint>;

export const MetricSeries = z.object({
  metric: z.string(),
  unit: z.string(),
  points: z.array(MetricPoint).default([]),
});
export type MetricSeries = z.infer<typeof MetricSeries>;

export const MetricsSnapshot = z.object({
  host: HostMetrics.optional(),
  containers: z.array(z.unknown()).default([]),
  series: z.array(MetricSeries).default([]),
});
export type MetricsSnapshot = z.infer<typeof MetricsSnapshot>;

export const MetricsRetention = z.object({
  rawHours: z.number().int().min(1).max(168).default(24),
  fiveMinDays: z.number().int().min(1).max(90).default(7),
  hourlyDays: z.number().int().min(1).max(365).default(30),
});
export type MetricsRetention = z.infer<typeof MetricsRetention>;

export const AlertMetric = z.enum([
  'cpu',
  'memory',
  'disk',
  'swap',
  'container_cpu',
  'container_memory',
  'container_down',
  'healthcheck_failed',
  'deploy_failed',
]);
export type AlertMetric = z.infer<typeof AlertMetric>;

export const AlertSeverity = z.enum(['info', 'warning', 'critical']);
export type AlertSeverity = z.infer<typeof AlertSeverity>;

export const AlertComparator = z.enum(['gt', 'gte', 'lt', 'lte', 'eq']);
export type AlertComparator = z.infer<typeof AlertComparator>;

export const AlertTarget = z.object({
  appId: Id.optional(),
  containerName: z.string().optional(),
  mount: z.string().optional(),
});
export type AlertTarget = z.infer<typeof AlertTarget>;

export const AlertRule = z.object({
  id: Id,
  name: z.string(),
  metric: AlertMetric,
  comparator: AlertComparator.default('gt'),
  threshold: z.number(),
  /** Condition must hold for this long before firing (0 = immediate). */
  durationSeconds: z.number().int().min(0).max(86_400).default(0),
  severity: AlertSeverity.default('warning'),
  enabled: z.boolean().default(true),
  channels: z.array(Id).default([]),
  target: AlertTarget.default({}),
  /** Suppress repeats for this many seconds after a notification. */
  silenceSeconds: z.number().int().min(0).max(86_400).default(900),
  notes: z.string().max(1000).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type AlertRule = z.infer<typeof AlertRule>;

export const AlertRuleInput = z.object({
  name: z.string().min(1).max(120),
  metric: AlertMetric,
  comparator: AlertComparator.default('gt'),
  threshold: z.number(),
  durationSeconds: z.number().int().min(0).max(86_400).default(0),
  severity: AlertSeverity.default('warning'),
  enabled: z.boolean().default(true),
  channels: z.array(Id).default([]),
  target: AlertTarget.default({}),
  silenceSeconds: z.number().int().min(0).max(86_400).default(900),
  notes: z.string().max(1000).optional(),
});
export type AlertRuleInput = z.infer<typeof AlertRuleInput>;

export const AlertStatus = z.enum(['firing', 'resolved', 'silenced']);
export type AlertStatus = z.infer<typeof AlertStatus>;

export const AlertEvent = z.object({
  id: Id,
  ruleId: Id,
  ruleName: z.string(),
  metric: AlertMetric,
  severity: AlertSeverity,
  status: AlertStatus,
  value: z.number(),
  threshold: z.number(),
  message: z.string(),
  dedupeKey: z.string(),
  firedAt: Timestamp,
  resolvedAt: Timestamp.optional(),
  notifiedAt: Timestamp.optional(),
  notificationStatus: z.enum(['pending', 'sent', 'failed', 'skipped']).default('pending'),
});
export type AlertEvent = z.infer<typeof AlertEvent>;

export const NotificationChannelType = z.enum(['webhook', 'feishu', 'dingtalk', 'wecom', 'email']);
export type NotificationChannelType = z.infer<typeof NotificationChannelType>;

export const NotificationChannel = z.object({
  id: Id,
  name: z.string(),
  type: NotificationChannelType,
  enabled: z.boolean().default(true),
  /** Type-specific config; secret fields are masked in responses. */
  config: z.record(z.string(), z.unknown()).default({}),
  hasSecrets: z.boolean().default(false),
  lastTestAt: Timestamp.optional(),
  lastTestStatus: z.enum(['sent', 'failed']).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type NotificationChannel = z.infer<typeof NotificationChannel>;

export const NotificationChannelInput = z.object({
  name: z.string().min(1).max(120),
  type: NotificationChannelType,
  enabled: z.boolean().default(true),
  config: z.record(z.string(), z.unknown()),
});
export type NotificationChannelInput = z.infer<typeof NotificationChannelInput>;

export const NotificationTestResult = z.object({
  ok: z.boolean(),
  message: z.string(),
});
export type NotificationTestResult = z.infer<typeof NotificationTestResult>;

export const AlertRuleTestInput = z.object({
  value: z.number(),
});
export type AlertRuleTestInput = z.infer<typeof AlertRuleTestInput>;

/** Unified event timeline row (audit + deployment + alert). */
export const TimelineEventKind = z.enum(['audit', 'deployment', 'alert', 'config', 'system']);
export type TimelineEventKind = z.infer<typeof TimelineEventKind>;

export const TimelineEvent = z.object({
  id: Id,
  kind: TimelineEventKind,
  ts: Timestamp,
  title: z.string(),
  detail: z.string().optional(),
  severity: z.enum(['info', 'warning', 'critical']).default('info'),
  appId: z.string().optional(),
  refId: z.string().optional(),
});
export type TimelineEvent = z.infer<typeof TimelineEvent>;

export const TimelineQuery = z.object({
  kinds: z.array(TimelineEventKind).optional(),
  appId: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type TimelineQuery = z.infer<typeof TimelineQuery>;
