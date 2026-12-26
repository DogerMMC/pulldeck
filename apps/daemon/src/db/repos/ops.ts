import type {
  AlertEvent,
  AlertRule,
  AlertRuleInput,
  AuditEntry,
  BackupPolicy,
  BackupPolicyInput,
  CaddySettings,
  DiskCleanupRun,
  DaemonSettings,
  DiskCleanupTask,
  VolumeBackup,
  JobRun,
  LogEntry,
  NotificationChannel,
  ProxyRoute,
  ScheduledJob,
} from '@pulldeck/shared';
import { nowIso, newId } from '../../lib/ids.js';
import { parseJson, toBool, toIntBool, type Database, type Row } from '../database.js';

// ------------------------------ metrics ------------------------------

export class MetricsRepository {
  constructor(private readonly db: Database) {}

  insertHost(ts: number, data: string): void {
    this.db.run('INSERT OR REPLACE INTO metrics_host (ts, data) VALUES (?, ?)', ts, data);
  }

  insertContainer(ts: number, containerId: string, data: string): void {
    this.db.run(
      'INSERT OR REPLACE INTO metrics_container (ts, container_id, data) VALUES (?, ?, ?)',
      ts,
      containerId,
      data,
    );
  }

  hostRange(table: 'metrics_host' | 'metrics_host_5m' | 'metrics_host_1h', fromTs: number, toTs: number): Array<{ ts: number; data: string }> {
    return this.db.all<{ ts: number; data: string }>(
      `SELECT ts, data FROM ${table} WHERE ts >= ? AND ts <= ? ORDER BY ts ASC`,
      fromTs,
      toTs,
    );
  }

  containerRange(
    table: 'metrics_container' | 'metrics_container_5m' | 'metrics_container_1h',
    containerId: string,
    fromTs: number,
    toTs: number,
  ): Array<{ ts: number; data: string }> {
    return this.db.all<{ ts: number; data: string }>(
      `SELECT ts, data FROM ${table} WHERE container_id = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC`,
      containerId,
      fromTs,
      toTs,
    );
  }

  latestHost(): { ts: number; data: string } | undefined {
    return this.db.get<{ ts: number; data: string }>('SELECT ts, data FROM metrics_host ORDER BY ts DESC LIMIT 1');
  }

  latestContainer(containerId: string): { ts: number; data: string } | undefined {
    return this.db.get<{ ts: number; data: string }>(
      'SELECT ts, data FROM metrics_container WHERE container_id = ? ORDER BY ts DESC LIMIT 1',
      containerId,
    );
  }

  /** Raw rows older than cutoff (to be folded into 5m buckets then deleted). */
  rawHostBefore(cutoff: number): Array<{ ts: number; data: string }> {
    return this.db.all<{ ts: number; data: string }>(
      'SELECT ts, data FROM metrics_host WHERE ts < ? ORDER BY ts ASC',
      cutoff,
    );
  }

  rawContainerBefore(cutoff: number): Array<{ ts: number; container_id: string; data: string }> {
    return this.db.all<{ ts: number; container_id: string; data: string }>(
      'SELECT ts, container_id, data FROM metrics_container WHERE ts < ? ORDER BY ts ASC',
      cutoff,
    );
  }

  fiveMinHostBefore(cutoff: number): Array<{ ts: number; data: string }> {
    return this.db.all<{ ts: number; data: string }>(
      'SELECT ts, data FROM metrics_host_5m WHERE ts < ? ORDER BY ts ASC',
      cutoff,
    );
  }

  fiveMinContainerBefore(cutoff: number): Array<{ ts: number; container_id: string; data: string }> {
    return this.db.all<{ ts: number; container_id: string; data: string }>(
      'SELECT ts, container_id, data FROM metrics_container_5m WHERE ts < ? ORDER BY ts ASC',
      cutoff,
    );
  }

  insertHostBucket(table: 'metrics_host_5m' | 'metrics_host_1h', ts: number, data: string): void {
    this.db.run(`INSERT OR REPLACE INTO ${table} (ts, data) VALUES (?, ?)`, ts, data);
  }

