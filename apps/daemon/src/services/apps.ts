import type { AppConfig, AppInput, AppListItem, AppRuntimeStatus, AppUpdateInput } from '@pulldeck/shared';
import { AppInput as AppInputSchema } from '@pulldeck/shared';
import type { AppRepository } from '../db/repos/apps.js';
import { allocatePort } from '../db/repos/apps.js';
import type { DeploymentRepository } from '../db/repos/deployments.js';
import type { DockerRuntime } from '../docker/types.js';
import { badRequest, conflict, notFound, validationFailed } from '../lib/errors.js';
import { newId, nowIso, slugify } from '../lib/ids.js';
import type { SecretBox } from '../security/crypto.js';
import type { AuditService } from './audit.js';
import type { ConfigCenterService } from './config-center.js';
import type { SettingsService } from './settings.js';

interface StoredAutoPull {
  enabled: boolean;
  intervalSeconds: number;
  webhook: { enabled: boolean; branchFilter?: string; secretCipher?: string };
}

function defaultStoredAutoPull(): StoredAutoPull {
  return { enabled: false, intervalSeconds: 120, webhook: { enabled: false } };
}

export interface AppServiceDeps {
  apps: AppRepository;
  deployments: DeploymentRepository;
  config: ConfigCenterService;
  docker: DockerRuntime;
  box: SecretBox;
  audit: AuditService;
  settings: SettingsService;
  reservedPorts: number[];
}

export class AppService {
  constructor(private readonly deps: AppServiceDeps) {}

  list(): AppListItem[] {
    const allocations = this.deps.apps.allocatedPorts();
    return this.deps.apps.list().map((app) => this.withRuntime(app, allocations.get(app.id)));
  }

  get(id: string): AppListItem {
    const app = this.deps.apps.findById(id);
    if (!app) throw notFound('app', id);
    return this.withRuntime(app, this.deps.apps.portForApp(id));
  }

  findRaw(id: string): AppConfig {
    const app = this.deps.apps.findById(id);
    if (!app) throw notFound('app', id);
    return app;
  }

