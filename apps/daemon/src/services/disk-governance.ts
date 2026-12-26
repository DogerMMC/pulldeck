import fs from 'node:fs';
import path from 'node:path';
import type {
  AppConfig,
  DiskCleanupAction,
  DiskCleanupKind,
  DiskCleanupRun,
  DiskCleanupTask,
  DiskCleanupTaskInput,
  DiskStatus,
} from '@pulldeck/shared';
import type { Logger } from 'pino';
import type { DaemonEnv } from '../config/env.js';
import type { Database } from '../db/database.js';
import type { AppRepository } from '../db/repos/apps.js';
import type { DeploymentRepository } from '../db/repos/deployments.js';
import type { CleanupRepository } from '../db/repos/ops.js';
import type { DockerRuntime } from '../docker/types.js';
import { isValidCron, nextCronRun } from '../lib/cron.js';
import { validationFailed } from '../lib/errors.js';
import type { AuditService } from './audit.js';
import type { MetricsService } from './metrics.js';
import type { SettingsService } from './settings.js';

export interface DiskGovernanceDeps {
  env: DaemonEnv;
  logger: Logger;
  db: Database;
  cleanupRepo: CleanupRepository;
  apps: AppRepository;
  deployments: DeploymentRepository;
  docker: DockerRuntime;
  metrics: MetricsService;
  settings: SettingsService;
  audit: AuditService;
  /** Deletes container_logs rows older than the given ISO timestamp (returns rows removed). */
  pruneContainerLogs: (cutoffIso: string) => number;
}

const DAY_MS = 86_400_000;

/**
 * Disk governance:
 *  - image retention per app (N versions, deduped by digest) driven by deployment history
 *  - dangling image prune + build cache cap
 *  - 4-tier scheduler: 5min / 1h / daily (cleanup_tasks cron) / post-deploy
 *  - disk budget 80% warning / 90% critical → emergency degradation chain
 *  - container log history retention (7 days) + SQLite maintenance
 */
export class DiskGovernanceService {
  private readonly timer: NodeJS.Timeout;
  private running = false;
  private emergencyRunning = false;

