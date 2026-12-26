import type { AppConfig, AutoPullOptions, BuildOptions, HealthCheck, VolumeMount, DomainBinding, RegistryAuth } from '@pulldeck/shared';
import { nowIso, newId } from '../../lib/ids.js';
import { parseJson, toBool, toIntBool, type Database, type Row } from '../database.js';

interface AppRow extends Row {
  id: string;
  name: string;
  slug: string;
  environment: string;
  repo_url: string;
  branch: string;
  image_repo: string;
  image_tag_template: string;
  container_port: number;
  port_mode: string;
  host_port: number | null;
  container_name: string | null;
  env: string;
  volumes: string;
  build: string;
  health_check: string;
  domains: string;
  restart_policy: string;
  keep_image_versions: number;
  auto_pull: string;
  enabled: number;
  notes: string | null;
  last_deployment_id: string | null;
  env_file: string | null;
  registry: string | null;
  network: string | null;
  created_at: string;
  updated_at: string;
}

const DEFAULT_BUILD: BuildOptions = { mode: 'pull', dockerfile: 'Dockerfile', context: '.', args: {} };
const DEFAULT_HEALTH: HealthCheck = {
  type: 'http',
  path: '/',
  expectStatusMin: 200,
  expectStatusMax: 399,
  intervalMs: 2000,
  timeoutMs: 5000,
  retries: 10,
  startPeriodMs: 0,
};
const DEFAULT_AUTO_PULL: AutoPullOptions = { enabled: false, intervalSeconds: 120, webhook: { enabled: false } };

