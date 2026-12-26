import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type {
  BackupPolicy,
  BackupPolicyInput,
  JobKind,
  JobRun,
  ScheduledJob,
  ScheduledJobInput,
  VolumeBackup,
} from '@pulldeck/shared';
import type { Logger } from 'pino';
import type { DaemonEnv } from '../config/env.js';
import type { AppRepository } from '../db/repos/apps.js';
import type { BackupRepository, JobRepository } from '../db/repos/ops.js';
import type { DockerRuntime } from '../docker/types.js';
import { isValidCron, nextCronRun } from '../lib/cron.js';
import { badRequest, notFound, validationFailed } from '../lib/errors.js';
import { newId, nowIso } from '../lib/ids.js';
import type { AuditService } from './audit.js';

export interface BackupServiceDeps {
  env: DaemonEnv;
  logger: Logger;
  backups: BackupRepository;
  jobs: JobRepository;
  apps: AppRepository;
  docker: DockerRuntime;
  audit: AuditService;
  /** Executes a deploy job (wired to DeployEngine). */
  deployApp: (appId: string, actor: string) => Promise<void>;
}

export interface BackupServiceOptions {
  /** Backup root; defaults to `<dataDir>/backups`. */
  rootDir?: string;
}

/**
 * Volume backups with hardlink-incremental rotation:
 *   backups/<volume>/<timestamp>/data/...  (hardlinked from the previous snapshot where unchanged)
 *   backups/<volume>/latest -> newest snapshot
 * Retention: keep the newest N snapshots per volume (default 3), delete the oldest.
 * Volume contents are copied out of the running container via a short-lived helper container
 * (`docker run --rm -v <volume>:/src:ro ... tar`) or, for bind mounts, directly from the host path.
 */
export class BackupService {
  private readonly rootDir: string;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private readonly inflight = new Set<string>();

  constructor(
    private readonly deps: BackupServiceDeps,
    options: BackupServiceOptions = {},
  ) {
    this.rootDir = options.rootDir ?? path.join(deps.env.dataDir, 'backups');
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // ---------------------------------------------------------------- backups

  list(volume?: string): VolumeBackup[] {
    return this.deps.backups.listBackups({ ...(volume ? { volume } : {}), limit: 200 });
  }

  /** Backup a docker volume (or a bind-mount path). */
  async backupVolume(input: { volume: string; appId?: string; policyId?: string; keep?: number }): Promise<VolumeBackup> {
    const volume = input.volume;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(volume) && !path.isAbsolute(volume)) {
      throw validationFailed(`invalid volume name: ${volume}`);
    }
    const lockKey = `vol:${volume}`;
    if (this.inflight.has(lockKey)) throw badRequest(`backup already running for ${volume}`);
    this.inflight.add(lockKey);
    const id = newId('bk');
    const createdAt = nowIso();
    // Snapshot directory names are timestamp based; add a short random suffix so two
    // backups started in the same millisecond never collide.
    const stamp = `${createdAt.replaceAll(/[:.]/g, '-')}-${id.slice(-6)}`;
    const volumeDir = path.join(this.rootDir, safeName(volume));
    const snapshotDir = path.join(volumeDir, stamp);
    const dataDir = path.join(snapshotDir, 'data');
    const app = input.appId ? this.deps.apps.findById(input.appId) : undefined;
    try {
      // Resolve the previous snapshot BEFORE creating the new directory, otherwise it finds itself.
      const previous = this.latestSnapshotDir(volumeDir, snapshotDir);
      fs.mkdirSync(dataDir, { recursive: true });
      await this.copyWithHardlinks(previous, dataDir, volume);
      const size = directorySize(dataDir);
      fs.writeFileSync(
        path.join(snapshotDir, 'manifest.json'),
        JSON.stringify({ id, volume, appId: app?.id, appName: app?.name, createdAt, sizeBytes: size }, null, 2),
      );
      this.updateLatestLink(volumeDir, snapshotDir);
      this.deps.backups.createBackup({
        id,
        volume,
        ...(app ? { appId: app.id, appName: app.name } : {}),
        path: snapshotDir,
        sizeBytes: size,
        strategy: 'hardlink_incremental',
        status: 'success',
        createdAt,
        ...(previous ? { message: `incremental from ${path.basename(previous)}` } : { message: 'full snapshot' }),
      });
      const keep = input.keep ?? 3;
      this.pruneSnapshots(volume, keep);
      this.deps.audit.record({
        actor: 'system',
        actorType: 'system',
        action: 'backup.create',
        target: `volume:${volume}`,
        method: 'SYSTEM',
        path: '/internal/backup',
        details: { backupId: id, sizeBytes: size },
      });
      return this.deps.backups.findBackup(id)!;
    } catch (error) {
      this.deps.backups.createBackup({
        id,
        volume,
        ...(app ? { appId: app.id, appName: app.name } : {}),
        path: snapshotDir,
        sizeBytes: 0,
        strategy: 'hardlink_incremental',
        status: 'failed',
        createdAt,
        message: (error as Error).message,
      });
      throw error;
    } finally {
      this.inflight.delete(lockKey);
    }
  }