  constructor(private readonly deps: DiskGovernanceDeps) {
    this.ensureDefaultTasks();
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  // ---------------------------------------------------------------- default tasks

  private ensureDefaultTasks(): void {
    if (this.deps.cleanupRepo.listTasks().length > 0) return;
    const defaults: Array<{ name: string; cron: string; kinds: DiskCleanupKind[] }> = [
      { name: '每 5 分钟：悬空镜像 + 容器日志裁剪', cron: '*/5 * * * *', kinds: ['dangling_images', 'container_logs'] },
      { name: '每小时：构建缓存上限', cron: '0 * * * *', kinds: ['build_cache'] },
      { name: '每天：应用镜像保留 N 版 + SQLite 维护', cron: '20 3 * * *', kinds: ['app_images', 'vacuum'] },
    ];
    for (const task of defaults) {
      this.deps.cleanupRepo.createTask({
        name: task.name,
        cron: task.cron,
        kinds: task.kinds,
        enabled: true,
        nextRunAt: nextCronRun(task.cron).toISOString(),
      });
    }
  }

  // ---------------------------------------------------------------- task CRUD

  listTasks(): DiskCleanupTask[] {
    return this.deps.cleanupRepo.listTasks();
  }

  createTask(input: DiskCleanupTaskInput): DiskCleanupTask {
    if (!isValidCron(input.cron)) throw validationFailed(`invalid cron expression: ${input.cron}`);
    return this.deps.cleanupRepo.createTask({ ...input, nextRunAt: nextCronRun(input.cron).toISOString() });
  }

  updateTask(id: string, input: DiskCleanupTaskInput): DiskCleanupTask {
    if (!isValidCron(input.cron)) throw validationFailed(`invalid cron expression: ${input.cron}`);
    const task = this.deps.cleanupRepo.updateTask(id, { ...input, nextRunAt: nextCronRun(input.cron).toISOString() });
    if (!task) throw validationFailed(`cleanup task ${id} not found`);
    return task;
  }

  deleteTask(id: string): void {
    this.deps.cleanupRepo.deleteTask(id);
  }

  listRuns(limit = 50): DiskCleanupRun[] {
    return this.deps.cleanupRepo.listRuns(limit);
  }

  // ---------------------------------------------------------------- scheduler tick

  /** Runs every minute: due cleanup tasks + disk budget check + emergency chain. */
  async tick(now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const task of this.deps.cleanupRepo.listTasks()) {
        if (!task.enabled) continue;
        const due = !task.nextRunAt || Date.parse(task.nextRunAt) <= now;
        if (!due) continue;
        const run = await this.runCleanup({
          taskId: task.id,
          trigger: 'schedule',
          kinds: task.kinds,
          keepVersions: task.keepVersions ?? this.deps.settings.get().deploy.keepImageVersions,
        });
        this.deps.cleanupRepo.markTaskRun(task.id, run.status === 'success' ? 'success' : 'failed', nextCronRun(task.cron, new Date(now)).toISOString());
      }
      await this.checkBudget(now);
    } catch (error) {
      this.deps.logger.error({ err: error }, 'disk governance tick failed');
    } finally {
      this.running = false;
    }
  }

  // ---------------------------------------------------------------- cleanup execution

  async runCleanup(options: {
    taskId?: string;
    trigger: DiskCleanupRun['trigger'];
    kinds: DiskCleanupKind[];
    keepVersions?: number;
  }): Promise<DiskCleanupRun> {
    const run = this.deps.cleanupRepo.createRun({
      ...(options.taskId ? { taskId: options.taskId } : {}),
      trigger: options.trigger,
    });
    const actions: DiskCleanupAction[] = [];
    let reclaimed = 0;
    try {
      const kinds: DiskCleanupKind[] = options.kinds.includes('all')
        ? ['app_images', 'dangling_images', 'build_cache', 'container_logs', 'backups', 'vacuum']
        : options.kinds;
      const keepVersions = options.keepVersions ?? this.deps.settings.get().deploy.keepImageVersions;
      for (const kind of kinds) {
        const result = await this.executeKind(kind, keepVersions);
        actions.push(...result.actions);
        reclaimed += result.reclaimedBytes;
      }
      this.deps.cleanupRepo.finishRun(run.id, { status: 'success', reclaimedBytes: reclaimed, actions });
      if (reclaimed > 0 || actions.length > 0) {
        this.deps.audit.record({
          actor: 'system',
          actorType: 'system',
          action: 'disk.cleanup',
          method: 'SYSTEM',
          path: '/internal/cleanup',
          details: {
            trigger: options.trigger,
            reclaimedBytes: reclaimed,
            actions: actions.map((item) => `${item.kind}:${item.detail}`),
          },
        });
      }
    } catch (error) {
      this.deps.cleanupRepo.finishRun(run.id, {
        status: 'failed',
        reclaimedBytes: reclaimed,
        actions,
        error: (error as Error).message,
      });
    }
    return this.deps.cleanupRepo.findRun(run.id)!;
  }

  private async executeKind(kind: DiskCleanupKind, keepVersions: number): Promise<{ actions: DiskCleanupAction[]; reclaimedBytes: number }> {
    switch (kind) {
      case 'app_images':
        return this.cleanupAppImages(keepVersions);
      case 'dangling_images':
        return this.cleanupDanglingImages();
      case 'build_cache':
        return this.cleanupBuildCache();
      case 'container_logs':
        return this.cleanupContainerLogs();
      case 'backups':
        return this.cleanupOldBackups();
      case 'vacuum':
        return this.maintainDatabase();
      default:
        return { actions: [], reclaimedBytes: 0 };
    }
  }

  /**
   * Per-app image retention: for each app, keep the images referenced by its newest
   * N successful deployments (deduped by digest); remove other tagged images of the
   * same repository that no container references.
   */
  private async cleanupAppImages(keepVersions: number): Promise<{ actions: DiskCleanupAction[]; reclaimedBytes: number }> {
    const actions: DiskCleanupAction[] = [];
    let reclaimed = 0;
    const images = await this.deps.docker.listImages();
    const inUse = new Set<string>();
    for (const container of await this.deps.docker.listContainers({ all: true })) {
      if (container.imageId) inUse.add(container.imageId);
    }
    const keepRefs = new Set<string>();
    const managedRepos = new Set<string>();
    for (const app of this.deps.apps.list()) {
      managedRepos.add(app.imageRepo);
      const seenDigests = new Set<string>();
      for (const deployment of this.deps.deployments.list({ appId: app.id, state: 'success', limit: 50 })) {
        if (!deployment.digest || seenDigests.has(deployment.digest)) continue;
        seenDigests.add(deployment.digest);
        if (deployment.imageRef) keepRefs.add(deployment.imageRef);
        if (seenDigests.size >= keepVersions) break;
      }
    }
    for (const image of images) {
      if (image.dangling || inUse.has(image.id)) continue;
      const managedTags = image.repoTags.filter((tag) => managedRepos.has(tag.split(':')[0] ?? ''));
      if (managedTags.length === 0) continue;
      if (managedTags.some((tag) => keepRefs.has(tag))) continue;
      try {
        await this.deps.docker.removeImage(image.id);
        reclaimed += image.sizeBytes;
        actions.push({ kind: 'app_images', detail: `removed ${managedTags.join(', ')}`, reclaimedBytes: image.sizeBytes });
      } catch (error) {
        actions.push({
          kind: 'app_images',
          detail: `failed to remove ${managedTags.join(', ')}: ${(error as Error).message}`,
          reclaimedBytes: 0,
        });
      }
    }
    return { actions, reclaimedBytes: reclaimed };
  }

  private async cleanupDanglingImages(): Promise<{ actions: DiskCleanupAction[]; reclaimedBytes: number }> {
    const result = await this.deps.docker.pruneImages();
    return {
      actions:
        result.removed > 0 || result.reclaimedBytes > 0
          ? [{ kind: 'dangling_images', detail: `removed ${result.removed} dangling image(s)`, reclaimedBytes: result.reclaimedBytes }]
          : [],
      reclaimedBytes: result.reclaimedBytes,
    };
  }

  private async cleanupBuildCache(): Promise<{ actions: DiskCleanupAction[]; reclaimedBytes: number }> {
    const limit = this.deps.settings.get().disk.buildCacheLimit;
    const result = await this.deps.docker.pruneBuilder(limit);
    return {
      actions:
        result.reclaimedBytes > 0
          ? [{ kind: 'build_cache', detail: `build cache trimmed to ${limit}`, reclaimedBytes: result.reclaimedBytes }]
          : [],
      reclaimedBytes: result.reclaimedBytes,
    };
  }

  private async cleanupContainerLogs(): Promise<{ actions: DiskCleanupAction[]; reclaimedBytes: number }> {
    const cutoff = new Date(Date.now() - 7 * DAY_MS).toISOString();
    const deleted = this.deps.pruneContainerLogs(cutoff);
    return {
      actions: deleted > 0 ? [{ kind: 'container_logs', detail: `deleted ${deleted} log rows older than 7 days`, reclaimedBytes: 0 }] : [],
      reclaimedBytes: 0,
    };
  }

  private async cleanupOldBackups(): Promise<{ actions: DiskCleanupAction[]; reclaimedBytes: number }> {
    const backupDir = path.join(this.deps.env.dataDir, 'backups');
    if (!fs.existsSync(backupDir)) return { actions: [], reclaimedBytes: 0 };
    const actions: DiskCleanupAction[] = [];
    let reclaimed = 0;
    for (const entry of fs.readdirSync(backupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(backupDir, entry.name);
      const stat = fs.statSync(full);
      // Retention is intentionally long here (30d) — the emergency chain deletes oldest first.
      if (Date.now() - stat.mtimeMs > 30 * DAY_MS) {
        const size = directorySize(full);
        fs.rmSync(full, { recursive: true, force: true });
        reclaimed += size;
        actions.push({ kind: 'backups', detail: `removed expired backup ${entry.name}`, reclaimedBytes: size });
      }
    }
    return { actions, reclaimedBytes: reclaimed };
  }

  private async maintainDatabase(): Promise<{ actions: DiskCleanupAction[]; reclaimedBytes: number }> {
    try {
      this.deps.db.raw.pragma('incremental_vacuum');
      this.deps.db.raw.pragma('wal_checkpoint(TRUNCATE)');
      this.deps.db.raw.pragma('optimize');
      return { actions: [{ kind: 'vacuum', detail: 'incremental vacuum + WAL checkpoint + optimize', reclaimedBytes: 0 }], reclaimedBytes: 0 };
    } catch (error) {
      return {
        actions: [{ kind: 'vacuum', detail: `maintenance failed: ${(error as Error).message}`, reclaimedBytes: 0 }],
        reclaimedBytes: 0,
      };
    }
  }

  // ---------------------------------------------------------------- budget / emergency

  status(): DiskStatus {
    const budget = this.deps.metrics.diskBudget();
    const lastRun = this.deps.cleanupRepo.lastRun();
    const status: DiskStatus = { budget };
    if (lastRun) {
      if (lastRun.finishedAt) status.lastCleanupAt = lastRun.finishedAt;
      status.lastCleanupReclaimedBytes = lastRun.reclaimedBytes;
    }
    return status;
  }

  /** Budget check: warning at 80%, critical at 90% → alert + emergency chain. */
  async checkBudget(now = Date.now()): Promise<{ level: DiskStatus['budget']['level']; emergency: boolean }> {
    const budget = this.deps.metrics.diskBudget();
    if (budget.level === 'ok') return { level: 'ok', emergency: false };
    this.deps.logger.warn({ percent: budget.percent, level: budget.level }, 'disk budget threshold exceeded');
    if (budget.level === 'critical' && !this.emergencyRunning) {
      await this.runEmergencyChain(now);
      return { level: 'critical', emergency: true };
    }
    return { level: budget.level, emergency: false };
  }

  /**
   * Emergency degradation chain (>90%):
   *  1. delete the oldest backup(s)
   *  2. clear dangling images + build cache
   *  3. shrink container log retention
   */
  private async runEmergencyChain(now: number): Promise<void> {
    this.emergencyRunning = true;
    try {
      const run = this.deps.cleanupRepo.createRun({ trigger: 'emergency' });
      const actions: DiskCleanupAction[] = [];
      let reclaimed = 0;

      const backupDir = path.join(this.deps.env.dataDir, 'backups');
      if (fs.existsSync(backupDir)) {
        const entries = fs
          .readdirSync(backupDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({ name: entry.name, mtime: fs.statSync(path.join(backupDir, entry.name)).mtimeMs }))
          .sort((a, b) => a.mtime - b.mtime);
        for (const entry of entries.slice(0, 2)) {
          const full = path.join(backupDir, entry.name);
          const size = directorySize(full);
          fs.rmSync(full, { recursive: true, force: true });
          reclaimed += size;
          actions.push({ kind: 'backups', detail: `emergency: removed oldest backup ${entry.name}`, reclaimedBytes: size });
        }
      }

      const dangling = await this.cleanupDanglingImages();
      actions.push(...dangling.actions);
      reclaimed += dangling.reclaimedBytes;
      const cache = await this.cleanupBuildCache();
      actions.push(...cache.actions);
      reclaimed += cache.reclaimedBytes;

      const shrinkDays = this.deps.settings.get().disk.shrinkLogRetentionDays;
      const deleted = this.deps.pruneContainerLogs(new Date(now - shrinkDays * DAY_MS).toISOString());
      if (deleted > 0) {
        actions.push({
          kind: 'container_logs',
          detail: `emergency: deleted ${deleted} log rows older than ${shrinkDays} days`,
          reclaimedBytes: 0,
        });
      }

      this.deps.cleanupRepo.finishRun(run.id, { status: 'success', reclaimedBytes: reclaimed, actions });
      this.deps.audit.record({
        actor: 'system',
        actorType: 'system',
        action: 'disk.emergency',
        method: 'SYSTEM',
        path: '/internal/disk/emergency',
        details: { reclaimedBytes: reclaimed, actions: actions.length },
      });
      this.deps.logger.warn({ reclaimed, actions: actions.length }, 'emergency disk cleanup completed');
    } finally {
      this.emergencyRunning = false;
    }
  }

  /** Called after each successful deployment (post-deploy tier). */
  async afterDeploy(app: AppConfig): Promise<void> {
    const keep = app.keepImageVersions || this.deps.settings.get().deploy.keepImageVersions;
    await this.runCleanup({ trigger: 'post_deploy', kinds: ['dangling_images', 'app_images'], keepVersions: keep });
  }

  /** Manual trigger from the API. */
  async runNow(kinds: DiskCleanupKind[], keepVersions?: number): Promise<DiskCleanupRun> {
    return this.runCleanup({ trigger: 'manual', kinds, ...(keepVersions !== undefined ? { keepVersions } : {}) });
  }
}

function directorySize(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += directorySize(full);
    else total += fs.statSync(full).size;
  }
  return total;
}
