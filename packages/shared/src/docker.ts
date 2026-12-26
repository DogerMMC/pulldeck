import { z } from 'zod';
import { Id, Timestamp } from './common.js';

export const ContainerState = z.enum([
  'running',
  'exited',
  'paused',
  'created',
  'restarting',
  'dead',
  'removing',
  'unknown',
]);
export type ContainerState = z.infer<typeof ContainerState>;

export const PortMapping = z.object({
  ip: z.string().optional(),
  privatePort: z.number().int(),
  publicPort: z.number().int().optional(),
  type: z.enum(['tcp', 'udp', 'sctp']).default('tcp'),
});
export type PortMapping = z.infer<typeof PortMapping>;

export const ContainerSummary = z.object({
  id: Id,
  name: z.string(),
  image: z.string(),
  imageId: z.string().optional(),
  state: ContainerState,
  status: z.string(),
  createdAt: Timestamp,
  ports: z.array(PortMapping).default([]),
  labels: z.record(z.string(), z.string()).default({}),
  appId: z.string().optional(),
  cpuPercent: z.number().optional(),
  memPercent: z.number().optional(),
});
export type ContainerSummary = z.infer<typeof ContainerSummary>;

export const ContainerMount = z.object({
  type: z.string(),
  source: z.string().optional(),
  destination: z.string(),
  readOnly: z.boolean().default(false),
});

export const ContainerDetail = ContainerSummary.extend({
  mounts: z.array(ContainerMount).default([]),
  restartPolicy: z.string().optional(),
  command: z.string().optional(),
  entrypoint: z.string().optional(),
  env: z.array(z.string()).default([]),
  healthStatus: z.string().optional(),
  exitCode: z.number().int().optional(),
  startedAt: Timestamp.optional(),
  finishedAt: Timestamp.optional(),
  /** Effective log quota (max-size × max-file) enforced on this container. */
  logConfig: z
    .object({
      driver: z.string(),
      maxSize: z.string().optional(),
      maxFiles: z.number().int().optional(),
    })
    .optional(),
  /** User-defined docker network this container is attached to. */
  network: z.string().optional(),
  /** Network aliases (DNS names other containers can resolve). */
  networkAliases: z.array(z.string()).optional(),
});
export type ContainerDetail = z.infer<typeof ContainerDetail>;

export const ContainerListQuery = z.object({
  all: z.coerce.boolean().optional(),
  search: z.string().optional(),
  appId: z.string().optional(),
});
export type ContainerListQuery = z.infer<typeof ContainerListQuery>;

export const ContainerStats = z.object({
  containerId: Id,
  name: z.string().optional(),
  cpuPercent: z.number(),
  memUsageBytes: z.number(),
  memLimitBytes: z.number(),
  memPercent: z.number(),
  netRxBytes: z.number(),
  netTxBytes: z.number(),
  blockReadBytes: z.number(),
  blockWriteBytes: z.number(),
  pids: z.number(),
  ts: Timestamp,
});
export type ContainerStats = z.infer<typeof ContainerStats>;

export const LogStream = z.enum(['stdout', 'stderr', 'system']);
export type LogStream = z.infer<typeof LogStream>;

export const LogEntry = z.object({
  ts: Timestamp,
  stream: LogStream,
  message: z.string(),
  containerId: z.string().optional(),
});
export type LogEntry = z.infer<typeof LogEntry>;

export const LogsQuery = z.object({
  tail: z.coerce.number().int().min(1).max(5000).default(200),
  since: z.string().optional(),
  until: z.string().optional(),
  timestamps: z.coerce.boolean().optional(),
});
export type LogsQuery = z.infer<typeof LogsQuery>;

export const LogSearchQuery = z.object({
  q: z.string().min(1).max(200),
  containerId: z.string().optional(),
  appId: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});
export type LogSearchQuery = z.infer<typeof LogSearchQuery>;

export const ImageSummary = z.object({
  id: Id,
  repoTags: z.array(z.string()).default([]),
  repoDigests: z.array(z.string()).default([]),
  sizeBytes: z.number(),
  createdAt: Timestamp,
  containers: z.number().int().default(0),
  dangling: z.boolean().default(false),
});
export type ImageSummary = z.infer<typeof ImageSummary>;

export const ImagePullInput = z.object({
  /** e.g. `ghcr.io/acme/api:1.2.3` */
  reference: z.string().min(3).max(500),
  registryAuth: z
    .object({ username: z.string(), password: z.string(), serveraddress: z.string().optional() })
    .optional(),
});
export type ImagePullInput = z.infer<typeof ImagePullInput>;

export const ImagePullProgress = z.object({
  reference: z.string(),
  status: z.string(),
  id: z.string().optional(),
  progress: z.string().optional(),
});
export type ImagePullProgress = z.infer<typeof ImagePullProgress>;

export const ExecSessionInput = z.object({
  containerId: Id,
  /** Shell binary, defaults to /bin/sh. */
  cmd: z.string().default('/bin/sh'),
  cols: z.number().int().min(10).max(400).default(120),
  rows: z.number().int().min(4).max(200).default(30),
  user: z.string().optional(),
});
export type ExecSessionInput = z.infer<typeof ExecSessionInput>;

export const ExecClientMessage = z.object({
  type: z.enum(['input', 'resize', 'close']),
  data: z.string().optional(),
  cols: z.number().int().optional(),
  rows: z.number().int().optional(),
});
export type ExecClientMessage = z.infer<typeof ExecClientMessage>;