  private async copyWithHardlinks(previousDir: string | undefined, targetDir: string, volume: string): Promise<void> {
    const previousData = previousDir ? path.join(previousDir, 'data') : undefined;
    if (path.isAbsolute(volume)) {
      // Bind mount: copy from the host path with hardlink reuse where possible.
      await copyTree(volume, targetDir, previousData);
      return;
    }
    // Named docker volume: export through a helper container into the snapshot dir.
    // docker run --rm -v <vol>:/src:ro -v <targetDir>:/dst alpine sh -c 'cp -a /src/. /dst/'
    const args = [
      'run',
      '--rm',
      '-v',
      `${volume}:/src:ro`,
      '-v',
      `${targetDir}:/dst`,
      'alpine:3.20',
      'sh',
      '-c',
      'cp -a /src/. /dst/ && chown -R 0:0 /dst',
    ];
    await runCommand('docker', args, 300_000);
    // Hardlink-optimise: replace identical files with hardlinks to the previous snapshot.
    if (previousData && fs.existsSync(previousData)) {
      hardlinkIdentical(previousData, targetDir);
    }
  }

  /** Restore a snapshot into a volume (or a host directory). */
  async restore(input: { backupId: string; targetVolume?: string }): Promise<{ restored: number; target: string }> {
    const backup = this.deps.backups.findBackup(input.backupId);
    if (!backup) throw notFound('backup', input.backupId);
    if (backup.status !== 'success') throw badRequest('cannot restore a failed backup');
    const dataDir = path.join(backup.path, 'data');
    if (!fs.existsSync(dataDir)) throw badRequest(`backup data directory missing: ${dataDir}`);
    const target = input.targetVolume ?? backup.volume;
    if (path.isAbsolute(target)) {
      await copyTree(dataDir, target, undefined);
      return { restored: directorySize(target), target };
    }
    const args = ['run', '--rm', '-v', `${target}:/dst`, '-v', `${dataDir}:/src:ro`, 'alpine:3.20', 'sh', '-c', 'cp -a /src/. /dst/'];
    await runCommand('docker', args, 300_000);
    return { restored: directorySize(dataDir), target };
  }

  deleteBackup(id: string): void {
    const backup = this.deps.backups.findBackup(id);
    if (!backup) throw notFound('backup', id);
    if (fs.existsSync(backup.path)) fs.rmSync(backup.path, { recursive: true, force: true });
    this.deps.backups.deleteBackup(id);
    this.updateLatestLink(path.dirname(backup.path), this.latestSnapshotDir(path.dirname(backup.path)));
  }

  private latestSnapshotDir(volumeDir: string, excludeDir?: string): string | undefined {
    if (!fs.existsSync(volumeDir)) return undefined;
    const exclude = excludeDir ? path.basename(excludeDir) : undefined;
    const dirs = fs
      .readdirSync(volumeDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          entry.name !== 'latest' &&
          entry.name !== exclude &&
          fs.existsSync(path.join(volumeDir, entry.name, 'manifest.json')),
      )
      .map((entry) => entry.name)
      .sort();
    const last = dirs.at(-1);
    return last ? path.join(volumeDir, last) : undefined;
  }

  private updateLatestLink(volumeDir: string, snapshotDir: string | undefined): void {
    const linkPath = path.join(volumeDir, 'latest');
    try {
      if (fs.existsSync(linkPath) || isSymlink(linkPath)) fs.rmSync(linkPath, { force: true, recursive: false });
      if (snapshotDir) fs.symlinkSync(path.basename(snapshotDir), linkPath, 'dir');
    } catch {
      // symlinks may be unavailable (Windows without dev mode) — latest is a convenience only
    }
  }

