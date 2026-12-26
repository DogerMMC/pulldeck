import { z } from 'zod';
import { Id, Timestamp } from './common.js';

/**
 * Deployment state machine:
 * pending → pulling → building → starting → healthchecking → success
 *                                         ↘ failed → rolling_back → rolled_back
 * A daemon restart marks in-flight rows as `interrupted`; the recovery pass either
 * resumes or rolls back.
 */
export const DeployState = z.enum([
  'pending',
  'pulling',
  'building',
  'starting',
  'healthchecking',
  'success',
  'failed',
  'rolling_back',
  'rolled_back',
  'interrupted',
  'cancelled',
]);
export type DeployState = z.infer<typeof DeployState>;

export const TERMINAL_DEPLOY_STATES: readonly DeployState[] = [
  'success',
  'failed',
  'rolled_back',
  'cancelled',
];

export const ACTIVE_DEPLOY_STATES: readonly DeployState[] = [
  'pending',
  'pulling',
  'building',
  'starting',
  'healthchecking',
  'rolling_back',
];

export const DeployTrigger = z.enum(['manual', 'poll', 'webhook', 'cron', 'rollback', 'recovery']);
export type DeployTrigger = z.infer<typeof DeployTrigger>;

export const LogLevel = z.enum(['debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevel>;

export const Deployment = z.object({
  id: Id,
  appId: Id,
  appName: z.string(),
  environment: z.string(),
  state: DeployState,
  trigger: DeployTrigger,
  triggeredBy: z.string(),
  branch: z.string().optional(),
  commit: z.string().optional(),
  commitMessage: z.string().optional(),
  imageRef: z.string().optional(),
  digest: z.string().optional(),
  hostPort: z.number().int().optional(),
  url: z.string().optional(),
  message: z.string().optional(),
  previousDeploymentId: z.string().optional(),
  /** Snapshot of the resolved config version used by this deployment. */
  configVersion: z.string().optional(),
  startedAt: Timestamp,
  finishedAt: Timestamp.optional(),
  durationMs: z.number().optional(),
});
export type Deployment = z.infer<typeof Deployment>;

export const DeploymentLogEntry = z.object({
  ts: Timestamp,
  level: LogLevel,
  message: z.string(),
});
export type DeploymentLogEntry = z.infer<typeof DeploymentLogEntry>;

export const DeploymentDetail = Deployment.extend({
  logs: z.array(DeploymentLogEntry).default([]),
});
export type DeploymentDetail = z.infer<typeof DeploymentDetail>;

export const DeployInput = z.object({
  commit: z.string().max(100).optional(),
  branch: z.string().max(200).optional(),
  /** Force a rebuild instead of reusing the image for the same commit. */
  rebuild: z.boolean().default(false),
  /** Skip health gating (not recommended; used by rollback of already-healthy images). */
  skipHealthcheck: z.boolean().default(false),
});
export type DeployInput = z.infer<typeof DeployInput>;

export const DeployAccepted = z.object({
  deploymentId: Id,
  state: DeployState,
  appId: Id,
});
export type DeployAccepted = z.infer<typeof DeployAccepted>;

export const RollbackInput = z.object({
  /** Target deployment to restore. Defaults to the last successful deployment. */
  deploymentId: Id.optional(),
});
export type RollbackInput = z.infer<typeof RollbackInput>;

export const DeploymentListQuery = z.object({
  appId: z.string().optional(),
  state: DeployState.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type DeploymentListQuery = z.infer<typeof DeploymentListQuery>;

/** WS payload pushed on `/ws/deploy/:id`. */
export const DeployEvent = z.object({
  deploymentId: Id,
  appId: Id,
  state: DeployState,
  message: z.string().optional(),
  log: DeploymentLogEntry.optional(),
  deployment: Deployment.optional(),
});
export type DeployEvent = z.infer<typeof DeployEvent>;

export const WebhookDeployInput = z.object({
  ref: z.string().optional(),
  after: z.string().optional(),
  before: z.string().optional(),
  repository: z
    .object({
      full_name: z.string().optional(),
      html_url: z.string().optional(),
    })
    .optional(),
});
export type WebhookDeployInput = z.infer<typeof WebhookDeployInput>;

export const DEPLOY_TRANSITIONS: Record<DeployState, DeployState[]> = {
  pending: ['pulling', 'building', 'starting', 'failed', 'cancelled'],
  pulling: ['building', 'starting', 'failed', 'cancelled'],
  building: ['starting', 'failed', 'cancelled'],
  starting: ['healthchecking', 'failed', 'cancelled'],
  healthchecking: ['success', 'failed', 'cancelled'],
  success: ['rolling_back'],
  failed: ['rolling_back', 'rolled_back'],
  rolling_back: ['rolled_back', 'failed'],
  rolled_back: [],
  interrupted: ['pulling', 'building', 'starting', 'rolled_back', 'failed'],
  cancelled: [],
};
