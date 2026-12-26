import { z } from 'zod';
import { Id, Timestamp } from './common.js';

export const AppEnvironmentName = z.enum(['dev', 'staging', 'prod']).or(z.string().min(1).max(32));
export type AppEnvironmentName = z.infer<typeof AppEnvironmentName>;

export const BuildMode = z.enum(['pull', 'build']);
export type BuildMode = z.infer<typeof BuildMode>;

export const HealthCheckType = z.enum(['http', 'tcp', 'command', 'none']);
export type HealthCheckType = z.infer<typeof HealthCheckType>;

export const HealthCheck = z.object({
  type: HealthCheckType.default('http'),
  /** HTTP path, default `/`. Ignored for tcp/command. */
  path: z.string().default('/'),
  /** Probe port; defaults to the app container port. */
  port: z.number().int().min(1).max(65535).optional(),
  expectStatusMin: z.number().int().min(100).max(599).default(200),
  expectStatusMax: z.number().int().min(100).max(599).default(399),
  intervalMs: z.number().int().min(500).max(60_000).default(2000),
  timeoutMs: z.number().int().min(500).max(120_000).default(5000),
  retries: z.number().int().min(1).max(60).default(10),
  startPeriodMs: z.number().int().min(0).max(600_000).default(0),
  /** Command executed inside the container when type=command. */
  command: z.string().max(500).optional(),
});
export type HealthCheck = z.infer<typeof HealthCheck>;

export const BuildOptions = z.object({
  mode: BuildMode.default('pull'),
  dockerfile: z.string().default('Dockerfile'),
  context: z.string().default('.'),
  target: z.string().optional(),
  args: z.record(z.string(), z.string()).default({}),
  /** Optional registry to publish the built image to (pull-only servers stay clean). */
  pushTo: z.string().optional(),
});
export type BuildOptions = z.infer<typeof BuildOptions>;

export const VolumeMount = z.object({
  source: z.string().min(1),
  target: z.string().min(1),
  readOnly: z.boolean().default(false),
});
export type VolumeMount = z.infer<typeof VolumeMount>;

export const DomainBinding = z.object({
  host: z.string().min(3).max(253),
  tls: z.boolean().default(true),
  /** Path prefix for the reverse proxy route, default `/`. */
  path: z.string().default('/'),
});
export type DomainBinding = z.infer<typeof DomainBinding>;

export const AutoPullOptions = z.object({
  enabled: z.boolean().default(false),
  intervalSeconds: z.number().int().min(30).max(86_400).default(120),
  webhook: z.object({
    enabled: z.boolean().default(false),
    /** Write-only HMAC secret; responses strip it and only expose `hasSecret`. */
    secret: z.string().min(8).max(200).optional(),
    hasSecret: z.boolean().optional(),
    branchFilter: z.string().optional(),
  }).default({ enabled: false }),
});
export type AutoPullOptions = z.infer<typeof AutoPullOptions>;

export const RestartPolicy = z.enum(['no', 'always', 'unless-stopped', 'on-failure']);
export type RestartPolicy = z.infer<typeof RestartPolicy>;

export const AppConfig = z.object({
  id: Id,
  name: z.string(),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  environment: AppEnvironmentName,
  repoUrl: z.string(),
  branch: z.string().default('main'),
  /** Image repository, e.g. `ghcr.io/acme/api`. Tags are derived via imageTagTemplate. */
  imageRepo: z.string(),
  imageTagTemplate: z.string().default('{sha8}'),
  containerPort: z.number().int().min(1).max(65535).default(80),
  /** `auto` lets the daemon allocate a host port; `fixed` uses hostPort. */
  portMode: z.enum(['auto', 'fixed']).default('auto'),
  hostPort: z.number().int().min(1).max(65535).optional(),
  containerName: z.string().optional(),
  env: z.record(z.string(), z.string()).default({}),
  volumes: z.array(VolumeMount).default([]),
  build: BuildOptions.default({}),
  healthCheck: HealthCheck.default({}),
  domains: z.array(DomainBinding).default([]),
  restartPolicy: RestartPolicy.default('unless-stopped'),
  keepImageVersions: z.number().int().min(1).max(20).default(3),
  autoPull: AutoPullOptions.default({}),
  enabled: z.boolean().default(true),
  notes: z.string().max(2000).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type AppConfig = z.infer<typeof AppConfig>;

/** Input accepted by POST /apps — secrets in `autoPull.webhook.secret` are encrypted. */
export const AppInput = AppConfig.omit({
  id: true,
  createdAt: true,
  updatedAt: true,
})
  .extend({
    name: z.string().min(1).max(120),
    repoUrl: z.string().min(1).max(500),
    imageRepo: z.string().min(1).max(300),
  })
  .partial({
    slug: true,
  });
export type AppInput = z.infer<typeof AppInput>;

export const AppUpdateInput = AppInput.partial();
export type AppUpdateInput = z.infer<typeof AppUpdateInput>;

export const AppRuntimeStatus = z.object({
  appId: Id,
  containerId: z.string().optional(),
  containerState: z.string().optional(),
  url: z.string().optional(),
  lastDeploymentId: z.string().optional(),
  lastDeployedAt: Timestamp.optional(),
  lastState: z.string().optional(),
  imageRef: z.string().optional(),
  digest: z.string().optional(),
  port: z.number().int().optional(),
});
export type AppRuntimeStatus = z.infer<typeof AppRuntimeStatus>;

export const AppListItem = AppConfig.extend({
  runtime: AppRuntimeStatus.optional(),
});
export type AppListItem = z.infer<typeof AppListItem>;
