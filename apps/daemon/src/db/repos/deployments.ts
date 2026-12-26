import type { Deployment, DeployState, DeployTrigger, DeploymentLogEntry, LogLevel } from '@pulldeck/shared';
import { ACTIVE_DEPLOY_STATES, TERMINAL_DEPLOY_STATES } from '@pulldeck/shared';
import { nowIso } from '../../lib/ids.js';
import { type Database, type Row } from '../database.js';

interface DeploymentRow extends Row {
  id: string;
  app_id: string;
  app_name: string;
  environment: string;
  state: string;
  trigger: string;
  triggered_by: string;
  branch: string | null;
  commit_sha: string | null;
  commit_message: string | null;
  image_ref: string | null;
  digest: string | null;
  host_port: number | null;
  url: string | null;
  message: string | null;
  previous_deployment_id: string | null;
  config_version: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
}

interface LogRow extends Row {
  ts: string;
  level: string;
  message: string;
}

function toDeployment(row: DeploymentRow): Deployment {
  const dep: Deployment = {
    id: row.id,
    appId: row.app_id,
    appName: row.app_name,
    environment: row.environment,
    state: row.state as DeployState,
    trigger: row.trigger as DeployTrigger,
    triggeredBy: row.triggered_by,
    startedAt: row.started_at,
  };
  if (row.branch) dep.branch = row.branch;
  if (row.commit_sha) dep.commit = row.commit_sha;
  if (row.commit_message) dep.commitMessage = row.commit_message;
  if (row.image_ref) dep.imageRef = row.image_ref;
  if (row.digest) dep.digest = row.digest;
  if (row.host_port !== null) dep.hostPort = row.host_port;
  if (row.url) dep.url = row.url;
  if (row.message) dep.message = row.message;
  if (row.previous_deployment_id) dep.previousDeploymentId = row.previous_deployment_id;
  if (row.config_version) dep.configVersion = row.config_version;
  if (row.finished_at) dep.finishedAt = row.finished_at;
  if (row.duration_ms !== null) dep.durationMs = row.duration_ms;
  return dep;
}

export class DeploymentRepository {
  constructor(private readonly db: Database) {}

  create(dep: Deployment): Deployment {
    this.db.run(
      `INSERT INTO deployments (id, app_id, app_name, environment, state, trigger, triggered_by, branch,
        commit_sha, commit_message, image_ref, digest, host_port, url, message, previous_deployment_id,
        config_version, started_at, finished_at, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      dep.id,
      dep.appId,
      dep.appName,
      dep.environment,
      dep.state,
      dep.trigger,
      dep.triggeredBy,
      dep.branch ?? null,
      dep.commit ?? null,
      dep.commitMessage ?? null,
      dep.imageRef ?? null,
      dep.digest ?? null,
      dep.hostPort ?? null,
      dep.url ?? null,
      dep.message ?? null,
      dep.previousDeploymentId ?? null,
      dep.configVersion ?? null,
      dep.startedAt,
      dep.finishedAt ?? null,
      dep.durationMs ?? null,
    );
    return this.findById(dep.id)!;
  }

  findById(id: string): Deployment | undefined {
    const row = this.db.get<DeploymentRow>('SELECT * FROM deployments WHERE id = ?', id);
    return row ? toDeployment(row) : undefined;
  }

  list(options: { appId?: string; state?: DeployState; limit?: number } = {}): Deployment[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.appId) {
      where.push('app_id = ?');
      params.push(options.appId);
    }
    if (options.state) {
      where.push('state = ?');
      params.push(options.state);
    }
    const sql = `SELECT * FROM deployments ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY started_at DESC, rowid DESC LIMIT ?`;
    params.push(options.limit ?? 50);
    return this.db.all<DeploymentRow>(sql, ...params).map(toDeployment);
  }

  latestForApp(appId: string): Deployment | undefined {
    const row = this.db.get<DeploymentRow>(
      'SELECT * FROM deployments WHERE app_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1',
      appId,
    );
    return row ? toDeployment(row) : undefined;
  }

  lastSuccessfulForApp(appId: string, excludeId?: string): Deployment | undefined {
    const row = excludeId
      ? this.db.get<DeploymentRow>(
          `SELECT * FROM deployments WHERE app_id = ? AND state = 'success' AND id != ?
           ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
          appId,
          excludeId,
        )
      : this.db.get<DeploymentRow>(
          `SELECT * FROM deployments WHERE app_id = ? AND state = 'success'
           ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
          appId,
        );
    return row ? toDeployment(row) : undefined;
  }

  lastSuccessfulDigest(appId: string): string | undefined {
    const row = this.db.get<{ digest: string | null }>(
      `SELECT digest FROM deployments WHERE app_id = ? AND state = 'success' AND digest IS NOT NULL
       ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
      appId,
    );
    return row?.digest ?? undefined;
  }

