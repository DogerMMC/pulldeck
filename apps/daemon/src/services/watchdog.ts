import type { Logger } from 'pino';
import type { AppRepository } from '../db/repos/apps.js';
import type { DeploymentRepository } from '../db/repos/deployments.js';
import type { DockerRuntime } from '../docker/types.js';
import type { AlertService } from './alerts.js';
import type { ContainerService } from './containers.js';

export interface WatchdogDeps {
  logger: Logger;
  apps: AppRepository;
  deployments: DeploymentRepository;
  docker: DockerRuntime;
  alerts: AlertService;
  containers: ContainerService;
  /** Restart attempts per app within the window before giving up. */
  maxRestartsPerWindow?: number;
  windowMs?: number;
}

interface RestartRecord {
  attempts: number;
  windowStart: number;
}

/**
 * Daemon-side container self-healing (roadmap 2.3):
 *  - restart policy is set on every container we create;
 *  - this watchdog is the fallback: every 60s it checks that each app's latest
 *    successful deployment still has a running container and restarts it if not.
 *    Repeated crashes raise a `container_down` alert instead of restarting forever.
 */
export class WatchdogService {
  private readonly timer: NodeJS.Timeout;
  private readonly restarts = new Map<string, RestartRecord>();
  private running = false;
  private readonly maxRestarts: number;
  private readonly windowMs: number;

  constructor(private readonly deps: WatchdogDeps) {
    this.maxRestarts = deps.maxRestartsPerWindow ?? 3;
    this.windowMs = deps.windowMs ?? 10 * 60_000;
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async tick(): Promise<{ checked: number; restarted: number; alerted: number }> {
    if (this.running) return { checked: 0, restarted: 0, alerted: 0 };
    this.running = true;
    let restarted = 0;
    let alerted = 0;
    let checked = 0;
    try {
      const containers = await this.deps.docker.listContainers({ all: true });
      for (const app of this.deps.apps.list()) {
        if (!app.enabled) continue;
        const last = this.deps.deployments.lastSuccessfulForApp(app.id);
        if (!last) continue;
        checked += 1;
        const appContainers = containers.filter((container) => container.labels['pulldeck.app'] === app.id);
        const healthy = appContainers.find(
          (container) => container.labels['pulldeck.deployment'] === last.id && container.state === 'running',
        );
        if (healthy) {
          this.restarts.delete(app.id);
          continue;
        }
        const candidate =
          appContainers.find((container) => container.labels['pulldeck.deployment'] === last.id) ?? appContainers[0];
        const now = Date.now();
        const record = this.restarts.get(app.id);
        if (!record || now - record.windowStart > this.windowMs) {
          this.restarts.set(app.id, { attempts: 0, windowStart: now });
        }
        const current = this.restarts.get(app.id)!;
        if (current.attempts >= this.maxRestarts) {
          alerted += 1;
          this.deps.alerts.notifyContainerDown(
            candidate?.id ?? `app:${app.id}`,
            candidate?.name ?? app.name,
          );
          continue;
        }
        current.attempts += 1;
        if (!candidate) {
          this.deps.logger.warn({ app: app.slug }, 'watchdog: no container found for last successful deployment');
          continue;
        }
        try {
          await this.deps.docker.startContainer(candidate.id);
          this.deps.containers.ensureLogFollower(candidate.id);
          restarted += 1;
          this.deps.logger.warn(
            { app: app.slug, container: candidate.name, attempt: current.attempts },
            'watchdog: restarted stopped app container',
          );
        } catch (error) {
          this.deps.logger.error({ err: error, app: app.slug }, 'watchdog: restart failed');
        }
      }
    } catch (error) {
      this.deps.logger.debug({ err: error }, 'watchdog tick failed');
    } finally {
      this.running = false;
    }
    return { checked, restarted, alerted };
  }
}
