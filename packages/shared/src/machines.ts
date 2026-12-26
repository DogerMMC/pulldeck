import { z } from 'zod';
import { Id, Timestamp } from './common.js';

/** Deployment target environment of a machine (free-form string kept small). */
export const MachineEnvironment = z.enum(['dev', 'staging', 'prod', 'other']);
export type MachineEnvironment = z.infer<typeof MachineEnvironment>;

export const HealthProbeStatus = z.enum(['ok', 'degraded', 'down', 'unknown']);
export type HealthProbeStatus = z.infer<typeof HealthProbeStatus>;

export const MachineHealth = z.object({
  status: HealthProbeStatus,
  httpStatus: z.number().int().optional(),
  latencyMs: z.number().optional(),
  message: z.string().optional(),
  checkedAt: Timestamp,
  /** Daemon version reported by the remote, when it answers /health. */
  version: z.string().optional(),
});
export type MachineHealth = z.infer<typeof MachineHealth>;

export const MachineGroup = z.object({
  id: Id,
  name: z.string().min(1).max(80),
  description: z.string().max(500).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{3,8}$/).optional(),
  machineIds: z.array(Id).default([]),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type MachineGroup = z.infer<typeof MachineGroup>;

export const MachineGroupInput = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(500).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{3,8}$/).optional(),
  machineIds: z.array(Id).optional(),
});
export type MachineGroupInput = z.infer<typeof MachineGroupInput>;

export const Machine = z.object({
  id: Id,
  name: z.string(),
  /** Base URL of the remote daemon, e.g. https://node-1.example.com */
  address: z.string(),
  environment: MachineEnvironment,
  tags: z.array(z.string()).default([]),
  groupIds: z.array(Id).default([]),
  description: z.string().optional(),
  /** Path probed for health, default `/health`. */
  healthPath: z.string().optional(),
  /** Desktop bearer token is write-only; responses only expose a masked hint. */
  hasToken: z.boolean().default(false),
  tokenHint: z.string().optional(),
  online: z.boolean().default(false),
  lastHealth: MachineHealth.optional(),
  lastSeenAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Machine = z.infer<typeof Machine>;

export const MachineInput = z.object({
  name: z.string().min(1).max(120),
  address: z.string().url(),
  environment: MachineEnvironment.default('prod'),
  tags: z.array(z.string().min(1).max(40)).default([]),
  groupIds: z.array(Id).default([]),
  description: z.string().max(500).optional(),
  healthPath: z.string().max(200).optional(),
  /** Write-only. Omit to keep the stored token. */
  token: z.string().min(1).max(4000).optional(),
  clearToken: z.boolean().optional(),
});
export type MachineInput = z.infer<typeof MachineInput>;

export const MachineUpdateInput = MachineInput.partial().extend({
  id: Id.optional(),
});
export type MachineUpdateInput = z.infer<typeof MachineUpdateInput>;

export const MachineBatchQuery = z.object({
  groupId: Id.optional(),
  tag: z.string().optional(),
  environment: MachineEnvironment.optional(),
  ids: z.array(Id).optional(),
});
export type MachineBatchQuery = z.infer<typeof MachineBatchQuery>;

export const MachineHealthcheckResult = z.object({
  machineId: Id,
  name: z.string(),
  health: MachineHealth,
});
export type MachineHealthcheckResult = z.infer<typeof MachineHealthcheckResult>;

/** Deploy fan-out result reported by the desktop when pushing to several machines. */
export const BatchDeployTarget = z.object({
  machineId: Id,
  machineName: z.string(),
  address: z.string(),
  status: z.enum(['pending', 'running', 'success', 'failed', 'skipped']),
  deploymentId: z.string().optional(),
  message: z.string().optional(),
  startedAt: Timestamp.optional(),
  finishedAt: Timestamp.optional(),
});
export type BatchDeployTarget = z.infer<typeof BatchDeployTarget>;