  create(input: AppInput, actor: string): AppListItem {
    const parsed = AppInputSchema.parse(input);
    const slug = this.uniqueSlug(parsed.slug ?? slugify(parsed.name));
    const now = nowIso();
    const storedAutoPull = this.mergeAutoPull(undefined, parsed.autoPull);
    const app: AppConfig = {
      ...parsed,
      id: newId('app'),
      slug,
      autoPull: this.publicAutoPull(storedAutoPull),
      createdAt: now,
      updatedAt: now,
    };
    this.validateApp(app);
    this.assertPortConfig(app, undefined);
    const created = this.deps.apps.create(app, JSON.stringify(storedAutoPull));
    this.ensurePort(created);
    const result = this.deps.apps.findById(created.id)!;
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action: 'app.create',
      target: `app:${result.id}`,
      method: 'POST',
      path: '/api/v1/apps',
      details: { name: result.name, slug: result.slug },
    });
    return this.withRuntime(result, this.deps.apps.portForApp(result.id));
  }

  update(id: string, patch: AppUpdateInput, actor: string): AppListItem {
    const existing = this.deps.apps.findById(id);
    if (!existing) throw notFound('app', id);
    const mergedInput = { ...existing, ...patch } as AppInput;
    const parsed = AppInputSchema.parse(mergedInput);
    if (patch.slug !== undefined && patch.slug !== existing.slug) {
      const taken = this.deps.apps.findBySlug(patch.slug);
      if (taken && taken.id !== id) throw conflict(`slug ${patch.slug} already exists`);
    }
    const storedAutoPull = this.mergeAutoPull(this.deps.apps.getRawAutoPull(id), parsed.autoPull);
    const app: AppConfig = {
      ...parsed,
      id,
      slug: patch.slug ?? existing.slug,
      autoPull: this.publicAutoPull(storedAutoPull),
      createdAt: existing.createdAt,
      updatedAt: nowIso(),
    };
    this.validateApp(app);
    this.assertPortConfig(app, existing);
    const updated = this.deps.apps.update(id, app, JSON.stringify(storedAutoPull))!;
    this.ensurePort(updated);
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action: 'app.update',
      target: `app:${id}`,
      method: 'PUT',
      path: `/api/v1/apps/${id}`,
      details: { name: updated.name },
    });
    return this.withRuntime(updated, this.deps.apps.portForApp(id));
  }

  delete(id: string, actor: string): void {
    const app = this.deps.apps.findById(id);
    if (!app) throw notFound('app', id);
    this.deps.apps.delete(id);
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action: 'app.delete',
      target: `app:${id}`,
      method: 'DELETE',
      path: `/api/v1/apps/${id}`,
      details: { name: app.name },
    });
  }

  /** Encrypted webhook secret for signature verification. */
  webhookSecret(appId: string): string | undefined {
    const raw = this.deps.apps.getRawAutoPull(appId);
    if (!raw) return undefined;
    try {
      const stored = JSON.parse(raw) as StoredAutoPull;
      if (!stored.webhook?.secretCipher) return undefined;
      return this.deps.box.decrypt(stored.webhook.secretCipher);
    } catch {
      return undefined;
    }
  }

  private withRuntime(app: AppConfig, hostPort: number | undefined): AppListItem {
    const runtime: AppRuntimeStatus = { appId: app.id };
    if (hostPort !== undefined) {
      runtime.port = hostPort;
      runtime.url = `http://${this.deps.settings.get().publicUrl.replace(/^https?:\/\//, '').split(':')[0]}:${hostPort}`;
    }
    const last = this.deps.deployments.latestForApp(app.id);
    if (last) {
      runtime.lastDeploymentId = last.id;
      runtime.lastState = last.state;
      if (last.finishedAt ?? last.startedAt) runtime.lastDeployedAt = last.finishedAt ?? last.startedAt;
      if (last.imageRef) runtime.imageRef = last.imageRef;
      if (last.digest) runtime.digest = last.digest;
      if (last.hostPort !== undefined) runtime.port = last.hostPort;
      if (last.url) runtime.url = last.url;
    }
    const containerName = app.containerName ?? `pulldeck-${app.slug}`;
    return { ...app, runtime };
  }

  private uniqueSlug(base: string): string {
    let candidate = base;
    let counter = 2;
    while (this.deps.apps.findBySlug(candidate)) {
      candidate = `${base}-${counter}`;
      counter += 1;
    }
    return candidate;
  }

  private mergeAutoPull(existingRaw: string | undefined, incoming: AppInput['autoPull']): StoredAutoPull {
    let stored: StoredAutoPull = defaultStoredAutoPull();
    if (existingRaw) {
      try {
        stored = { ...stored, ...(JSON.parse(existingRaw) as Partial<StoredAutoPull>) } as StoredAutoPull;
        stored.webhook = { ...defaultStoredAutoPull().webhook, ...(stored.webhook ?? {}) };
      } catch {
        stored = defaultStoredAutoPull();
      }
    }
    if (incoming) {
      stored.enabled = incoming.enabled;
      stored.intervalSeconds = incoming.intervalSeconds;
      stored.webhook.enabled = incoming.webhook.enabled;
      if (incoming.webhook.branchFilter !== undefined) stored.webhook.branchFilter = incoming.webhook.branchFilter;
      if (incoming.webhook.secret) stored.webhook.secretCipher = this.deps.box.encrypt(incoming.webhook.secret);
    }
    return stored;
  }

  private publicAutoPull(stored: StoredAutoPull): AppConfig['autoPull'] {
    return {
      enabled: stored.enabled,
      intervalSeconds: stored.intervalSeconds,
      webhook: {
        enabled: stored.webhook.enabled,
        ...(stored.webhook.branchFilter ? { branchFilter: stored.webhook.branchFilter } : {}),
        ...(stored.webhook.secretCipher ? { hasSecret: true } : {}),
      },
    };
  }

  private validateApp(app: AppConfig): void {
    if (app.imageRepo.includes('://')) throw validationFailed('imageRepo must be a docker repository, not a URL');
    if (app.build.mode === 'pull' && !app.imageRepo) throw validationFailed('imageRepo is required');
    if (app.build.mode === 'build' && !app.repoUrl) throw validationFailed('repoUrl is required for build mode');
    for (const domain of app.domains) {
      if (domain.host.includes('://') || domain.host.includes('/')) {
        throw validationFailed(`invalid domain host: ${domain.host}`);
      }
    }
    for (const volume of app.volumes) {
      if (!volume.source || !volume.target) throw validationFailed('volume source and target are required');
    }
    if (app.healthCheck.type !== 'none' && app.healthCheck.expectStatusMin > app.healthCheck.expectStatusMax) {
      throw validationFailed('healthCheck.expectStatusMin must be <= expectStatusMax');
    }
    for (const [key, value] of Object.entries(app.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw validationFailed(`invalid env key: ${key}`);
      void value;
    }
  }

  private assertPortConfig(app: AppConfig, existing: AppConfig | undefined): void {
    if (app.portMode !== 'fixed') return;
    if (!app.hostPort) throw validationFailed('portMode=fixed requires hostPort');
    const taken = this.deps.apps.allocatedPorts();
    for (const [appId, port] of taken) {
      if (appId === app.id) continue;
      if (port === app.hostPort) throw conflict(`host port ${app.hostPort} is already allocated`);
    }
    if (this.deps.reservedPorts.includes(app.hostPort)) {
      throw conflict(`host port ${app.hostPort} is reserved by the daemon`);
    }
    void existing;
  }

  private ensurePort(app: AppConfig): void {
    if (app.portMode === 'fixed' && app.hostPort) {
      this.deps.apps.setPort(app.id, app.hostPort);
      return;
    }
    allocatePort(this.deps.apps, app.id, { reserved: this.deps.reservedPorts });
  }

  /** Release + reallocate the port when switching back to auto. */
  reallocateIfNeeded(app: AppConfig): number {
    const current = this.deps.apps.portForApp(app.id);
    if (app.portMode === 'fixed' && app.hostPort) {
      if (current !== app.hostPort) this.deps.apps.setPort(app.id, app.hostPort);
      return app.hostPort;
    }
    if (current === undefined) return allocatePort(this.deps.apps, app.id, { reserved: this.deps.reservedPorts });
    return current;
  }

  resolvePort(app: AppConfig): number {
    const existing = this.deps.apps.portForApp(app.id);
    if (app.portMode === 'fixed' && app.hostPort) return app.hostPort;
    if (existing !== undefined) return existing;
    return allocatePort(this.deps.apps, app.id, { reserved: this.deps.reservedPorts });
  }

  /** Public URL for an app, derived from settings + domains. */
  publicUrlFor(app: AppConfig, hostPort?: number): string {
    if (app.domains.length > 0) {
      const domain = app.domains[0]!;
      const scheme = domain.tls ? 'https' : 'http';
      return `${scheme}://${domain.host}${domain.path === '/' ? '' : domain.path}`;
    }
    const base = this.deps.settings.get().publicUrl.replace(/\/$/, '');
    const port = hostPort ?? this.deps.apps.portForApp(app.id);
    const host = base.replace(/^https?:\/\//, '').split(':')[0];
    return `${base.startsWith('https') ? 'https' : 'http'}://${host}${port ? `:${port}` : ''}`;
  }

  validateConfigRefs(app: AppConfig): { ok: boolean; missing: string[] } {
    return this.deps.config.validateApp(app);
  }
}

export function assertAppInput(input: unknown): AppInput {
  const result = AppInputSchema.safeParse(input);
  if (!result.success) throw badRequest('invalid app payload', result.error.issues);
  return result.data;
}
