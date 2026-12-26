import type { AppConfig, DeployInput, Deployment, DeployState, DeployTrigger, HealthCheck } from '@pulldeck/shared';
import { TERMINAL_DEPLOY_STATES } from '@pulldeck/shared';
import type { Logger } from 'pino';
import type { DaemonEnv } from '../config/env.js';
import type { AppRepository } from '../db/repos/apps.js';
import type { DeploymentRepository } from '../db/repos/deployments.js';
import type { ContainerSpec, DockerRuntime } from '../docker/types.js';
import { ApiError, conflict, notFound } from '../lib/errors.js';
import { EventBus } from '../lib/events.js';
import { commitShort, newId, nowIso } from '../lib/ids.js';
import type { AuditService } from './audit.js';
import type { AppService } from './apps.js';
import { ConfigResolutionError, type ConfigCenterService } from './config-center.js';
import type { GitService } from './git.js';
import { runHealthcheck } from './healthcheck.js';
import type { SettingsService } from './settings.js';

/** Reverse proxy hook used by the deploy engine to switch traffic atomically. */
export interface ProxySyncer {
  isManaged(): boolean;
  syncApp(app: AppConfig, hostPort: number): Promise<void>;
  removeApp(appId: string): Promise<void>;
}

export interface DeployEngineDeps {
  env: DaemonEnv;
  logger: Logger;
  apps: AppRepository;
  deployments: DeploymentRepository;
  config: ConfigCenterService;
  appService: AppService;
  docker: DockerRuntime;
  git: GitService;
  settings: SettingsService;
  audit: AuditService;
  bus: EventBus;
  proxy: ProxySyncer;
  /** Post-deploy disk governance hook (image retention, dangling prune). */
  afterDeploy?: (app: AppConfig) => Promise<void>;
}

interface ReleaseTarget {
  imageRef: string;
  digest: string;
  commit?: string;
  commitMessage?: string;
  /** true when the image must be pulled (registry mode); false when it already exists locally. */
  pull: boolean;
}

const DEFAULT_LOG = { driver: 'local' as const, maxSize: '10m', maxFiles: 3 };

export class DeployEngine {
  private readonly active = new Map<string, string>(); // appId -> deploymentId
  private readonly running = new Map<string, Promise<void>>();
  private readonly extraReleasePorts = new Set<number>();
  private concurrency = 2;
  private shuttingDown = false;

  constructor(private readonly deps: DeployEngineDeps) {
    this.concurrency = Math.max(1, deps.settings.get().deploy.concurrentDeployments);
    deps.settings.onReload((settings) => {
      this.concurrency = Math.max(1, settings.deploy.concurrentDeployments);
    });
  }

  // ------------------------------------------------------------------ public API

  /** Create a deployment row and start executing it. Returns immediately (202). */
  start(appId: string, input: DeployInput, actor: string, trigger: DeployTrigger = 'manual'): Deployment {
    if (this.shuttingDown) throw conflict('daemon is shutting down');
    const app = this.deps.apps.findById(appId);
    if (!app) throw notFound('app', appId);
    if (!app.enabled) throw conflict('app is disabled');
    if (this.active.has(appId)) {
      throw conflict(`a deployment is already in progress for app ${app.name}`, {
        deploymentId: this.active.get(appId),
      });
    }
    const deployment = this.createDeployment(app, input, trigger, actor);
    this.active.set(appId, deployment.id);
    const task = this.enqueue(() => this.run(deployment.id))
      .catch((error) => this.deps.logger.error({ err: error, deploymentId: deployment.id }, 'deployment crashed'))
      .finally(() => {
        this.active.delete(appId);
        this.running.delete(deployment.id);
      });
    this.running.set(deployment.id, task);
    return deployment;
  }