  /** Deployments that were in flight when the daemon stopped. */
  listInFlight(): Deployment[] {
    const placeholders = ACTIVE_DEPLOY_STATES.map(() => '?').join(',');
    return this.db
      .all<DeploymentRow>(
        `SELECT * FROM deployments WHERE state IN (${placeholders}) ORDER BY started_at ASC`,
        ...ACTIVE_DEPLOY_STATES,
      )
      .map(toDeployment);
  }

  update(id: string, patch: Partial<Deployment>): Deployment | undefined {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    const map: Array<[keyof Deployment, string]> = [
      ['state', 'state'],
      ['commit', 'commit_sha'],
      ['commitMessage', 'commit_message'],
      ['imageRef', 'image_ref'],
      ['digest', 'digest'],
      ['hostPort', 'host_port'],
      ['url', 'url'],
      ['message', 'message'],
      ['branch', 'branch'],
      ['configVersion', 'config_version'],
      ['finishedAt', 'finished_at'],
      ['durationMs', 'duration_ms'],
      ['appName', 'app_name'],
    ];
    for (const [key, column] of map) {
      if (patch[key] !== undefined) {
        sets.push(`${column} = ?`);
        params.push(patch[key] as string | number | null);
      }
    }
    if (sets.length === 0) return this.findById(id);
    params.push(id);
    this.db.run(`UPDATE deployments SET ${sets.join(', ')} WHERE id = ?`, ...params);
    return this.findById(id);
  }

  transition(id: string, state: DeployState, message?: string): Deployment | undefined {
    const finished = TERMINAL_DEPLOY_STATES.includes(state);
    const ts = nowIso();
    const current = this.findById(id);
    if (!current) return undefined;
    const durationMs = finished ? Date.parse(ts) - Date.parse(current.startedAt) : undefined;
    const sets = ['state = ?', 'message = ?'];
    const params: Array<string | number | null> = [state, message ?? current.message ?? null];
    if (finished) {
      sets.push('finished_at = ?');
      params.push(ts);
      if (durationMs !== undefined) {
        sets.push('duration_ms = ?');
        params.push(durationMs);
      }
    }
    params.push(id);
    this.db.run(`UPDATE deployments SET ${sets.join(', ')} WHERE id = ?`, ...params);
    return this.findById(id);
  }

  appendLog(deploymentId: string, entry: DeploymentLogEntry): void {
    this.db.run(
      'INSERT INTO deployment_logs (deployment_id, ts, level, message) VALUES (?, ?, ?, ?)',
      deploymentId,
      entry.ts,
      entry.level,
      entry.message,
    );
  }

  logs(deploymentId: string): DeploymentLogEntry[] {
    return this.db
      .all<LogRow>(
        'SELECT ts, level, message FROM deployment_logs WHERE deployment_id = ? ORDER BY id ASC',
        deploymentId,
      )
      .map((row) => ({ ts: row.ts, level: row.level as LogLevel, message: row.message }));
  }

  /** Keep logs bounded: only the most recent N deployments retain their full log. */
  pruneLogs(keepDeployments = 200): number {
    const rows = this.db.all<{ id: string }>(
      'SELECT id FROM deployments ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET ?',
      keepDeployments,
    );
    let deleted = 0;
    for (const row of rows) {
      deleted += this.db.run('DELETE FROM deployment_logs WHERE deployment_id = ?', row.id).changes;
    }
    return deleted;
  }
}
