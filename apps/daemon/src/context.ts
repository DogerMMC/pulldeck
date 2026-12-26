import path from 'node:path';
import type { Logger } from 'pino';
import { loadEnv, type DaemonEnv } from './config/env.js';
import { openDatabase, type Database } from './db/database.js';
import { AppRepository } from './db/repos/apps.js';
import { ConfigRepository } from './db/repos/config.js';
import { DeploymentRepository } from './db/repos/deployments.js';
import { MachineRepository } from './db/repos/machines.js';
import {
  AlertRepository,
  AuditRepository,
  BackupRepository,
  CleanupRepository,
  JobRepository,
  MetricsRepository,
  RouteRepository,
  SettingsRepository,
} from './db/repos/ops.js';
import { ApiTokenRepository, SessionRepository, UserRepository } from './db/repos/users.js';
import { createDockerRuntime, type DockerRuntime } from './docker/index.js';
import { EventBus } from './lib/events.js';
import { createLogger } from './lib/logger.js';
import { SecretBox } from './security/crypto.js';
import { AlertService } from './services/alerts.js';
import { AppService } from './services/apps.js';
import { AuditService } from './services/audit.js';
import { AuthService } from './services/auth.js';
import { AutoPullService, TimelineService } from './services/auto-pull.js';
import { BackupService } from './services/backups.js';
import { ConfigCenterService } from './services/config-center.js';
import { ContainerService } from './services/containers.js';
import { DeployEngine } from './services/deploy-engine.js';
import { DiskGovernanceService } from './services/disk-governance.js';
import { GitService } from './services/git.js';
import { MachineService } from './services/machines.js';
import { MetricsService } from './services/metrics.js';
import { CaddyService } from './services/proxy.js';
import { SelfUpdateService } from './services/self-update.js';
import { SettingsService } from './services/settings.js';
import { WatchdogService } from './services/watchdog.js';

export interface AppContext {
  env: DaemonEnv;
  logger: Logger;
  db: Database;
  bus: EventBus;
  box: SecretBox;
  repos: {
    users: UserRepository;
    sessions: SessionRepository;
    apiTokens: ApiTokenRepository;
    machines: MachineRepository;
    apps: AppRepository;
    deployments: DeploymentRepository;
    config: ConfigRepository;
    metrics: MetricsRepository;
    alerts: AlertRepository;
    audit: AuditRepository;
    cleanup: CleanupRepository;
    backups: BackupRepository;
    jobs: JobRepository;
    routes: RouteRepository;
    settings: SettingsRepository;
  };
  docker: DockerRuntime;
  settings: SettingsService;
  audit: AuditService;
  auth: AuthService;
  config: ConfigCenterService;
  apps: AppService;
  deploy: DeployEngine;
  proxy: CaddyService;
  metrics: MetricsService;
  alerts: AlertService;
  containers: ContainerService;
  disk: DiskGovernanceService;
  backups: BackupService;
  machines: MachineService;
  watchdog: WatchdogService;
  selfUpdate: SelfUpdateService;
  autoPull: AutoPullService;
  timeline: TimelineService;
  git: GitService;
  startedAt: number;
  /** Stop timers, drain deployments, close DB (used by SIGTERM + tests). */
  shutdown: (options?: { silent?: boolean }) => Promise<void>;
}

export interface CreateContextOptions {
  env?: Partial<DaemonEnv>;
  logger?: Logger;
  /** Test hook: use an in-memory DB and silent logger. */
  test?: boolean;
  /** Skip network-touching probes (docker ping) in unit tests. */
  docker?: DockerRuntime;
}