  /** Roll back to a previous successful deployment (default: the last one). */
  rollback(appId: string, targetDeploymentId: string | undefined, actor: string): Deployment {
    if (this.shuttingDown) throw conflict('daemon is shutting down');
    const app = this.deps.apps.findById(appId);
    if (!app) throw notFound('app', appId);
    if (this.active.has(appId)) {
      throw conflict(`a deployment is already in progress for app ${app.name}`, {
        deploymentId: this.active.get(appId),
      });
    }
    const latest = this.deps.deployments.latestForApp(appId);
    const target = targetDeploymentId
      ? this.deps.deployments.findById(targetDeploymentId)
      : this.deps.deployments.lastSuccessfulForApp(appId, latest?.id);
    if (!target) throw notFound('deployment to roll back to');
    if (target.appId !== appId) throw conflict('rollback target belongs to another app');
    if (!target.imageRef || !target.digest) throw conflict('rollback target has no recorded image/digest');

    const deployment = this.createDeployment(
      app,
      { commit: target.commit, rebuild: false, skipHealthcheck: false, ...(target.branch ? { branch: target.branch } : {}) },
      'rollback',
      actor,
    );
    this.deps.deployments.update(deployment.id, {
      previousDeploymentId: target.id,
      message: `rollback to ${target.id}`,
    });
    this.active.set(appId, deployment.id);
    const task = this.enqueue(() =>
      this.run(deployment.id, { fixed: { imageRef: target.imageRef!, digest: target.digest!, pull: false } }),
    )
      .catch((error) => this.deps.logger.error({ err: error, deploymentId: deployment.id }, 'rollback crashed'))
      .finally(() => {
        this.active.delete(appId);
        this.running.delete(deployment.id);
      });
    this.running.set(deployment.id, task);
    return this.deps.deployments.findById(deployment.id)!;
  }

  isAppBusy(appId: string): boolean {
    return this.active.has(appId);
  }

