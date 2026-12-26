/**
 * SQLite schema — single source of truth for the daemon.
 * Keep additions backwards compatible; bump SCHEMA_VERSION only for destructive changes.
 */
export const SCHEMA_VERSION = 1;

export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer',
  display_name TEXT,
  disabled INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'desktop',
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  user_id TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

CREATE TABLE IF NOT EXISTS machines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'prod',
  tags TEXT NOT NULL DEFAULT '[]',
  description TEXT,
  health_path TEXT,
  token_cipher TEXT,
  token_hint TEXT,
  online INTEGER NOT NULL DEFAULT 0,
  last_health TEXT,
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS machine_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  color TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS machine_group_members (
  group_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  PRIMARY KEY (group_id, machine_id)
);
CREATE INDEX IF NOT EXISTS idx_mgm_machine ON machine_group_members(machine_id);

CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  environment TEXT NOT NULL DEFAULT 'prod',
  repo_url TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'main',
  image_repo TEXT NOT NULL,
  image_tag_template TEXT NOT NULL DEFAULT '{sha8}',
  container_port INTEGER NOT NULL DEFAULT 80,
  port_mode TEXT NOT NULL DEFAULT 'auto',
  host_port INTEGER,
  container_name TEXT,
  env TEXT NOT NULL DEFAULT '{}',
  volumes TEXT NOT NULL DEFAULT '[]',
  build TEXT NOT NULL DEFAULT '{}',
  health_check TEXT NOT NULL DEFAULT '{}',
  domains TEXT NOT NULL DEFAULT '[]',
  restart_policy TEXT NOT NULL DEFAULT 'unless-stopped',
  keep_image_versions INTEGER NOT NULL DEFAULT 3,
  auto_pull TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  last_deployment_id TEXT,
  env_file TEXT,
  registry TEXT,
  network TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_allocations (
  app_id TEXT PRIMARY KEY,
  host_port INTEGER NOT NULL UNIQUE,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  app_name TEXT NOT NULL,
  environment TEXT NOT NULL,
  state TEXT NOT NULL,
  trigger TEXT NOT NULL,
  triggered_by TEXT NOT NULL,
  branch TEXT,
  commit_sha TEXT,
  commit_message TEXT,
  image_ref TEXT,
  digest TEXT,
  host_port INTEGER,
  url TEXT,
  message TEXT,
  previous_deployment_id TEXT,
  config_version TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_deployments_app ON deployments(app_id, started_at);
CREATE INDEX IF NOT EXISTS idx_deployments_state ON deployments(state);

CREATE TABLE IF NOT EXISTS deployment_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deployment_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  level TEXT NOT NULL,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deployment_logs_dep ON deployment_logs(deployment_id);

CREATE TABLE IF NOT EXISTS config_variables (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  scope_level TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT '',
  app_id TEXT NOT NULL DEFAULT '',
  value TEXT NOT NULL,
  description TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (key, scope_level, environment, app_id)
);

CREATE TABLE IF NOT EXISTS config_secrets (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  scope_level TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT '',
  app_id TEXT NOT NULL DEFAULT '',
  cipher TEXT NOT NULL,
  hint TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  description TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (key, scope_level, environment, app_id)
);

CREATE TABLE IF NOT EXISTS config_secret_versions (
  id TEXT PRIMARY KEY,
  secret_id TEXT NOT NULL,
  key TEXT NOT NULL,
  scope_level TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT '',
  app_id TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL,
  cipher TEXT NOT NULL,
  hint TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_secret_versions ON config_secret_versions(secret_id, version);

CREATE TABLE IF NOT EXISTS config_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope_level TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT '',
  app_id TEXT NOT NULL DEFAULT '',
  description TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (name, scope_level, environment, app_id)
);

CREATE TABLE IF NOT EXISTS config_group_entries (
  group_id TEXT NOT NULL,
  key TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  hint TEXT,
  version INTEGER,
  PRIMARY KEY (group_id, key)
);

CREATE TABLE IF NOT EXISTS config_tokens (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS metrics_host (
  ts INTEGER PRIMARY KEY,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS metrics_host_5m (
  ts INTEGER PRIMARY KEY,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS metrics_host_1h (
  ts INTEGER PRIMARY KEY,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS metrics_container (
  ts INTEGER NOT NULL,
  container_id TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (ts, container_id)
);

CREATE TABLE IF NOT EXISTS metrics_container_5m (
  ts INTEGER NOT NULL,
  container_id TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (ts, container_id)
);

CREATE TABLE IF NOT EXISTS metrics_container_1h (
  ts INTEGER NOT NULL,
  container_id TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (ts, container_id)
);

CREATE TABLE IF NOT EXISTS alert_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  metric TEXT NOT NULL,
  comparator TEXT NOT NULL DEFAULT 'gt',
  threshold REAL NOT NULL,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  severity TEXT NOT NULL DEFAULT 'warning',
  enabled INTEGER NOT NULL DEFAULT 1,
  channels TEXT NOT NULL DEFAULT '[]',
  target TEXT NOT NULL DEFAULT '{}',
  silence_seconds INTEGER NOT NULL DEFAULT 900,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_events (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  rule_name TEXT NOT NULL,
  metric TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL,
  value REAL NOT NULL,
  threshold REAL NOT NULL,
  message TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  fired_at TEXT NOT NULL,
  resolved_at TEXT,
  notified_at TEXT,
  notification_status TEXT NOT NULL DEFAULT 'pending'
);
CREATE INDEX IF NOT EXISTS idx_alert_events_fired ON alert_events(fired_at);
CREATE INDEX IF NOT EXISTS idx_alert_events_rule ON alert_events(rule_id, status);

CREATE TABLE IF NOT EXISTS notification_channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL DEFAULT '{}',
  last_test_at TEXT,
  last_test_status TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_type TEXT NOT NULL DEFAULT 'user',
  action TEXT NOT NULL,
  target TEXT,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status_code INTEGER,
  ip TEXT,
  details TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(ts);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action);

CREATE TABLE IF NOT EXISTS cleanup_tasks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cron TEXT NOT NULL,
  kinds TEXT NOT NULL DEFAULT '[]',
  keep_versions INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  last_status TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cleanup_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  trigger TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  reclaimed_bytes INTEGER NOT NULL DEFAULT 0,
  actions TEXT NOT NULL DEFAULT '[]',
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_cleanup_runs_started ON cleanup_runs(started_at);

CREATE TABLE IF NOT EXISTS backups (
  id TEXT PRIMARY KEY,
  volume TEXT NOT NULL,
  app_id TEXT,
  app_name TEXT,
  path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  strategy TEXT NOT NULL DEFAULT 'hardlink_incremental',
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  message TEXT
);
CREATE INDEX IF NOT EXISTS idx_backups_volume ON backups(volume, created_at);

CREATE TABLE IF NOT EXISTS backup_policies (
  id TEXT PRIMARY KEY,
  volume TEXT NOT NULL,
  app_id TEXT,
  cron TEXT NOT NULL,
  keep INTEGER NOT NULL DEFAULT 3,
  enabled INTEGER NOT NULL DEFAULT 1,
  remote TEXT,
  last_run_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  cron TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  payload TEXT NOT NULL DEFAULT '{}',
  last_run_at TEXT,
  last_status TEXT,
  last_error TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  output TEXT
);
CREATE INDEX IF NOT EXISTS idx_job_runs_job ON job_runs(job_id, started_at);

CREATE TABLE IF NOT EXISTS proxy_routes (
  id TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '/',
  upstream TEXT NOT NULL,
  app_id TEXT,
  tls INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending',
  certificate TEXT,
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (host, path)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS container_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  container_id TEXT NOT NULL,
  app_id TEXT,
  stream TEXT NOT NULL DEFAULT 'stdout',
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_container_logs_ts ON container_logs(ts);

CREATE VIRTUAL TABLE IF NOT EXISTS container_logs_fts USING fts5(
  message,
  content='container_logs',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS container_logs_ai AFTER INSERT ON container_logs BEGIN
  INSERT INTO container_logs_fts(rowid, message) VALUES (new.id, new.message);
END;

CREATE TRIGGER IF NOT EXISTS container_logs_ad AFTER DELETE ON container_logs BEGIN
  INSERT INTO container_logs_fts(container_logs_fts, rowid, message) VALUES ('delete', old.id, old.message);
END;
`;

/** Tables that must never be dropped by retention jobs. */
export const CONTAINER_LOG_RETAIN_DAYS = 7;