export async function createContext(options: CreateContextOptions = {}): Promise<AppContext> {
  const env = loadEnv({
    ...(options.test ? { dataDir: ':memory:' } : {}),
    ...options.env,
  });
  if (options.test) {
    env.dataDir = path.resolve(env.dataDir === ':memory:' ? path.join(process.cwd(), '.tmp-test-data') : env.dataDir);
  }

  const logger =
    options.logger ??
    createLogger({
      level: env.logLevel,
      ...(env.isTest || options.test ? { silent: true } : { dir: env.logDir, retainDays: env.logRetainDays, maxSize: env.logMaxSize }),
    });

  const dbFile = options.test ? ':memory:' : path.join(env.dataDir, 'pulldeck.db');
  const db = openDatabase(dbFile);

  const repos = {
    users: new UserRepository(db),
    sessions: new SessionRepository(db),
    apiTokens: new ApiTokenRepository(db),
    machines: new MachineRepository(db),
    apps: new AppRepository(db),
    deployments: new DeploymentRepository(db),
    config: new ConfigRepository(db),
    metrics: new MetricsRepository(db),
    alerts: new AlertRepository(db),
    audit: new AuditRepository(db),
    cleanup: new CleanupRepository(db),
    backups: new BackupRepository(db),
    jobs: new JobRepository(db),
    routes: new RouteRepository(db),
    settings: new SettingsRepository(db),
  };

  const bus = new EventBus();
  const box = new SecretBox(env.masterKey);
  const settings = new SettingsService(repos.settings, env);
  const audit = new AuditService(repos.audit);
  const auth = new AuthService(repos.users, repos.sessions, repos.apiTokens, settings, env);
  const config = new ConfigCenterService(repos.config, repos.apps, box, audit);
  const git = new GitService(path.join(env.dataDir, 'repos'), logger);

  const docker = options.docker ?? (await createDockerRuntime(env, logger));

  const proxy = new CaddyService({
    logger,
    settings,
    routes: repos.routes,
    apps: repos.apps,
    dataDir: env.dataDir,
    upstreamHost: env.probeHost,
    ...(env.consoleDomain ? { consoleDomain: env.consoleDomain } : {}),
    ...(env.consoleUpstream ? { consoleUpstream: env.consoleUpstream } : {}),
  });

  const appService = new AppService({
    apps: repos.apps,
    deployments: repos.deployments,
    config,
    docker,
    box,
    audit,
    settings,
    reservedPorts: [env.port, 2019, 80, 443],
    dataDir: env.dataDir,
  });

  const containers = new ContainerService({ logger, db, docker, bus, audit, dataDir: env.dataDir });
  const metrics = new MetricsService(env, settings, repos.metrics, docker, bus, logger);
  const alerts = new AlertService(repos.alerts, docker, metrics, settings, box, bus, audit, logger);

  const disk = new DiskGovernanceService({
    env,
    logger,
    db,
    cleanupRepo: repos.cleanup,
    apps: repos.apps,
    deployments: repos.deployments,
    docker,
    metrics,
    settings,
    audit,
    pruneContainerLogs: (cutoff) => containers.pruneLogs(cutoff),
  });

  const deploy = new DeployEngine({
    env,
    logger,
    apps: repos.apps,
    deployments: repos.deployments,
    config,
    appService,
    docker,
    git,
    settings,
    audit,
    bus,
    proxy,
    afterDeploy: async (app) => {
      await disk.afterDeploy(app);
    },
  });

  const backups = new BackupService({
    env,
    logger,
    backups: repos.backups,
    jobs: repos.jobs,
    apps: repos.apps,
    docker,
    audit,
    deployApp: async (appId, actor) => {
      deploy.start(appId, { rebuild: false, skipHealthcheck: false }, actor, 'cron');
    },
  });
  backups.runCleanup = async (kinds, keepVersions) => {
    await disk.runNow(kinds, keepVersions);
  };

  const machines = new MachineService({ logger, machines: repos.machines, box, audit });
  const watchdog = new WatchdogService({
    logger,
    apps: repos.apps,
    deployments: repos.deployments,
    docker,
    alerts,
    containers,
  });
  const selfUpdate = new SelfUpdateService({ env, logger, settings });
  const autoPull = new AutoPullService({
    logger,
    apps: repos.apps,
    deployments: repos.deployments,
    git,
    deploy,
  });
  const timeline = new TimelineService({
    audit: repos.audit,
    alerts: repos.alerts,
    deployments: repos.deployments,
  });

  const context: AppContext = {
    env,
    logger,
    db,
    bus,
    box,
    repos,
    docker,
    settings,
    audit,
    auth,
    config,
    apps: appService,
    deploy,
    proxy,
    metrics,
    alerts,
    containers,
    disk,
    backups,
    machines,
    watchdog,
    selfUpdate,
    autoPull,
    timeline,
    git,
    startedAt: Date.now(),
    shutdown: async (shutdownOptions = {}) => {
      watchdog.stop();
      metrics.stop();
      alerts.stop();
      disk.stop();
      backups.stop();
      autoPull.stop();
      selfUpdate.stop();
      await deploy.shutdown(15_000);
      docker.close?.();
      if (!shutdownOptions.silent) logger.info('shutdown complete');
      db.close();
    },
  };

  return context;
}

/**
 * Boot sequence for the running daemon:
 *  1. bootstrap the first admin user
 *  2. recover interrupted deployments
 *  3. init Caddy (managed or dry-run)
 *  4. start background services
 */
export async function startContext(context: AppContext): Promise<{ recovered: number; adminCreated: boolean }> {
  const bootstrap = context.auth.bootstrap();
  const recovery = await context.deploy.recover();
  await context.proxy.init();
  await context.containers.startAllFollowers();
  context.metrics.start();
  context.alerts.start();
  void context.watchdog.tick();
  context.autoPull.start();
  context.selfUpdate.start();
  context.backups.start();
  // Run one cleanup tick shortly after boot so stale data is collected promptly.
  const bootTimer = setTimeout(() => void context.disk.tick(), 15_000);
  bootTimer.unref?.();
  if (bootstrap.created) context.logger.warn({ username: bootstrap.username }, 'bootstrap admin user created — change the password');
  if (recovery.recovered > 0) context.logger.warn({ details: recovery.details }, 'recovered interrupted deployments');
  return { recovered: recovery.recovered, adminCreated: bootstrap.created };
}