  private pruneSnapshots(volume: string, keep: number): void {
    const volumeDir = path.join(this.rootDir, safeName(volume));
    const all = this.deps.backups
      .listBackups({ volume })
      .filter((backup) => backup.status === 'success');
    const keepIds = new Set(all.slice(0, Math.max(1, keep)).map((backup) => backup.id));
    for (const backup of all) {
      if (keepIds.has(backup.id)) continue;
      if (fs.existsSync(backup.path)) fs.rmSync(backup.path, { recursive: true, force: true });
      this.deps.backups.deleteBackup(backup.id);
    }
    void volumeDir;
  }

  // ---------------------------------------------------------------- policies

  listPolicies(): BackupPolicy[] {
    return this.deps.backups.listPolicies();
  }

  createPolicy(input: BackupPolicyInput): BackupPolicy {
    if (!isValidCron(input.cron)) throw validationFailed(`invalid cron expression: ${input.cron}`);
    return this.deps.backups.createPolicy({ ...input, nextRunAt: nextCronRun(input.cron).toISOString() });
  }

  updatePolicy(id: string, input: BackupPolicyInput): BackupPolicy {
    if (!isValidCron(input.cron)) throw validationFailed(`invalid cron expression: ${input.cron}`);
    const policy = this.deps.backups.updatePolicy(id, { ...input, nextRunAt: nextCronRun(input.cron).toISOString() });
    if (!policy) throw notFound('backup policy', id);
    return policy;
  }

  deletePolicy(id: string): void {
    if (!this.deps.backups.deletePolicy(id)) throw notFound('backup policy', id);
  }

  // ---------------------------------------------------------------- scheduled jobs

  listJobs(): ScheduledJob[] {
    return this.deps.jobs.listJobs();
  }

  createJob(input: ScheduledJobInput): ScheduledJob {
    if (!isValidCron(input.cron)) throw validationFailed(`invalid cron expression: ${input.cron}`);
    this.validateJobPayload(input.kind, input.payload);
    return this.deps.jobs.createJob({ ...input, payload: JSON.stringify(input.payload), nextRunAt: nextCronRun(input.cron).toISOString() });
  }

  updateJob(id: string, input: ScheduledJobInput): ScheduledJob {
    if (!isValidCron(input.cron)) throw validationFailed(`invalid cron expression: ${input.cron}`);
    this.validateJobPayload(input.kind, input.payload);
    const job = this.deps.jobs.updateJob(id, { ...input, payload: JSON.stringify(input.payload), nextRunAt: nextCronRun(input.cron).toISOString() });
    if (!job) throw notFound('scheduled job', id);
    return job;
  }

  deleteJob(id: string): void {
    if (!this.deps.jobs.deleteJob(id)) throw notFound('scheduled job', id);
  }

  listJobRuns(jobId?: string): JobRun[] {
    return this.deps.jobs.listRuns(jobId);
  }

  private validateJobPayload(kind: JobKind, payload: Record<string, unknown>): void {
    if (kind === 'deploy' && typeof payload.appId !== 'string') throw validationFailed('deploy job requires payload.appId');
    if (kind === 'backup' && typeof payload.volume !== 'string') throw validationFailed('backup job requires payload.volume');
    if (kind === 'cleanup' && !Array.isArray(payload.kinds)) throw validationFailed('cleanup job requires payload.kinds[]');
  }