  insertContainerBucket(
    table: 'metrics_container_5m' | 'metrics_container_1h',
    ts: number,
    containerId: string,
    data: string,
  ): void {
    this.db.run(
      `INSERT OR REPLACE INTO ${table} (ts, container_id, data) VALUES (?, ?, ?)`,
      ts,
      containerId,
      data,
    );
  }

  deleteHostRawBefore(cutoff: number): number {
    return this.db.run('DELETE FROM metrics_host WHERE ts < ?', cutoff).changes;
  }

  deleteContainerRawBefore(cutoff: number): number {
    return this.db.run('DELETE FROM metrics_container WHERE ts < ?', cutoff).changes;
  }

  deleteHostBucketBefore(table: 'metrics_host_5m' | 'metrics_host_1h', cutoff: number): number {
    return this.db.run(`DELETE FROM ${table} WHERE ts < ?`, cutoff).changes;
  }

  deleteContainerBucketBefore(table: 'metrics_container_5m' | 'metrics_container_1h', cutoff: number): number {
    return this.db.run(`DELETE FROM ${table} WHERE ts < ?`, cutoff).changes;
  }
}

// ------------------------------ alerts ------------------------------

interface RuleRow extends Row {
  id: string;
  name: string;
  metric: string;
  comparator: string;
  threshold: number;
  duration_seconds: number;
  severity: string;
  enabled: number;
  channels: string;
  target: string;
  silence_seconds: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

function toRule(row: RuleRow): AlertRule {
  const rule: AlertRule = {
    id: row.id,
    name: row.name,
    metric: row.metric as AlertRule['metric'],
    comparator: row.comparator as AlertRule['comparator'],
    threshold: row.threshold,
    durationSeconds: row.duration_seconds,
    severity: row.severity as AlertRule['severity'],
    enabled: toBool(row.enabled),
    channels: parseJson<string[]>(row.channels, []),
    target: parseJson<AlertRule['target']>(row.target, {}),
    silenceSeconds: row.silence_seconds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.notes) rule.notes = row.notes;
  return rule;
}

interface AlertEventRow extends Row {
  id: string;
  rule_id: string;
  rule_name: string;
  metric: string;
  severity: string;
  status: string;
  value: number;
  threshold: number;
  message: string;
  dedupe_key: string;
  fired_at: string;
  resolved_at: string | null;
  notified_at: string | null;
  notification_status: string;
}

function toAlertEvent(row: AlertEventRow): AlertEvent {
  const event: AlertEvent = {
    id: row.id,
    ruleId: row.rule_id,
    ruleName: row.rule_name,
    metric: row.metric as AlertEvent['metric'],
    severity: row.severity as AlertEvent['severity'],
    status: row.status as AlertEvent['status'],
    value: row.value,
    threshold: row.threshold,
    message: row.message,
    dedupeKey: row.dedupe_key,
    firedAt: row.fired_at,
    notificationStatus: row.notification_status as AlertEvent['notificationStatus'],
  };
  if (row.resolved_at) event.resolvedAt = row.resolved_at;
  if (row.notified_at) event.notifiedAt = row.notified_at;
  return event;
}

export class AlertRepository {
  constructor(private readonly db: Database) {}

  listRules(): AlertRule[] {
    return this.db.all<RuleRow>('SELECT * FROM alert_rules ORDER BY name COLLATE NOCASE ASC').map(toRule);
  }

  findRule(id: string): AlertRule | undefined {
    const row = this.db.get<RuleRow>('SELECT * FROM alert_rules WHERE id = ?', id);
    return row ? toRule(row) : undefined;
  }