function toAppConfig(row: AppRow): AppConfig {
  const build = { ...DEFAULT_BUILD, ...parseJson<Partial<BuildOptions>>(row.build, {}) };
  const healthCheck = { ...DEFAULT_HEALTH, ...parseJson<Partial<HealthCheck>>(row.health_check, {}) };
  const autoPullRaw = parseJson<Partial<AutoPullOptions> & { webhook?: { secretCipher?: string } }>(row.auto_pull, {});
  const autoPull: AutoPullOptions = {
    enabled: autoPullRaw.enabled ?? false,
    intervalSeconds: autoPullRaw.intervalSeconds ?? 120,
    webhook: {
      enabled: autoPullRaw.webhook?.enabled ?? false,
      ...(autoPullRaw.webhook?.branchFilter ? { branchFilter: autoPullRaw.webhook.branchFilter } : {}),
      ...(autoPullRaw.webhook?.hasSecret || autoPullRaw.webhook?.secretCipher ? { hasSecret: true } : {}),
    },
  };
  const app: AppConfig = {
    id: row.id,
    name: row.name,
    slug: row.slug,
    environment: row.environment,
    repoUrl: row.repo_url,
    branch: row.branch,
    imageRepo: row.image_repo,
    imageTagTemplate: row.image_tag_template,
    containerPort: row.container_port,
    portMode: row.port_mode === 'fixed' ? 'fixed' : 'auto',
    env: parseJson<Record<string, string>>(row.env, {}),
    volumes: parseJson<VolumeMount[]>(row.volumes, []),
    build,
    healthCheck,
    domains: parseJson<DomainBinding[]>(row.domains, []),
    restartPolicy: row.restart_policy as AppConfig['restartPolicy'],
    keepImageVersions: row.keep_image_versions,
    autoPull,
    enabled: toBool(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.host_port !== null) app.hostPort = row.host_port;
  if (row.container_name) app.containerName = row.container_name;
  if (row.notes) app.notes = row.notes;
  if (row.env_file) app.envFile = row.env_file;
  if (row.network) app.network = row.network;
  const registryRaw = parseJson<{ server?: string; username?: string; passwordCipher?: string } | null>(row.registry, null);
  if (registryRaw && registryRaw.username) {
    app.registry = {
      username: registryRaw.username,
      ...(registryRaw.server ? { server: registryRaw.server } : {}),
      ...(registryRaw.passwordCipher ? { hasPassword: true } : {}),
    };
  }
  return app;
}

export class AppRepository {
  constructor(private readonly db: Database) {}

  list(): AppConfig[] {
    return this.db
      .all<AppRow>('SELECT * FROM apps ORDER BY name COLLATE NOCASE ASC')
      .map(toAppConfig);
  }

  findById(id: string): AppConfig | undefined {
    const row = this.db.get<AppRow>('SELECT * FROM apps WHERE id = ?', id);
    return row ? toAppConfig(row) : undefined;
  }

  findBySlug(slug: string): AppConfig | undefined {
    const row = this.db.get<AppRow>('SELECT * FROM apps WHERE slug = ?', slug);
    return row ? toAppConfig(row) : undefined;
  }

  create(app: AppConfig, rawAutoPull?: string, rawRegistry?: string | null): AppConfig {
    this.db.run(
      `INSERT INTO apps (id, name, slug, environment, repo_url, branch, image_repo, image_tag_template,
        container_port, port_mode, host_port, container_name, env, volumes, build, health_check, domains,
        restart_policy, keep_image_versions, auto_pull, enabled, notes, env_file, registry, network, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      app.id,
      app.name,
      app.slug,
      app.environment,
      app.repoUrl,
      app.branch,
      app.imageRepo,
      app.imageTagTemplate,
      app.containerPort,
      app.portMode,
      app.hostPort ?? null,
      app.containerName ?? null,
      JSON.stringify(app.env),
      JSON.stringify(app.volumes),
      JSON.stringify(app.build),
      JSON.stringify(app.healthCheck),
      JSON.stringify(app.domains),
      app.restartPolicy,
      app.keepImageVersions,
      rawAutoPull ?? JSON.stringify(app.autoPull),
      toIntBool(app.enabled),
      app.notes ?? null,
      app.envFile ?? null,
      rawRegistry ?? null,
      app.network ?? null,
      app.createdAt,
      app.updatedAt,
    );
    return this.findById(app.id)!;
  }

  update(
    id: string,
    app: AppConfig,
    rawAutoPull?: string,
    rawRegistry?: string | null,
  ): AppConfig | undefined {
    this.db.run(
      `UPDATE apps SET name = ?, slug = ?, environment = ?, repo_url = ?, branch = ?, image_repo = ?,
        image_tag_template = ?, container_port = ?, port_mode = ?, host_port = ?, container_name = ?,
        env = ?, volumes = ?, build = ?, health_check = ?, domains = ?, restart_policy = ?,
        keep_image_versions = ?, auto_pull = ?, enabled = ?, notes = ?, env_file = ?, registry = ?, network = ?, updated_at = ?
       WHERE id = ?`,
      app.name,
      app.slug,
      app.environment,
      app.repoUrl,
      app.branch,
      app.imageRepo,
      app.imageTagTemplate,
      app.containerPort,
      app.portMode,
      app.hostPort ?? null,
      app.containerName ?? null,
      JSON.stringify(app.env),
      JSON.stringify(app.volumes),
      JSON.stringify(app.build),
      JSON.stringify(app.healthCheck),
      JSON.stringify(app.domains),
      app.restartPolicy,
      app.keepImageVersions,
      rawAutoPull ?? JSON.stringify(app.autoPull),
      toIntBool(app.enabled),
      app.notes ?? null,
      app.envFile ?? null,
      rawRegistry ?? null,
      app.network ?? null,
      app.updatedAt,
      id,
    );
    return this.findById(id);
  }

  /** Raw stored registry JSON (includes the encrypted password). */
  getRawRegistry(id: string): string | null | undefined {
    const row = this.db.get<{ registry: string | null }>('SELECT registry FROM apps WHERE id = ?', id);
    return row?.registry;
  }

  /** Raw stored auto-pull JSON (includes the encrypted webhook secret). */
  getRawAutoPull(id: string): string | undefined {
    return this.db.get<{ auto_pull: string }>('SELECT auto_pull FROM apps WHERE id = ?', id)?.auto_pull;
  }

  setLastDeployment(id: string, deploymentId: string): void {
    this.db.run(
      'UPDATE apps SET last_deployment_id = ?, updated_at = ? WHERE id = ?',
      deploymentId,
      nowIso(),
      id,
    );
  }

  delete(id: string): boolean {
    this.releasePort(id);
    return this.db.run('DELETE FROM apps WHERE id = ?', id).changes > 0;
  }

  // ---- host port allocation ----

  allocatedPorts(): Map<string, number> {
    const map = new Map<string, number>();
    for (const row of this.db.all<{ app_id: string; host_port: number }>(
      'SELECT app_id, host_port FROM app_allocations',
    )) {
      map.set(row.app_id, row.host_port);
    }
    return map;
  }

  portForApp(appId: string): number | undefined {
    return this.db.get<{ host_port: number }>(
      'SELECT host_port FROM app_allocations WHERE app_id = ?',
      appId,
    )?.host_port;
  }

  setPort(appId: string, port: number): void {
    this.db.run(
      `INSERT INTO app_allocations (app_id, host_port, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(app_id) DO UPDATE SET host_port = excluded.host_port, updated_at = excluded.updated_at`,
      appId,
      port,
      nowIso(),
    );
  }

  releasePort(appId: string): void {
    this.db.run('DELETE FROM app_allocations WHERE app_id = ?', appId);
  }

  isPortTaken(port: number): boolean {
    return Boolean(this.db.get('SELECT 1 AS x FROM app_allocations WHERE host_port = ?', port));
  }
}

/**
 * Allocate an internal host port for an app.
 * Range defaults to 20000–29999; reserved ports (daemon, caddy admin, …) are skipped.
 */
export function allocatePort(
  repo: AppRepository,
  appId: string,
  options: { start?: number; end?: number; reserved?: number[] } = {},
): number {
  const start = options.start ?? 20_000;
  const end = options.end ?? 29_999;
  const reserved = new Set(options.reserved ?? []);
  const existing = repo.portForApp(appId);
  if (existing !== undefined) return existing;

  const taken = new Set(repo.allocatedPorts().values());
  // Deterministic-ish spread: hash the app id into the range, then linear probe.
  let hash = 0;
  for (const ch of appId) hash = (hash * 31 + ch.charCodeAt(0)) % 100_000;
  const preferred = start + (hash % (end - start + 1));
  for (let i = 0; i <= end - start; i += 1) {
    const candidate = start + ((preferred - start + i) % (end - start + 1));
    if (!taken.has(candidate) && !reserved.has(candidate)) {
      repo.setPort(appId, candidate);
      return candidate;
    }
  }
  throw new Error('no free host port available in allocation range');
}