  /** Execute a scheduled job by id (also used by "run now"). */
  async runJob(jobId: string, trigger: 'schedule' | 'manual' = 'manual'): Promise<JobRun> {
    const job = this.deps.jobs.findJob(jobId);
    if (!job) throw notFound('job', jobId);
    const run = this.deps.jobs.createRun(job.id);
    let output = '';
    try {
      if (job.kind === 'deploy') {
        const appId = String(job.payload.appId ?? '');
        await this.deps.deployApp(appId, `scheduler:${trigger}`);
        output = `deploy triggered for ${appId}`;
      } else if (job.kind === 'backup') {
        const volume = String(job.payload.volume ?? '');
        const backup = await this.backupVolume({
          volume,
          ...(typeof job.payload.appId === 'string' ? { appId: job.payload.appId } : {}),
          ...(typeof job.payload.keep === 'number' ? { keep: job.payload.keep } : {}),
        });
        output = `backup ${backup.id} created (${backup.sizeBytes} bytes)`;
      } else if (job.kind === 'cleanup') {
        output = `cleanup kinds=${JSON.stringify(job.payload.kinds ?? [])}`;
        await this.runCleanup?.(job.payload.kinds as never, typeof job.payload.keepVersions === 'number' ? job.payload.keepVersions : undefined);
      } else {
        output = 'custom job: no-op';
      }
      this.deps.jobs.finishRun(run.id, 'success', output);
      this.deps.jobs.markJobRun(job.id, 'success', undefined, nextCronRun(job.cron).toISOString());
    } catch (error) {
      output = (error as Error).message;
      this.deps.jobs.finishRun(run.id, 'failed', output);
      this.deps.jobs.markJobRun(job.id, 'failed', output, nextCronRun(job.cron).toISOString());
    }
    return this.deps.jobs.findRun(run.id)!;
  }

  /** Cleanup callback injected by context (avoids a circular import). */
  runCleanup: ((kinds: never[], keepVersions?: number) => Promise<unknown>) | undefined;

  /** Runs due policies and jobs every minute. */
  async tick(now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const policy of this.deps.backups.listPolicies()) {
        if (!policy.enabled) continue;
        if (policy.nextRunAt && Date.parse(policy.nextRunAt) > now) continue;
        try {
          await this.backupVolume({
            volume: policy.volume,
            ...(policy.appId ? { appId: policy.appId } : {}),
            keep: policy.keep,
          });
          this.deps.backups.markPolicyRun(policy.id, nextCronRun(policy.cron, new Date(now)).toISOString());
        } catch (error) {
          this.deps.logger.error({ err: error, policyId: policy.id }, 'scheduled backup failed');
          this.deps.backups.markPolicyRun(policy.id, nextCronRun(policy.cron, new Date(now)).toISOString());
        }
      }
      for (const job of this.deps.jobs.listJobs()) {
        if (!job.enabled) continue;
        if (job.nextRunAt && Date.parse(job.nextRunAt) > now) continue;
        await this.runJob(job.id, 'schedule').catch((error) => {
          this.deps.logger.error({ err: error, jobId: job.id }, 'scheduled job failed');
        });
      }
    } finally {
      this.running = false;
    }
  }
}

function safeName(volume: string): string {
  return volume.replaceAll(/[^A-Za-z0-9_.-]/g, '_');
}

function isSymlink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function directorySize(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += directorySize(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

/** Copy a tree, hardlinking files that are byte-identical to the previous snapshot. */
async function copyTree(source: string, target: string, previousDir: string | undefined): Promise<void> {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      await copyTree(from, to, previousDir ? path.join(previousDir, entry.name) : undefined);
    } else if (entry.isFile()) {
      const prev = previousDir ? path.join(previousDir, entry.name) : undefined;
      if (prev && fs.existsSync(prev) && sameFile(from, prev)) {
        fs.linkSync(prev, to);
      } else {
        fs.copyFileSync(from, to);
      }
    }
  }
}

function hardlinkIdentical(previousDir: string, targetDir: string): void {
  const walk = (prev: string, next: string) => {
    if (!fs.existsSync(next)) return;
    for (const entry of fs.readdirSync(next, { withFileTypes: true })) {
      const nextPath = path.join(next, entry.name);
      const prevPath = path.join(prev, entry.name);
      if (entry.isDirectory()) {
        walk(prevPath, nextPath);
      } else if (entry.isFile() && fs.existsSync(prevPath) && sameFile(nextPath, prevPath)) {
        try {
          fs.unlinkSync(nextPath);
          fs.linkSync(prevPath, nextPath);
        } catch {
          // keep the copied file if hardlinking fails
        }
      }
    }
  };
  walk(previousDir, targetDir);
}

function sameFile(a: string, b: string): boolean {
  try {
    const statA = fs.statSync(a);
    const statB = fs.statSync(b);
    if (statA.size !== statB.size) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

function runCommand(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${command} ${args[0]} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} exited ${code}: ${stderr.trim().slice(-400)}`));
    });
  });
}