  createRule(input: AlertRuleInput): AlertRule {
    const id = newId('rule');
    const ts = nowIso();
    this.db.run(
      `INSERT INTO alert_rules (id, name, metric, comparator, threshold, duration_seconds, severity, enabled, channels, target, silence_seconds, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.metric,
      input.comparator,
      input.threshold,
      input.durationSeconds,
      input.severity,
      toIntBool(input.enabled),
      JSON.stringify(input.channels),
      JSON.stringify(input.target),
      input.silenceSeconds,
      input.notes ?? null,
      ts,
      ts,
    );
    return this.findRule(id)!;
  }

  updateRule(id: string, input: AlertRuleInput): AlertRule | undefined {
    const ts = nowIso();
    this.db.run(
      `UPDATE alert_rules SET name = ?, metric = ?, comparator = ?, threshold = ?, duration_seconds = ?,
        severity = ?, enabled = ?, channels = ?, target = ?, silence_seconds = ?, notes = ?, updated_at = ?
       WHERE id = ?`,
      input.name,
      input.metric,
      input.comparator,
      input.threshold,
      input.durationSeconds,
      input.severity,
      toIntBool(input.enabled),
      JSON.stringify(input.channels),
      JSON.stringify(input.target),
      input.silenceSeconds,
      input.notes ?? null,
      ts,
      id,
    );
    return this.findRule(id);
  }

  deleteRule(id: string): boolean {
    return this.db.run('DELETE FROM alert_rules WHERE id = ?', id).changes > 0;
  }

  createEvent(input: {
    ruleId: string;
    ruleName: string;
    metric: string;
    severity: string;
    value: number;
    threshold: number;
    message: string;
    dedupeKey: string;
  }): AlertEvent {
    const id = newId('alrt');
    this.db.run(
      `INSERT INTO alert_events (id, rule_id, rule_name, metric, severity, status, value, threshold, message, dedupe_key, fired_at, notification_status)
       VALUES (?, ?, ?, ?, ?, 'firing', ?, ?, ?, ?, ?, 'pending')`,
      id,
      input.ruleId,
      input.ruleName,
      input.metric,
      input.severity,
      input.value,
      input.threshold,
      input.message,
      input.dedupeKey,
      nowIso(),
    );
    return this.findEvent(id)!;
  }

  findEvent(id: string): AlertEvent | undefined {
    const row = this.db.get<AlertEventRow>('SELECT * FROM alert_events WHERE id = ?', id);
    return row ? toAlertEvent(row) : undefined;
  }

  findFiringByDedupe(dedupeKey: string): AlertEvent | undefined {
    const row = this.db.get<AlertEventRow>(
      `SELECT * FROM alert_events WHERE dedupe_key = ? AND status = 'firing' ORDER BY fired_at DESC LIMIT 1`,
      dedupeKey,
    );
    return row ? toAlertEvent(row) : undefined;
  }

  lastNotifiedByDedupe(dedupeKey: string): string | undefined {
    const row = this.db.get<{ notified_at: string | null }>(
      `SELECT notified_at FROM alert_events WHERE dedupe_key = ? AND notified_at IS NOT NULL ORDER BY fired_at DESC LIMIT 1`,
      dedupeKey,
    );
    return row?.notified_at ?? undefined;
  }

  listEvents(options: { status?: string; ruleId?: string; limit?: number } = {}): AlertEvent[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.status) {
      where.push('status = ?');
      params.push(options.status);
    }
    if (options.ruleId) {
      where.push('rule_id = ?');
      params.push(options.ruleId);
    }
    params.push(options.limit ?? 100);
    return this.db
      .all<AlertEventRow>(
        `SELECT * FROM alert_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY fired_at DESC LIMIT ?`,
        ...params,
      )
      .map(toAlertEvent);
  }

  resolveEvent(id: string): AlertEvent | undefined {
    this.db.run(
      `UPDATE alert_events SET status = 'resolved', resolved_at = ? WHERE id = ? AND status = 'firing'`,
      nowIso(),
      id,
    );
    return this.findEvent(id);
  }

  markNotified(id: string, status: 'sent' | 'failed' | 'skipped'): void {
    this.db.run(
      'UPDATE alert_events SET notified_at = ?, notification_status = ? WHERE id = ?',
      nowIso(),
      status,
      id,
    );
  }

  setNotificationStatus(id: string, status: 'pending' | 'sent' | 'failed' | 'skipped'): void {
    this.db.run('UPDATE alert_events SET notification_status = ? WHERE id = ?', status, id);
  }

  // ---- channels ----

  private toChannel(row: Row): NotificationChannel {
    const channel: NotificationChannel = {
      id: row.id as string,
      name: row.name as string,
      type: row.type as NotificationChannel['type'],
      enabled: toBool(row.enabled),
      config: parseJson<Record<string, unknown>>(row.config, {}),
      hasSecrets: false,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
    if (row.last_test_at) channel.lastTestAt = row.last_test_at as string;
    if (row.last_test_status) channel.lastTestStatus = row.last_test_status as NotificationChannel['lastTestStatus'];
    return channel;
  }

  listChannels(): NotificationChannel[] {
    return this.db
      .all<Row>('SELECT * FROM notification_channels ORDER BY name COLLATE NOCASE ASC')
      .map((row) => this.toChannel(row));
  }

  findChannel(id: string): NotificationChannel | undefined {
    const row = this.db.get<Row>('SELECT * FROM notification_channels WHERE id = ?', id);
    return row ? this.toChannel(row) : undefined;
  }

  createChannel(input: { name: string; type: string; enabled: boolean; config: string }): NotificationChannel {
    const id = newId('ch');
    const ts = nowIso();
    this.db.run(
      'INSERT INTO notification_channels (id, name, type, enabled, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      input.name,
      input.type,
      toIntBool(input.enabled),
      input.config,
      ts,
      ts,
    );
    return this.findChannel(id)!;
  }

  updateChannel(id: string, input: { name: string; type: string; enabled: boolean; config: string }): NotificationChannel | undefined {
    this.db.run(
      'UPDATE notification_channels SET name = ?, type = ?, enabled = ?, config = ?, updated_at = ? WHERE id = ?',
      input.name,
      input.type,
      toIntBool(input.enabled),
      input.config,
      nowIso(),
      id,
    );
    return this.findChannel(id);
  }

  recordChannelTest(id: string, status: 'sent' | 'failed'): void {
    this.db.run(
      'UPDATE notification_channels SET last_test_at = ?, last_test_status = ? WHERE id = ?',
      nowIso(),
      status,
      id,
    );
  }

  deleteChannel(id: string): boolean {
    return this.db.run('DELETE FROM notification_channels WHERE id = ?', id).changes > 0;
  }
}

// ------------------------------ audit ------------------------------

export class AuditRepository {
  constructor(private readonly db: Database) {}

  insert(entry: AuditEntry): void {
    this.db.run(
      `INSERT INTO audit_logs (id, ts, actor, actor_type, action, target, method, path, status_code, ip, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.id,
      entry.ts,
      entry.actor,
      entry.actorType,
      entry.action,
      entry.target ?? null,
      entry.method,
      entry.path,
      entry.statusCode ?? null,
      entry.ip ?? null,
      entry.details ? JSON.stringify(entry.details) : null,
    );
  }

  list(options: { actor?: string; action?: string; from?: string; to?: string; limit?: number } = {}): AuditEntry[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.actor) {
      where.push('actor = ?');
      params.push(options.actor);
    }
    if (options.action) {
      where.push('action LIKE ?');
      params.push(`${options.action}%`);
    }
    if (options.from) {
      where.push('ts >= ?');
      params.push(options.from);
    }
    if (options.to) {
      where.push('ts <= ?');
      params.push(options.to);
    }
    params.push(options.limit ?? 200);
    return this.db
      .all<Row>(
        `SELECT * FROM audit_logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ts DESC, rowid DESC LIMIT ?`,
        ...params,
      )
      .map((row) => {
        const entry: AuditEntry = {
          id: row.id as string,
          ts: row.ts as string,
          actor: row.actor as string,
          actorType: row.actor_type as AuditEntry['actorType'],
          action: row.action as string,
          method: row.method as string,
          path: row.path as string,
        };
        if (row.target) entry.target = row.target as string;
        if (row.status_code !== null) entry.statusCode = row.status_code as number;
        if (row.ip) entry.ip = row.ip as string;
        if (row.details) entry.details = parseJson<Record<string, unknown>>(row.details, {});
        return entry;
      });
  }
}

// ------------------------------ disk cleanup ------------------------------

interface CleanupTaskRow extends Row {
  id: string;
  name: string;
  cron: string;
  kinds: string;
  keep_versions: number | null;
  enabled: number;
  last_run_at: string | null;
  last_status: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

function toCleanupTask(row: CleanupTaskRow): DiskCleanupTask {
  const task: DiskCleanupTask = {
    id: row.id,
    name: row.name,
    cron: row.cron,
    kinds: parseJson(row.kinds, []),
    enabled: toBool(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.keep_versions !== null) task.keepVersions = row.keep_versions;
  if (row.last_run_at) task.lastRunAt = row.last_run_at;
  if (row.last_status) task.lastStatus = row.last_status as DiskCleanupTask['lastStatus'];
  if (row.next_run_at) task.nextRunAt = row.next_run_at;
  return task;
}

export class CleanupRepository {
  constructor(private readonly db: Database) {}

  listTasks(): DiskCleanupTask[] {
    return this.db
      .all<CleanupTaskRow>('SELECT * FROM cleanup_tasks ORDER BY name COLLATE NOCASE ASC')
      .map(toCleanupTask);
  }

  findTask(id: string): DiskCleanupTask | undefined {
    const row = this.db.get<CleanupTaskRow>('SELECT * FROM cleanup_tasks WHERE id = ?', id);
    return row ? toCleanupTask(row) : undefined;
  }

  createTask(input: {
    name: string;
    cron: string;
    kinds: string[];
    keepVersions?: number;
    enabled: boolean;
    nextRunAt?: string;
  }): DiskCleanupTask {
    const id = newId('cln');
    const ts = nowIso();
    this.db.run(
      `INSERT INTO cleanup_tasks (id, name, cron, kinds, keep_versions, enabled, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.cron,
      JSON.stringify(input.kinds),
      input.keepVersions ?? null,
      toIntBool(input.enabled),
      input.nextRunAt ?? null,
      ts,
      ts,
    );
    return this.findTask(id)!;
  }

  updateTask(
    id: string,
    input: { name: string; cron: string; kinds: string[]; keepVersions?: number; enabled: boolean; nextRunAt?: string },
  ): DiskCleanupTask | undefined {
    this.db.run(
      `UPDATE cleanup_tasks SET name = ?, cron = ?, kinds = ?, keep_versions = ?, enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
      input.name,
      input.cron,
      JSON.stringify(input.kinds),
      input.keepVersions ?? null,
      toIntBool(input.enabled),
      input.nextRunAt ?? null,
      nowIso(),
      id,
    );
    return this.findTask(id);
  }

  markTaskRun(id: string, status: string, nextRunAt?: string): void {
    this.db.run(
      'UPDATE cleanup_tasks SET last_run_at = ?, last_status = ?, next_run_at = ? WHERE id = ?',
      nowIso(),
      status,
      nextRunAt ?? null,
      id,
    );
  }

  deleteTask(id: string): boolean {
    return this.db.run('DELETE FROM cleanup_tasks WHERE id = ?', id).changes > 0;
  }

  createRun(input: { taskId?: string; trigger: string }): DiskCleanupRun {
    const id = newId('run');
    this.db.run(
      `INSERT INTO cleanup_runs (id, task_id, trigger, started_at, status) VALUES (?, ?, ?, ?, 'running')`,
      id,
      input.taskId ?? null,
      input.trigger,
      nowIso(),
    );
    return this.findRun(id)!;
  }

  finishRun(id: string, patch: { status: string; reclaimedBytes: number; actions: unknown; error?: string }): void {
    this.db.run(
      'UPDATE cleanup_runs SET finished_at = ?, status = ?, reclaimed_bytes = ?, actions = ?, error = ? WHERE id = ?',
      nowIso(),
      patch.status,
      patch.reclaimedBytes,
      JSON.stringify(patch.actions),
      patch.error ?? null,
      id,
    );
  }

  findRun(id: string): DiskCleanupRun | undefined {
    const row = this.db.get<Row>('SELECT * FROM cleanup_runs WHERE id = ?', id);
    return row ? this.toRun(row) : undefined;
  }

  listRuns(limit = 50): DiskCleanupRun[] {
    return this.db
      .all<Row>('SELECT * FROM cleanup_runs ORDER BY started_at DESC, rowid DESC LIMIT ?', limit)
      .map((row) => this.toRun(row));
  }

  lastRun(): DiskCleanupRun | undefined {
    return this.listRuns(1)[0];
  }

  private toRun(row: Row): DiskCleanupRun {
    const run: DiskCleanupRun = {
      id: row.id as string,
      trigger: row.trigger as DiskCleanupRun['trigger'],
      startedAt: row.started_at as string,
      status: row.status as DiskCleanupRun['status'],
      reclaimedBytes: row.reclaimed_bytes as number,
      actions: parseJson<DiskCleanupRun['actions']>(row.actions, []),
    };
    if (row.task_id) run.taskId = row.task_id as string;
    if (row.finished_at) run.finishedAt = row.finished_at as string;
    if (row.error) run.error = row.error as string;
    return run;
  }
}

// ------------------------------ backups ------------------------------

export class BackupRepository {
  constructor(private readonly db: Database) {}

  listBackups(options: { volume?: string; limit?: number } = {}): VolumeBackup[] {
    const params: Array<string | number> = [];
    let where = '';
    if (options.volume) {
      where = 'WHERE volume = ?';
      params.push(options.volume);
    }
    params.push(options.limit ?? 100);
    return this.db
      .all<Row>(`SELECT * FROM backups ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`, ...params)
      .map((row) => this.toBackup(row));
  }

  findBackup(id: string): VolumeBackup | undefined {
    const row = this.db.get<Row>('SELECT * FROM backups WHERE id = ?', id);
    return row ? this.toBackup(row) : undefined;
  }

  createBackup(input: {
    id: string;
    volume: string;
    appId?: string;
    appName?: string;
    path: string;
    sizeBytes: number;
    strategy: string;
    status: string;
    createdAt: string;
    message?: string;
  }): void {
    this.db.run(
      `INSERT INTO backups (id, volume, app_id, app_name, path, size_bytes, strategy, status, created_at, message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.volume,
      input.appId ?? null,
      input.appName ?? null,
      input.path,
      input.sizeBytes,
      input.strategy,
      input.status,
      input.createdAt,
      input.message ?? null,
    );
  }

  deleteBackup(id: string): boolean {
    return this.db.run('DELETE FROM backups WHERE id = ?', id).changes > 0;
  }

  private toBackup(row: Row): VolumeBackup {
    const backup: VolumeBackup = {
      id: row.id as string,
      volume: row.volume as string,
      path: row.path as string,
      sizeBytes: row.size_bytes as number,
      strategy: row.strategy as VolumeBackup['strategy'],
      status: row.status as VolumeBackup['status'],
      createdAt: row.created_at as string,
    };
    if (row.app_id) backup.appId = row.app_id as string;
    if (row.app_name) backup.appName = row.app_name as string;
    if (row.expires_at) backup.expiresAt = row.expires_at as string;
    if (row.message) backup.message = row.message as string;
    return backup;
  }

  // policies
  listPolicies(): BackupPolicy[] {
    return this.db.all<Row>('SELECT * FROM backup_policies ORDER BY volume COLLATE NOCASE ASC').map((row) => this.toPolicy(row));
  }

  findPolicy(id: string): BackupPolicy | undefined {
    const row = this.db.get<Row>('SELECT * FROM backup_policies WHERE id = ?', id);
    return row ? this.toPolicy(row) : undefined;
  }

  createPolicy(input: BackupPolicyInput & { nextRunAt?: string }): BackupPolicy {
    const id = newId('bkp');
    const ts = nowIso();
    this.db.run(
      `INSERT INTO backup_policies (id, volume, app_id, cron, keep, enabled, remote, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.volume,
      input.appId ?? null,
      input.cron,
      input.keep,
      toIntBool(input.enabled),
      input.remote ? JSON.stringify(input.remote) : null,
      input.nextRunAt ?? null,
      ts,
      ts,
    );
    return this.findPolicy(id)!;
  }

  updatePolicy(id: string, input: BackupPolicyInput & { nextRunAt?: string }): BackupPolicy | undefined {
    this.db.run(
      `UPDATE backup_policies SET volume = ?, app_id = ?, cron = ?, keep = ?, enabled = ?, remote = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
      input.volume,
      input.appId ?? null,
      input.cron,
      input.keep,
      toIntBool(input.enabled),
      input.remote ? JSON.stringify(input.remote) : null,
      input.nextRunAt ?? null,
      nowIso(),
      id,
    );
    return this.findPolicy(id);
  }

  markPolicyRun(id: string, nextRunAt?: string): void {
    this.db.run('UPDATE backup_policies SET last_run_at = ?, next_run_at = ? WHERE id = ?', nowIso(), nextRunAt ?? null, id);
  }

  deletePolicy(id: string): boolean {
    return this.db.run('DELETE FROM backup_policies WHERE id = ?', id).changes > 0;
  }

  private toPolicy(row: Row): BackupPolicy {
    const policy: BackupPolicy = {
      id: row.id as string,
      volume: row.volume as string,
      cron: row.cron as string,
      keep: row.keep as number,
      enabled: toBool(row.enabled),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
    if (row.app_id) policy.appId = row.app_id as string;
    if (row.remote) policy.remote = parseJson(row.remote, undefined);
    if (row.last_run_at) policy.lastRunAt = row.last_run_at as string;
    if (row.next_run_at) policy.nextRunAt = row.next_run_at as string;
    return policy;
  }
}

// ------------------------------ scheduled jobs ------------------------------

export class JobRepository {
  constructor(private readonly db: Database) {}

  listJobs(): ScheduledJob[] {
    return this.db.all<Row>('SELECT * FROM scheduled_jobs ORDER BY name COLLATE NOCASE ASC').map((row) => this.toJob(row));
  }

  findJob(id: string): ScheduledJob | undefined {
    const row = this.db.get<Row>('SELECT * FROM scheduled_jobs WHERE id = ?', id);
    return row ? this.toJob(row) : undefined;
  }

  createJob(input: { name: string; kind: string; cron: string; enabled: boolean; payload: string; nextRunAt?: string }): ScheduledJob {
    const id = newId('job');
    const ts = nowIso();
    this.db.run(
      `INSERT INTO scheduled_jobs (id, name, kind, cron, enabled, payload, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.kind,
      input.cron,
      toIntBool(input.enabled),
      input.payload,
      input.nextRunAt ?? null,
      ts,
      ts,
    );
    return this.findJob(id)!;
  }

  updateJob(id: string, input: { name: string; kind: string; cron: string; enabled: boolean; payload: string; nextRunAt?: string }): ScheduledJob | undefined {
    this.db.run(
      `UPDATE scheduled_jobs SET name = ?, kind = ?, cron = ?, enabled = ?, payload = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
      input.name,
      input.kind,
      input.cron,
      toIntBool(input.enabled),
      input.payload,
      input.nextRunAt ?? null,
      nowIso(),
      id,
    );
    return this.findJob(id);
  }

  markJobRun(id: string, status: string, error: string | undefined, nextRunAt?: string): void {
    this.db.run(
      'UPDATE scheduled_jobs SET last_run_at = ?, last_status = ?, last_error = ?, next_run_at = ? WHERE id = ?',
      nowIso(),
      status,
      error ?? null,
      nextRunAt ?? null,
      id,
    );
  }

  deleteJob(id: string): boolean {
    return this.db.run('DELETE FROM scheduled_jobs WHERE id = ?', id).changes > 0;
  }

  createRun(jobId: string): JobRun {
    const id = newId('jrun');
    this.db.run(
      `INSERT INTO job_runs (id, job_id, started_at, status) VALUES (?, ?, ?, 'running')`,
      id,
      jobId,
      nowIso(),
    );
    return this.findRun(id)!;
  }

  finishRun(id: string, status: string, output?: string): void {
    this.db.run('UPDATE job_runs SET finished_at = ?, status = ?, output = ? WHERE id = ?', nowIso(), status, output ?? null, id);
  }

  findRun(id: string): JobRun | undefined {
    const row = this.db.get<Row>('SELECT * FROM job_runs WHERE id = ?', id);
    return row ? this.toRun(row) : undefined;
  }

  listRuns(jobId?: string, limit = 50): JobRun[] {
    const rows = jobId
      ? this.db.all<Row>('SELECT * FROM job_runs WHERE job_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?', jobId, limit)
      : this.db.all<Row>('SELECT * FROM job_runs ORDER BY started_at DESC, rowid DESC LIMIT ?', limit);
    return rows.map((row) => this.toRun(row));
  }

  private toJob(row: Row): ScheduledJob {
    const job: ScheduledJob = {
      id: row.id as string,
      name: row.name as string,
      kind: row.kind as ScheduledJob['kind'],
      cron: row.cron as string,
      enabled: toBool(row.enabled),
      payload: parseJson<Record<string, unknown>>(row.payload, {}),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
    if (row.last_run_at) job.lastRunAt = row.last_run_at as string;
    if (row.last_status) job.lastStatus = row.last_status as ScheduledJob['lastStatus'];
    if (row.last_error) job.lastError = row.last_error as string;
    if (row.next_run_at) job.nextRunAt = row.next_run_at as string;
    return job;
  }

  private toRun(row: Row): JobRun {
    const run: JobRun = {
      id: row.id as string,
      jobId: row.job_id as string,
      startedAt: row.started_at as string,
      status: row.status as JobRun['status'],
    };
    if (row.finished_at) run.finishedAt = row.finished_at as string;
    if (row.output) run.output = row.output as string;
    return run;
  }
}

// ------------------------------ routes ------------------------------

export class RouteRepository {
  constructor(private readonly db: Database) {}

  list(): ProxyRoute[] {
    return this.db.all<Row>('SELECT * FROM proxy_routes ORDER BY host, path').map((row) => this.toRoute(row));
  }

  findByHostPath(host: string, path: string): ProxyRoute | undefined {
    const row = this.db.get<Row>('SELECT * FROM proxy_routes WHERE host = ? AND path = ?', host, path);
    return row ? this.toRoute(row) : undefined;
  }

  findById(id: string): ProxyRoute | undefined {
    const row = this.db.get<Row>('SELECT * FROM proxy_routes WHERE id = ?', id);
    return row ? this.toRoute(row) : undefined;
  }

  upsert(input: {
    host: string;
    path: string;
    upstream: string;
    appId?: string;
    tls: boolean;
    status: string;
    certificate?: unknown;
    lastSyncedAt?: string;
  }): ProxyRoute {
    const existing = this.findByHostPath(input.host, input.path);
    const ts = nowIso();
    if (existing) {
      this.db.run(
        `UPDATE proxy_routes SET upstream = ?, app_id = ?, tls = ?, status = ?, certificate = ?, last_synced_at = ?, updated_at = ? WHERE id = ?`,
        input.upstream,
        input.appId ?? null,
        toIntBool(input.tls),
        input.status,
        input.certificate ? JSON.stringify(input.certificate) : null,
        input.lastSyncedAt ?? null,
        ts,
        existing.id,
      );
      return this.findById(existing.id)!;
    }
    const id = newId('rt');
    this.db.run(
      `INSERT INTO proxy_routes (id, host, path, upstream, app_id, tls, status, certificate, last_synced_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.host,
      input.path,
      input.upstream,
      input.appId ?? null,
      toIntBool(input.tls),
      input.status,
      input.certificate ? JSON.stringify(input.certificate) : null,
      input.lastSyncedAt ?? null,
      ts,
      ts,
    );
    return this.findById(id)!;
  }

  deleteByApp(appId: string): void {
    this.db.run('DELETE FROM proxy_routes WHERE app_id = ?', appId);
  }

  delete(id: string): boolean {
    return this.db.run('DELETE FROM proxy_routes WHERE id = ?', id).changes > 0;
  }

  deleteMissing(appIds: string[]): number {
    if (appIds.length === 0) return this.db.run('DELETE FROM proxy_routes').changes;
    const placeholders = appIds.map(() => '?').join(',');
    return this.db.run(`DELETE FROM proxy_routes WHERE app_id IS NOT NULL AND app_id NOT IN (${placeholders})`, ...appIds).changes;
  }

  private toRoute(row: Row): ProxyRoute {
    const route: ProxyRoute = {
      id: row.id as string,
      host: row.host as string,
      path: row.path as string,
      upstream: row.upstream as string,
      tls: toBool(row.tls),
      status: row.status as ProxyRoute['status'],
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
    if (row.app_id) route.appId = row.app_id as string;
    if (row.certificate) route.certificate = parseJson(row.certificate, undefined);
    if (row.last_synced_at) route.lastSyncedAt = row.last_synced_at as string;
    return route;
  }
}

// ------------------------------ settings ------------------------------

export class SettingsRepository {
  constructor(private readonly db: Database) {}

  get<T>(key: string): T | undefined {
    const row = this.db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
    return row ? parseJson<T | undefined>(row.value, undefined) : undefined;
  }

  set(key: string, value: unknown): void {
    this.db.run(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      JSON.stringify(value),
      nowIso(),
    );
  }
}

export type { CaddySettings, DaemonSettings, LogEntry };
