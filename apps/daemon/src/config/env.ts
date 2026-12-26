import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { randomBytes } from 'node:crypto';

export type DockerMode = 'auto' | 'docker' | 'simulated';
export type LogLevelName = 'debug' | 'info' | 'warn' | 'error';

export interface DaemonEnv {
  version: string;
  dataDir: string;
  host: string;
  port: number;
  publicUrl: string;
  tokenSecret: string;
  masterKey: Buffer;
  adminUsername: string;
  adminPassword: string;
  logLevel: LogLevelName;
  logDir: string;
  logRetainDays: number;
  logMaxSize: string;
  caddyAdminUrl?: string;
  /** Host used by health probes and as the Caddy upstream host. Defaults to 127.0.0.1.
   *  For Docker-on-Docker set this to the host gateway (e.g. host.docker.internal). */
  probeHost: string;
  /** Domain for the web console behind Caddy (empty = not proxied). */
  consoleDomain?: string;
  /** Upstream for the console domain, e.g. `host.docker.internal:8787`. */
  consoleUpstream?: string;
  dockerMode: DockerMode;
  dockerSocket?: string;
  /** `tcp://host:port` or `unix:///path`; takes precedence over dockerSocket. */
  dockerHost?: string;
  metricsIntervalMs: number;
  containerStatsIntervalMs: number;
  diskWarnPercent: number;
  diskCriticalPercent: number;
  keepImageVersions: number;
  isTest: boolean;
}

const VERSION = '0.1.0';

function readNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function readString(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw && raw.trim().length > 0 ? raw.trim() : fallback;
}

function decodeMasterKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex');
  const base64 = Buffer.from(trimmed, 'base64');
  if (base64.length === 32) return base64;
  const utf8 = Buffer.from(trimmed, 'utf8');
  if (utf8.length === 32) return utf8;
  throw new Error('PULLDECK_MASTER_KEY must be 32 bytes (hex64, base64 or raw 32 chars)');
}

/** Load the daemon into memory from env; create the master key file on first start. */
export function loadEnv(overrides: Partial<DaemonEnv> = {}): DaemonEnv {
  const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
  const dataDir = path.resolve(
    readString('PULLDECK_DATA_DIR', overrides.dataDir ?? path.join(process.cwd(), 'data')),
  );
  fs.mkdirSync(dataDir, { recursive: true });

  let masterKey: Buffer | undefined = overrides.masterKey;
  if (!masterKey) {
    if (process.env.PULLDECK_MASTER_KEY) {
      masterKey = decodeMasterKey(process.env.PULLDECK_MASTER_KEY);
    } else {
      const keyFile = path.join(dataDir, 'master.key');
      if (fs.existsSync(keyFile)) {
        masterKey = decodeMasterKey(fs.readFileSync(keyFile, 'utf8'));
      } else {
        const generated = randomBytes(32);
        fs.writeFileSync(keyFile, generated.toString('hex'), { mode: 0o600 });
        masterKey = generated;
      }
    }
  }

  const tokenSecret =
    overrides.tokenSecret ??
    process.env.PULLDECK_TOKEN_SECRET ??
    (isTest ? 'test-token-secret' : randomBytes(32).toString('hex'));

  const env: DaemonEnv = {
    version: VERSION,
    dataDir,
    host: readString('PULLDECK_HOST', '0.0.0.0'),
    port: readNumber('PULLDECK_PORT', 8787),
    publicUrl: readString('PULLDECK_PUBLIC_URL', `http://localhost:${readNumber('PULLDECK_PORT', 8787)}`),
    tokenSecret,
    masterKey,
    adminUsername: readString('PULLDECK_ADMIN_USERNAME', 'admin'),
    adminPassword: readString('PULLDECK_ADMIN_PASSWORD', 'change-me-now'),
    logLevel: readString('PULLDECK_LOG_LEVEL', 'info') as LogLevelName,
    logDir: path.resolve(readString('PULLDECK_LOG_DIR', path.join(dataDir, 'logs'))),
    logRetainDays: readNumber('PULLDECK_LOG_RETAIN_DAYS', 7),
    logMaxSize: readString('PULLDECK_LOG_MAX_SIZE', '10m'),
    dockerMode: readString('PULLDECK_DOCKER_MODE', 'auto') as DockerMode,
    probeHost: readString('PULLDECK_PROBE_HOST', '127.0.0.1'),
    ...(process.env.PULLDECK_CONSOLE_DOMAIN?.trim() ? { consoleDomain: process.env.PULLDECK_CONSOLE_DOMAIN.trim() } : {}),
    ...(process.env.PULLDECK_CONSOLE_UPSTREAM?.trim() ? { consoleUpstream: process.env.PULLDECK_CONSOLE_UPSTREAM.trim() } : {}),
    dockerSocket: process.env.PULLDECK_DOCKER_SOCKET || undefined,
    dockerHost: process.env.PULLDECK_DOCKER_HOST || undefined,
    metricsIntervalMs: readNumber('PULLDECK_METRICS_INTERVAL_MS', 5000),
    containerStatsIntervalMs: readNumber('PULLDECK_CONTAINER_STATS_INTERVAL_MS', 10_000),
    diskWarnPercent: readNumber('PULLDECK_DISK_WARN_PERCENT', 80),
    diskCriticalPercent: readNumber('PULLDECK_DISK_CRITICAL_PERCENT', 90),
    keepImageVersions: readNumber('PULLDECK_IMAGE_KEEP_VERSIONS', 3),
    isTest,
  };
  const caddyAdminUrl = process.env.CADDY_ADMIN_URL?.trim();
  if (caddyAdminUrl) env.caddyAdminUrl = caddyAdminUrl;

  return { ...env, ...overrides };
}

export function hostInfo(): { hostname: string; platform: string } {
  return { hostname: os.hostname(), platform: `${os.platform()} ${os.release()}` };
}
