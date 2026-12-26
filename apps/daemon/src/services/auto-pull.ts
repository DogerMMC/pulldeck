import type { Logger } from 'pino';
import type { AppRepository } from '../db/repos/apps.js';
import type { DeploymentRepository } from '../db/repos/deployments.js';
import type { AuditRepository, AlertRepository } from '../db/repos/ops.js';
import { nowIso } from '../lib/ids.js';
import type { DeployEngine } from './deploy-engine.js';
import type { GitService } from './git.js';

export interface AutoPullDeps {
  logger: Logger;
  apps: AppRepository;
  deployments: DeploymentRepository;
  git: GitService;
  deploy: DeployEngine;
}

interface PollState {
  lastSha?: string;
  lastCheckedAt?: string;
  lastError?: string;
}

/**
 * Automatic pull:
 *  - polling: every app with `autoPull.enabled` is compared against `git ls-remote`
 *    (default 120s) and deployed when the branch SHA moves;
 *  - webhook: GitHub push payloads are verified with HMAC and trigger a deploy
 *    (handled in the HTTP layer via `triggerWebhook`).
 */
export class AutoPullService {
  private timer: NodeJS.Timeout | undefined;
  private readonly state = new Map<string, PollState>();
  private polling = false;

  constructor(private readonly deps: AutoPullDeps) {}

  start(): void {
    // 30s granularity so per-app 120s intervals are honoured without many timers.
    this.timer = setInterval(() => void this.poll(), 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  status(appId: string): PollState {
    return this.state.get(appId) ?? {};
  }

  async poll(now = Date.now()): Promise<{ checked: number; triggered: number }> {
    if (this.polling) return { checked: 0, triggered: 0 };
    this.polling = true;
    let checked = 0;
    let triggered = 0;
    try {
      for (const app of this.deps.apps.list()) {
        if (!app.enabled || !app.autoPull.enabled) continue;
        const previous = this.state.get(app.id) ?? {};
        const intervalMs = Math.max(30, app.autoPull.intervalSeconds) * 1000;
        if (previous.lastCheckedAt && now - Date.parse(previous.lastCheckedAt) < intervalMs) continue;
        checked += 1;
        try {
          const remote = await this.deps.git.lsRemote(app.repoUrl, app.branch);
          const next: PollState = { lastCheckedAt: nowIso() };
          if (remote) next.lastSha = remote.sha;
          if (remote && previous.lastSha && previous.lastSha !== remote.sha) {
            this.deps.logger.info({ app: app.slug, from: previous.lastSha, to: remote.sha }, 'auto-pull detected new commit');
            if (!this.deps.deploy.isAppBusy(app.id)) {
              this.deps.deploy.start(app.id, { commit: remote.sha, rebuild: false, skipHealthcheck: false }, 'auto-pull', 'poll');
              triggered += 1;
            }
          }
          this.state.set(app.id, next);
        } catch (error) {
          this.state.set(app.id, { ...previous, lastCheckedAt: nowIso(), lastError: (error as Error).message });
          this.deps.logger.debug({ err: error, app: app.slug }, 'auto-pull poll failed');
        }
      }
    } finally {
      this.polling = false;
    }
    return { checked, triggered };
  }
}

export interface TimelineDeps {
  audit: AuditRepository;
  alerts: AlertRepository;
  deployments: DeploymentRepository;
}

export interface TimelineQueryOptions {
  kinds?: Array<'audit' | 'deployment' | 'alert' | 'config' | 'system'>;
  appId?: string;
  from?: string;
  to?: string;
  limit?: number;
}

/** Unified timeline: audit + deployment + alert events in one sorted list. */
export class TimelineService {
  constructor(private readonly deps: TimelineDeps) {}

  list(options: TimelineQueryOptions = {}) {
    const limit = options.limit ?? 100;
    const kinds = new Set(options.kinds ?? ['audit', 'deployment', 'alert']);
    const events: Array<{
      id: string;
      kind: 'audit' | 'deployment' | 'alert' | 'config' | 'system';
      ts: string;
      title: string;
      detail?: string;
      severity: 'info' | 'warning' | 'critical';
      appId?: string;
      refId?: string;
    }> = [];

    if (kinds.has('audit') || kinds.has('config')) {
      for (const entry of this.deps.audit.list({ limit, ...(options.from ? { from: options.from } : {}), ...(options.to ? { to: options.to } : {}) })) {
        const isConfig = entry.action.startsWith('config.');
        if (isConfig && !kinds.has('config')) continue;
        if (!isConfig && !kinds.has('audit')) continue;
        events.push({
          id: entry.id,
          kind: isConfig ? 'config' : 'audit',
          ts: entry.ts,
          title: `${entry.actor} · ${entry.action}`,
          ...(entry.target ? { detail: entry.target } : {}),
          severity: entry.action.includes('delete') || entry.action.includes('rollback') ? 'warning' : 'info',
          ...(entry.target?.startsWith('app:') ? { appId: entry.target.slice(4) } : {}),
        });
      }
    }

    if (kinds.has('deployment')) {
      for (const deployment of this.deps.deployments.list({ limit, ...(options.appId ? { appId: options.appId } : {}) })) {
        events.push({
          id: deployment.id,
          kind: 'deployment',
          ts: deployment.finishedAt ?? deployment.startedAt,
          title: `${deployment.appName} · ${deployment.state}`,
          ...(deployment.message ? { detail: deployment.message } : {}),
          severity: deployment.state === 'success' ? 'info' : deployment.state === 'failed' ? 'critical' : 'warning',
          appId: deployment.appId,
          refId: deployment.id,
        });
      }
    }

    if (kinds.has('alert')) {
      for (const alert of this.deps.alerts.listEvents({ limit })) {
        events.push({
          id: alert.id,
          kind: 'alert',
          ts: alert.firedAt,
          title: `${alert.ruleName} · ${alert.status}`,
          detail: alert.message,
          severity: alert.severity === 'info' ? 'info' : alert.severity,
          refId: alert.id,
        });
      }
    }

    const from = options.from ? Date.parse(options.from) : undefined;
    const to = options.to ? Date.parse(options.to) : undefined;
    return events
      .filter((event) => {
        if (options.appId && event.appId !== options.appId) return false;
        const ts = Date.parse(event.ts);
        if (from !== undefined && ts < from) return false;
        if (to !== undefined && ts > to) return false;
        return true;
      })
      .sort((a, b) => b.ts.localeCompare(a.ts))
      .slice(0, limit);
  }
}