  /** Wait for all in-flight deployments (used by tests and graceful shutdown). */
  async drain(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.running.size > 0 && Date.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...this.running.values()]),
        new Promise<void>((resolve) => setTimeout(resolve, 100)),
      ]);
    }
  }

  async shutdown(timeoutMs = 15_000): Promise<void> {
    this.shuttingDown = true;
    await this.drain(timeoutMs);
  }

  /**
   * Daemon-restart recovery: deployments that were in flight are marked interrupted,
   * their half-built containers are removed, and the previous healthy container is
   * restarted when present. Idempotent — safe to call on every boot.
   */
  async recover(): Promise<{ recovered: number; details: string[] }> {
    const inFlight = this.deps.deployments.listInFlight();
    const details: string[] = [];
    for (const deployment of inFlight) {
      const app = this.deps.apps.findById(deployment.appId);
      if (!app) {
        this.deps.deployments.transition(deployment.id, 'interrupted', 'app no longer exists');
        details.push(`${deployment.id}: app missing`);
        continue;
      }
      await this.removeContainer(deployment.id).catch(() => undefined);
      const previous = this.deps.deployments.lastSuccessfulForApp(app.id, deployment.id);
      const containerName = app.containerName ?? `pulldeck-${app.slug}`;
      const running = await this.findAppContainers(app.id);
      let restored = false;
      if (previous && running.length === 0) {
        // Bring back the last known-good container so the app stays available.
        try {
          const port = this.deps.appService.resolvePort(app);
          const spec = this.buildContainerSpec(app, previous.imageRef!, {
            name: `${containerName}-${previous.id.slice(-8)}`,
            deploymentId: previous.id,
            hostPort: port,
            env: this.safeResolveEnv(app),
            logConfig: this.deps.settings.get().deploy.containerLog,
          });
          const created = await this.deps.docker.createContainer(spec);
          await this.deps.docker.startContainer(created.id);
          restored = true;
        } catch (error) {
          this.deps.logger.warn({ err: error, appId: app.id }, 'could not restore previous container during recovery');
        }
      }
      this.deps.deployments.transition(
        deployment.id,
        restored || running.length > 0 ? 'rolled_back' : 'failed',
        restored
          ? `interrupted by daemon restart; previous deployment ${previous?.id} restored`
          : `interrupted by daemon restart; no previous container to restore`,
      );
      this.log(deployment.id, 'warn', `recovery: deployment ${deployment.id} was interrupted by a daemon restart`);
      details.push(`${deployment.id}: ${restored ? 'restored previous container' : 'marked failed'}`);
    }
    if (inFlight.length > 0) {
      this.deps.audit.record({
        actor: 'system',
        actorType: 'system',
        action: 'deploy.recover',
        method: 'SYSTEM',
        path: '/internal/recover',
        details: { recovered: inFlight.length, details },
      });
    }
    return { recovered: inFlight.length, details };
  }

  // ------------------------------------------------------------------ queue

  private queue: Array<() => void> = [];
  private queueRunning = 0;

  private enqueue(task: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const runTask = () => {
        this.queueRunning += 1;
        task()
          .then(resolve, reject)
          .finally(() => {
            this.queueRunning -= 1;
            const next = this.queue.shift();
            if (next) next();
          });
      };
      if (this.queueRunning < this.concurrency) runTask();
      else this.queue.push(runTask);
    });
  }

  // ------------------------------------------------------------------ state machine

  private createDeployment(
    app: AppConfig,
    input: DeployInput,
    trigger: DeployTrigger,
    actor: string,
  ): Deployment {
    const id = newId('dep');
    const previous = this.deps.deployments.latestForApp(app.id);
    const deployment: Deployment = {
      id,
      appId: app.id,
      appName: app.name,
      environment: app.environment,
      state: 'pending',
      trigger,
      triggeredBy: actor,
      branch: input.branch ?? app.branch,
      startedAt: nowIso(),
      ...(input.commit ? { commit: input.commit } : {}),
      ...(previous ? { previousDeploymentId: previous.id } : {}),
    };
    const created = this.deps.deployments.create(deployment);
    this.log(id, 'info', `deployment ${id} created (trigger=${trigger}, app=${app.name}, branch=${deployment.branch})`);
    this.emit(created, 'deployment queued');
    return created;
  }

  private async run(deploymentId: string, options: { fixed?: ReleaseTarget } = {}): Promise<void> {
    const deployment = this.deps.deployments.findById(deploymentId);
    if (!deployment) return;
    const app = this.deps.apps.findById(deployment.appId);
    if (!app) {
      this.setState(deploymentId, 'failed', 'app no longer exists');
      return;
    }
    const startedAt = Date.now();
    let newContainerId: string | undefined;
    let hostPort: number | undefined;

    try {
      // 1. resolve config references (fail closed)
      const resolved = this.deps.config.resolveForApp(app, { strict: true, auditActor: 'system:deploy' });
      // .env file on the daemon host: base env, overridden by config-center/app env.
      if (app.envFile) {
        const fromFile = this.deps.appService.readEnvFile(app.envFile);
        for (const [key, value] of Object.entries(fromFile)) {
          if (!(key in resolved.values)) resolved.values[key] = value;
        }
        this.log(deploymentId, 'info', `loaded ${Object.keys(fromFile).length} env vars from ${app.envFile}`);
      }
      this.deps.deployments.update(deploymentId, { configVersion: resolved.version });
      this.log(deploymentId, 'info', `resolved config version ${resolved.version} (${Object.keys(resolved.values).length} env vars)`);
      for (const warning of resolved.warnings) this.log(deploymentId, 'warn', warning);

      // 2. resolve the release image (pull or build)
      this.setState(deploymentId, 'pulling', 'resolving release image');
      const release = options.fixed ?? (await this.resolveRelease(app, deployment, deploymentId));
      this.deps.deployments.update(deploymentId, {
        imageRef: release.imageRef,
        digest: release.digest,
        ...(release.commit ? { commit: release.commit } : {}),
        ...(release.commitMessage ? { commitMessage: release.commitMessage } : {}),
      });

      // 3. zero-downtime planning
      const useProxy = app.domains.length > 0 && this.deps.proxy.isManaged();
      const previousContainers = await this.findAppContainers(app.id);
      const stablePort = this.deps.appService.resolvePort(app);
      hostPort = useProxy ? await this.allocateReleasePort(stablePort) : stablePort;
      const containerName = `${app.containerName ?? `pulldeck-${app.slug}`}-${deploymentId.slice(-8)}`;

      if (!useProxy && previousContainers.length > 0) {
        // Direct port exposure: free the port before starting the replacement.
        this.log(deploymentId, 'info', `stopping ${previousContainers.length} previous container(s) to free port ${stablePort}`);
        for (const container of previousContainers) {
          await this.deps.docker.stopContainer(container.id).catch((error) => {
            this.log(deploymentId, 'warn', `could not stop container ${container.id}: ${(error as Error).message}`);
          });
        }
      }

      // 4. create + start the new container
      this.setState(deploymentId, 'starting', `starting container ${containerName} on port ${hostPort}`);
      const spec = this.buildContainerSpec(app, release.imageRef, {
        name: containerName,
        deploymentId,
        hostPort,
        env: resolved.values,
        logConfig: this.deps.settings.get().deploy.containerLog,
      });
      const created = await this.deps.docker.createContainer(spec);
      newContainerId = created.id;
      await this.deps.docker.startContainer(created.id);
      this.log(deploymentId, 'info', `container ${containerName} started (${created.id.slice(0, 12)})`);

      // 5. health gate
      if (!this.deps.apps.findById(app.id)?.healthCheck || app.healthCheck.type !== 'none') {
        this.setState(deploymentId, 'healthchecking', 'waiting for healthcheck');
        const outcome = await runHealthcheck(app.healthCheck, {
          hostPort,
          containerPort: app.containerPort,
          containerId: created.id,
          probeHost: this.deps.env.probeHost,
          execCommand: async (containerId, command) => {
            const exec = await this.deps.docker.openExec(containerId, command, 120, 30);
            let output = '';
            exec.onData((chunk) => {
              output += chunk;
            });
            const exitCode = await new Promise<number | null>((resolve) => {
              exec.onExit((code) => resolve(code));
              exec.close();
            });
            return { exitCode, output };
          },
        }, { log: (message) => this.log(deploymentId, 'info', message) });
        if (!outcome.ok) {
          throw new DeployFailure(`healthcheck failed after ${outcome.attempts} attempt(s): ${outcome.message}`);
        }
        this.log(deploymentId, 'info', `healthcheck passed (${outcome.message}, ${outcome.durationMs}ms)`);
      }

      // 6. atomic traffic switch
      if (useProxy) {
        await this.deps.proxy.syncApp(app, hostPort);
        this.log(deploymentId, 'info', `proxy route switched to 127.0.0.1:${hostPort}`);
      }

      // 7. finalize
      const url = this.deps.appService.publicUrlFor(app, hostPort);
      const finished = this.deps.deployments.update(deploymentId, { hostPort, url });
      const previousId = deployment.previousDeploymentId;
      this.setState(deploymentId, 'success', `deployed ${release.imageRef}`);
      this.deps.apps.setLastDeployment(app.id, deploymentId);
      this.log(deploymentId, 'info', `deployment succeeded in ${Date.now() - startedAt}ms (${url})`);
      void finished;

      // remove old containers for this app (new one is healthy and receiving traffic)
      for (const container of previousContainers) {
        if (container.id === created.id) continue;
        await this.removeContainerById(container.id).catch((error) => {
          this.log(deploymentId, 'warn', `could not remove old container ${container.id}: ${(error as Error).message}`);
        });
      }
      this.releaseReleasePorts(previousContainers, hostPort);

      // 8. post-deploy governance (best effort)
      try {
        await this.deps.afterDeploy?.(app);
      } catch (error) {
        this.log(deploymentId, 'warn', `post-deploy cleanup failed: ${(error as Error).message}`);
      }

      this.deps.audit.record({
        actor: deployment.triggeredBy,
        actorType: 'user',
        action: 'deploy.success',
        target: `app:${app.id}`,
        method: 'SYSTEM',
        path: `/api/v1/apps/${app.id}/deploy`,
        details: { deploymentId, imageRef: release.imageRef, digest: release.digest, hostPort },
      });
      void previousId;
    } catch (error) {
      const failure = error instanceof DeployFailure ? error : new DeployFailure((error as Error).message);
      this.log(deploymentId, 'error', `deployment failed: ${failure.message}`);
      if (newContainerId) await this.removeContainerById(newContainerId).catch(() => undefined);
      if (hostPort !== undefined && app.domains.length > 0 && this.deps.proxy.isManaged()) {
        // route was not switched; keep the previous upstream untouched
      }
      this.deps.deployments.transition(deploymentId, 'failed', failure.message);
      this.emit(this.deps.deployments.findById(deploymentId)!, failure.message);

      // automatic rollback to the last healthy container when available
      const previous = this.deps.deployments.lastSuccessfulForApp(app.id, deploymentId);
      if (previous) {
        await this.autoRollback(app, deploymentId, previous).catch((rollbackError) => {
          this.log(deploymentId, 'error', `rollback failed: ${(rollbackError as Error).message}`);
        });
      }
      this.deps.audit.record({
        actor: deployment.triggeredBy,
        actorType: 'user',
        action: 'deploy.failed',
        target: `app:${app.id}`,
        method: 'SYSTEM',
        path: `/api/v1/apps/${app.id}/deploy`,
        details: { deploymentId, error: failure.message },
      });
    }
  }

  private async autoRollback(app: AppConfig, failedDeploymentId: string, previous: Deployment): Promise<void> {
    this.setState(failedDeploymentId, 'rolling_back', `rolling back to ${previous.id}`);
    this.log(failedDeploymentId, 'warn', `rolling back to previous deployment ${previous.id} (${previous.imageRef})`);
    const containers = await this.findAppContainers(app.id);
    if (containers.length > 0) {
      // A healthy previous container is still running (proxy mode) — nothing to restart.
      const stillRunning = containers.some((container) => container.labels['pulldeck.deployment'] === previous.id);
      if (stillRunning) {
        this.setState(failedDeploymentId, 'rolled_back', `previous deployment ${previous.id} still serving`);
        return;
      }
    }
    if (!previous.imageRef) {
      this.setState(failedDeploymentId, 'rolled_back', 'no previous image recorded');
      return;
    }
    const port = this.deps.appService.resolvePort(app);
    const spec = this.buildContainerSpec(app, previous.imageRef, {
      name: `${app.containerName ?? `pulldeck-${app.slug}`}-${previous.id.slice(-8)}`,
      deploymentId: previous.id,
      hostPort: port,
      env: this.safeResolveEnv(app),
      logConfig: this.deps.settings.get().deploy.containerLog,
    });
    const created = await this.deps.docker.createContainer(spec);
    await this.deps.docker.startContainer(created.id);
    if (app.domains.length > 0 && this.deps.proxy.isManaged()) await this.deps.proxy.syncApp(app, port);
    this.setState(failedDeploymentId, 'rolled_back', `previous deployment ${previous.id} restored on port ${port}`);
    this.log(failedDeploymentId, 'info', `rollback complete: ${previous.imageRef} restored on port ${port}`);
  }

  // ------------------------------------------------------------------ release resolution

  private async resolveRelease(app: AppConfig, deployment: Deployment, deploymentId: string): Promise<ReleaseTarget> {
    const branch = deployment.branch ?? app.branch;
    let commit = deployment.commit;
    let commitMessage: string | undefined;

    const template = app.imageTagTemplate;
    const needsSha = template.includes('{sha}') || template.includes('{sha8}');
    if (!commit && (needsSha || app.build.mode === 'build' || app.autoPull.enabled)) {
      try {
        const remote = await this.deps.git.lsRemote(app.repoUrl, branch);
        if (remote) {
          commit = remote.sha;
          this.log(deploymentId, 'info', `resolved ${branch} -> ${commitShort(commit)}`);
        }
      } catch (error) {
        this.log(deploymentId, 'warn', `git ls-remote failed: ${(error as Error).message}`);
      }
    }

    if (app.build.mode === 'build') {
      this.setState(deploymentId, 'building', `building ${app.imageRepo}`);
      const clone = await this.deps.git.syncClone(app.id, app.repoUrl, branch);
      commit = commit ?? clone.commit;
      commitMessage = clone.commitMessage;
      const tag = this.renderImageTag(template, { sha: commit, branch });
      const imageRef = `${app.imageRepo}:${tag}`;
      this.log(deploymentId, 'info', `building ${imageRef} from ${clone.dir}`);
      const built = await this.deps.docker.buildImage(
        {
          dockerfile: app.build.dockerfile,
          contextDir: clone.dir,
          tag: imageRef,
          ...(app.build.target ? { target: app.build.target } : {}),
          args: app.build.args,
        },
        (line) => this.log(deploymentId, 'debug', line),
      );
      if (app.build.pushTo) {
        const pushRef = `${app.build.pushTo}:${tag}`;
        this.log(deploymentId, 'info', `pushing ${pushRef}`);
        await this.deps.docker.pushImage(pushRef);
      }
      return { imageRef, digest: built.digest, commit, ...(commitMessage ? { commitMessage } : {}), pull: false };
    }

    if (!commit && needsSha) {
      throw new DeployFailure(`cannot resolve commit for branch ${branch}; image tag template "${template}" needs {sha}`);
    }
    const tag = this.renderImageTag(template, { sha: commit, branch });
    const imageRef = `${app.imageRepo}:${tag}`;
    this.setState(deploymentId, 'pulling', `pulling ${imageRef}`);
    this.log(deploymentId, 'info', `pulling ${imageRef}`);
    const registryAuth = this.deps.appService.registryAuth(app.id);
    if (registryAuth) {
      this.log(deploymentId, 'info', `using registry credentials for ${registryAuth.serveraddress ?? 'docker hub'} (${registryAuth.username})`);
    }
    const pulled = await this.deps.docker.pullImage(
      imageRef,
      (progress) => {
        if (progress.status) this.log(deploymentId, 'debug', `pull: ${progress.status}${progress.id ? ` (${progress.id})` : ''}`);
      },
      registryAuth,
    );
    return { imageRef, digest: pulled.digest, ...(commit ? { commit } : {}), pull: true };
  }

  private renderImageTag(template: string, context: { sha?: string; branch: string }): string {
    const sha = context.sha ?? '';
    const rendered = template
      .replaceAll('{sha8}', commitShort(sha, 8))
      .replaceAll('{sha}', sha)
      .replaceAll('{branch}', context.branch.replaceAll('/', '-'));
    if (rendered.includes('{') || rendered.includes('}')) {
      throw new DeployFailure(`unsupported placeholder in imageTagTemplate: ${template}`);
    }
    if (rendered.trim().length === 0) throw new DeployFailure('image tag resolved to an empty string');
    return rendered;
  }

  // ------------------------------------------------------------------ container helpers

  private buildContainerSpec(
    app: AppConfig,
    imageRef: string,
    options: {
      name: string;
      deploymentId: string;
      hostPort: number;
      env: Record<string, string>;
      logConfig: { driver: 'json-file' | 'local'; maxSize: string; maxFiles: number };
    },
  ): ContainerSpec {
    const labels: Record<string, string> = {
      'pulldeck.managed': 'true',
      'pulldeck.app': app.id,
      'pulldeck.app-slug': app.slug,
      'pulldeck.deployment': options.deploymentId,
      'pulldeck.image': imageRef,
    };
    const logConfig = options.logConfig ?? DEFAULT_LOG;
    const healthCheck: HealthCheck = app.healthCheck;
    const spec: ContainerSpec = {
      name: options.name,
      image: imageRef,
      env: options.env,
      labels,
      ports: [{ containerPort: app.containerPort, hostPort: options.hostPort }],
      volumes: app.volumes.map((volume) => ({
        source: volume.source,
        target: volume.target,
        readOnly: volume.readOnly,
      })),
      restartPolicy: app.restartPolicy,
      logConfig: { driver: logConfig.driver, maxSize: logConfig.maxSize, maxFiles: logConfig.maxFiles },
    };
    if (app.network) {
      spec.network = app.network;
      // Alias on the user-defined network: containers can reach this app as `http://<slug>:<port>`
      spec.networkAliases = [app.slug, options.name];
    }
    if (healthCheck.type === 'command' && healthCheck.command) {
      spec.healthcheck = {
        test: ['CMD-SHELL', healthCheck.command],
        intervalMs: healthCheck.intervalMs,
        timeoutMs: healthCheck.timeoutMs,
        retries: healthCheck.retries,
        startPeriodMs: healthCheck.startPeriodMs,
      };
    }
    return spec;
  }

  private safeResolveEnv(app: AppConfig): Record<string, string> {
    try {
      const values = this.deps.config.resolveForApp(app, { strict: false }).values;
      if (app.envFile) {
        try {
          for (const [key, value] of Object.entries(this.deps.appService.readEnvFile(app.envFile))) {
            if (!(key in values)) values[key] = value;
          }
        } catch {
          // missing envFile during recovery is non-fatal
        }
      }
      return values;
    } catch {
      return {};
    }
  }

  private async findAppContainers(appId: string) {
    const containers = await this.deps.docker.listContainers({ all: true });
    return containers.filter((container) => container.labels['pulldeck.app'] === appId);
  }

  private async removeContainerById(id: string): Promise<void> {
    await this.deps.docker.removeContainer(id, { force: true }).catch(async (error) => {
      if ((error as { statusCode?: number }).statusCode === 404) return;
      throw error;
    });
  }

  private async removeContainer(deploymentId: string): Promise<void> {
    const containers = await this.deps.docker.listContainers({ all: true });
    for (const container of containers) {
      if (container.labels['pulldeck.deployment'] === deploymentId) {
        await this.deps.docker.removeContainer(container.id, { force: true }).catch(() => undefined);
      }
    }
  }

  private async allocateReleasePort(stablePort: number): Promise<number> {
    const taken = new Set<number>([...this.deps.apps.allocatedPorts().values(), ...this.extraReleasePorts]);
    for (let candidate = 20_000; candidate <= 29_999; candidate += 1) {
      if (candidate === stablePort || taken.has(candidate)) continue;
      if (await isPortFree(candidate)) {
        this.extraReleasePorts.add(candidate);
        return candidate;
      }
    }
    throw new DeployFailure('no free release port available for zero-downtime switch');
  }

  private releaseReleasePorts(previousContainers: Array<{ ports: Array<{ publicPort?: number }> }>, keep: number): void {
    for (const container of previousContainers) {
      for (const port of container.ports) {
        if (port.publicPort && port.publicPort !== keep) this.extraReleasePorts.delete(port.publicPort);
      }
    }
  }

  // ------------------------------------------------------------------ logging / events

  private setState(deploymentId: string, state: DeployState, message?: string): void {
    const updated = this.deps.deployments.transition(deploymentId, state, message);
    if (updated) this.emit(updated, message);
  }

  private log(deploymentId: string, level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
    const entry = { ts: nowIso(), level, message };
    this.deps.deployments.appendLog(deploymentId, entry);
    this.deps.bus.emitDeploy({ deploymentId, appId: '', state: 'pending', log: entry });
    this.deps.logger[level]({ deploymentId }, message);
  }

  private emit(deployment: Deployment, message?: string): void {
    this.deps.bus.emitDeploy({
      deploymentId: deployment.id,
      appId: deployment.appId,
      state: deployment.state,
      ...(message ? { message } : {}),
      deployment,
    });
  }
}

class DeployFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeployFailure';
  }
}

function isPortFree(port: number): Promise<boolean> {
  // Lazy import keeps this module usable in the browser-free unit tests.
  return import('node:net').then(
    (net) =>
      new Promise<boolean>((resolve) => {
        const server = net.createServer();
        server.once('error', () => resolve(false));
        server.once('listening', () => server.close(() => resolve(true)));
        server.listen(port, '0.0.0.0');
      }),
  );
}

export { DeployFailure, TERMINAL_DEPLOY_STATES };
export type { ApiError };
