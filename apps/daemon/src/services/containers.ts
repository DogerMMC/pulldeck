import fs from 'node:fs';
import path from 'node:path';
import type {
  ContainerDetail,
  ContainerStats,
  ContainerSummary,
  ImageSummary,
  LogEntry,
  LogSearchQuery,
} from '@pulldeck/shared';
import type { Logger } from 'pino';
import type { Database } from '../db/database.js';
import type { DockerRuntime } from '../docker/types.js';
import type { EventBus } from '../lib/events.js';
import { conflict, notFound } from '../lib/errors.js';
import { nowIso } from '../lib/ids.js';
import type { AuditService } from './audit.js';

export interface ContainerServiceDeps {
  logger: Logger;
  db: Database;
  docker: DockerRuntime;
  bus: EventBus;
  audit: AuditService;
  dataDir: string;
}

/**
 * Container + image operations and the container log history pipeline:
 * every followed container log line is appended to `container_logs` (7-day retention)
 * and indexed by SQLite FTS5 (trigram) for the web log search page.
 */
export class ContainerService {
  private readonly followers = new Map<string, () => void>();
  private logWriteQueue: Array<{ ts: string; containerId: string; stream: string; message: string }> = [];
  private flushTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ContainerServiceDeps) {}

  // ---------------------------------------------------------------- containers

  async list(options: { all?: boolean; search?: string; appId?: string } = {}): Promise<ContainerSummary[]> {
    const containers = await this.deps.docker.listContainers({ all: options.all ?? true });
    let filtered = containers;
    if (options.search) {
      const needle = options.search.toLowerCase();
      filtered = filtered.filter(
        (container) => container.name.toLowerCase().includes(needle) || container.image.toLowerCase().includes(needle),
      );
    }
    if (options.appId) filtered = filtered.filter((container) => container.appId === options.appId);
    return filtered;
  }

  async get(id: string): Promise<ContainerDetail> {
    const detail = await this.deps.docker.getContainer(id);
    if (!detail) throw notFound('container', id);
    return detail;
  }

  async start(id: string, actor: string): Promise<void> {
    await this.deps.docker.startContainer(id);
    this.audit(actor, 'container.start', id);
    this.ensureLogFollower(id);
  }

  async stop(id: string, actor: string): Promise<void> {
    await this.deps.docker.stopContainer(id);
    this.audit(actor, 'container.stop', id);
  }

  async restart(id: string, actor: string): Promise<void> {
    await this.deps.docker.restartContainer(id);
    this.audit(actor, 'container.restart', id);
  }

  async remove(id: string, force: boolean, actor: string): Promise<void> {
    this.stopFollowing(id);
    await this.deps.docker.removeContainer(id, { force });
    this.audit(actor, 'container.remove', id);
  }

  private audit(actor: string, action: string, target: string): void {
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action,
      target: `container:${target}`,
      method: 'POST',
      path: `/api/v1/containers/${target}/${action.split('.')[1]}`,
    });
  }

  async logs(id: string, options: { tail?: number; since?: string } = {}): Promise<LogEntry[]> {
    const entries = await this.deps.docker.logs(id, options);
    // Backfill history (dedupe happens naturally because the FTS table is append-only).
    return entries;
  }

  async stats(id: string): Promise<ContainerStats> {
    return this.deps.docker.stats(id);
  }

  // ---------------------------------------------------------------- log history + live fan-out

  /** Start following a container's logs: fan out to WS + persist for search. */
  ensureLogFollower(containerId: string): () => void {
    const existing = this.followers.get(containerId);
    if (existing) return existing;
    const unfollow = this.deps.docker.followLogs(containerId, (entry) => {
      this.deps.bus.emitLog(entry);
      this.enqueueLog(entry);
    });
    this.followers.set(containerId, unfollow);
    return unfollow;
  }

  stopFollowing(containerId: string): void {
    const unfollow = this.followers.get(containerId);
    if (unfollow) {
      unfollow();
      this.followers.delete(containerId);
    }
  }

  /** Start followers for all currently running containers (called on daemon boot). */
  async startAllFollowers(): Promise<void> {
    try {
      for (const container of await this.deps.docker.listContainers({ all: false })) {
        this.ensureLogFollower(container.id);
      }
    } catch (error) {
      this.deps.logger.warn({ err: error }, 'could not start container log followers');
    }
  }

  private enqueueLog(entry: LogEntry): void {
    if (!entry.containerId) return;
    const appId = entry.containerId;
    this.logWriteQueue.push({
      ts: entry.ts,
      containerId: entry.containerId,
      stream: entry.stream,
      message: entry.message,
    });
    void appId;
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        this.flushLogs();
      }, 250);
      this.flushTimer.unref?.();
    }
  }

  private flushLogs(): void {
    if (this.logWriteQueue.length === 0) return;
    const batch = this.logWriteQueue;
    this.logWriteQueue = [];
    try {
      this.deps.db.transaction(() => {
        for (const row of batch) {
          this.deps.db.run(
            'INSERT INTO container_logs (ts, container_id, stream, message) VALUES (?, ?, ?, ?)',
            row.ts,
            row.containerId,
            row.stream,
            row.message,
          );
        }
      });
    } catch (error) {
      this.deps.logger.warn({ err: error }, 'failed to persist container logs');
    }
  }

  /** Insert history rows directly (used when logs are fetched via REST). */
  persistLogs(containerId: string, entries: LogEntry[]): void {
    for (const entry of entries) {
      this.enqueueLog({ ...entry, containerId });
    }
  }

  /** FTS5 search over the container log history (trigram tokenizer → substring search). */
  searchLogs(query: LogSearchQuery): Array<LogEntry & { id: number }> {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    const useFts = query.q.trim().length >= 3;
    if (useFts) {
      conditions.push('container_logs_fts MATCH ?');
      params.push(`"${query.q.replaceAll('"', '""')}"`);
    } else {
      conditions.push('c.message LIKE ?');
      params.push(`%${query.q}%`);
    }
    if (query.containerId) {
      conditions.push('c.container_id = ?');
      params.push(query.containerId);
    }
    if (query.appId) {
      conditions.push(`c.container_id IN (SELECT id FROM container_logs WHERE app_id = ?)`);
      params.push(query.appId);
    }
    if (query.from) {
      conditions.push('c.ts >= ?');
      params.push(query.from);
    }
    if (query.to) {
      conditions.push('c.ts <= ?');
      params.push(query.to);
    }
    params.push(query.limit ?? 200);
    const sql = useFts
      ? `SELECT c.id AS id, c.ts AS ts, c.container_id AS container_id, c.stream AS stream, c.message AS message
         FROM container_logs_fts f JOIN container_logs c ON c.id = f.rowid
         WHERE ${conditions.join(' AND ')} ORDER BY c.id DESC LIMIT ?`
      : `SELECT c.id AS id, c.ts AS ts, c.container_id AS container_id, c.stream AS stream, c.message AS message
         FROM container_logs c WHERE ${conditions.join(' AND ')} ORDER BY c.id DESC LIMIT ?`;
    return this.deps.db
      .all<{ id: number; ts: string; container_id: string; stream: string; message: string }>(sql, ...params)
      .map((row) => ({
        id: row.id,
        ts: row.ts,
        stream: row.stream as LogEntry['stream'],
        message: row.message,
        containerId: row.container_id,
      }));
  }

  /** Retention: delete container_logs older than cutoff; FTS rows follow via trigger. */
  pruneLogs(cutoffIso: string): number {
    const result = this.deps.db.run('DELETE FROM container_logs WHERE ts < ?', cutoffIso);
    return result.changes;
  }

  // ---------------------------------------------------------------- images

  async listImages(): Promise<ImageSummary[]> {
    return this.deps.docker.listImages();
  }

  async pullImage(reference: string, actor: string): Promise<{ digest: string }> {
    const result = await this.deps.docker.pullImage(reference);
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action: 'image.pull',
      target: `image:${reference}`,
      method: 'POST',
      path: '/api/v1/images/pull',
      details: { digest: result.digest },
    });
    return result;
  }

  async removeImage(id: string, actor: string): Promise<void> {
    await this.deps.docker.removeImage(id);
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action: 'image.remove',
      target: `image:${id}`,
      method: 'DELETE',
      path: `/api/v1/images/${encodeURIComponent(id)}`,
    });
  }

  // ---------------------------------------------------------------- exec

  async openExec(id: string, command: string, cols: number, rows: number) {
    const detail = await this.deps.docker.getContainer(id);
    if (!detail) throw notFound('container', id);
    if (detail.state !== 'running') throw conflict(`container ${detail.name} is not running`);
    return this.deps.docker.openExec(id, command, cols, rows);
  }

  // ---------------------------------------------------------------- misc

  resolveBindPaths(appVolumes: Array<{ source: string; target: string }>): Array<{ source: string; target: string }> {
    return appVolumes.map((volume) => ({
      ...volume,
      source: path.isAbsolute(volume.source) ? volume.source : path.join(this.deps.dataDir, 'volumes', volume.source),
    }));
  }

  ensureDataDir(sub: string): string {
    const dir = path.join(this.deps.dataDir, sub);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  now(): string {
    return nowIso();
  }
}
