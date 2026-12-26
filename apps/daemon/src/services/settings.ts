import { DaemonSettings, DaemonSettingsUpdate } from '@pulldeck/shared';
import type { DaemonEnv } from '../config/env.js';
import type { SettingsRepository } from '../db/repos/ops.js';
import { conflict } from '../lib/errors.js';

const SETTINGS_KEY = 'daemon';

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) return (patch === undefined ? base : patch) as T;
  const out: PlainObject = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const current = out[key];
    out[key] = isPlainObject(current) && isPlainObject(value) ? deepMerge(current, value) : value;
  }
  return out as T;
}

export function defaultSettings(env: DaemonEnv): DaemonSettings {
  return DaemonSettings.parse({
    publicUrl: env.publicUrl,
    logLevel: env.logLevel,
    sessionTtlMinutes: 720,
    desktopTokenTtlDays: 180,
    deploy: {
      keepImageVersions: env.keepImageVersions,
      containerLog: { maxSize: env.logMaxSize, maxFiles: 3, driver: 'local' },
    },
    disk: { warnPercent: env.diskWarnPercent, criticalPercent: env.diskCriticalPercent },
    monitoring: {
      hostIntervalMs: env.metricsIntervalMs,
      containerIntervalMs: env.containerStatsIntervalMs,
    },
    caddy: { adminUrl: env.caddyAdminUrl ?? 'http://127.0.0.1:2019' },
  });
}

export type SettingsReloadListener = (settings: DaemonSettings) => void;

/**
 * Settings are stored as one JSON document.
 * Some parts (monitoring intervals, disk thresholds, alert dedupe, deploy limits, caddy URL)
 * are hot-reloaded: `update()` notifies registered listeners without a restart.
 */
export class SettingsService {
  private cache: DaemonSettings | undefined;
  private readonly listeners: SettingsReloadListener[] = [];

  constructor(
    private readonly repo: SettingsRepository,
    private readonly env: DaemonEnv,
  ) {}

  onReload(listener: SettingsReloadListener): void {
    this.listeners.push(listener);
  }

  get(): DaemonSettings {
    if (!this.cache) {
      const stored = this.repo.get<Partial<DaemonSettings>>(SETTINGS_KEY) ?? {};
      this.cache = DaemonSettings.parse(deepMerge(defaultSettings(this.env), stored));
    }
    return this.cache;
  }

  update(patch: DaemonSettingsUpdate): DaemonSettings {
    const current = this.get();
    const merged = deepMerge(current, patch);
    const parsed = DaemonSettings.parse(merged);
    parsed.updatedAt = new Date().toISOString();
    if (parsed.disk.warnPercent >= parsed.disk.criticalPercent) {
      throw conflict('disk.warnPercent must be lower than disk.criticalPercent');
    }
    this.repo.set(SETTINGS_KEY, parsed);
    this.cache = parsed;
    for (const listener of this.listeners) {
      try {
        listener(parsed);
      } catch {
        // A failing listener must never block the settings write.
      }
    }
    return parsed;
  }

  /** Reload from storage (used after an external edit / SIGHUP). */
  reload(): DaemonSettings {
    this.cache = undefined;
    const fresh = this.get();
    for (const listener of this.listeners) listener(fresh);
    return fresh;
  }
}
