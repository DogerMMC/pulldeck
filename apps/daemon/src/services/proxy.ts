import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import type { AppConfig, CaddyStatus, ProxyRoute } from '@pulldeck/shared';
import type { Logger } from 'pino';
import type { AppRepository } from '../db/repos/apps.js';
import type { RouteRepository } from '../db/repos/ops.js';
import type { ProxySyncer } from './deploy-engine.js';
import type { SettingsService } from './settings.js';

export interface CaddyServiceDeps {
  logger: Logger;
  settings: SettingsService;
  routes: RouteRepository;
  apps: AppRepository;
  dataDir: string;
  /** Host Caddy should dial for app upstreams. Defaults to 127.0.0.1; use host.docker.internal in DoD. */
  upstreamHost?: string;
  /** Domain for the console itself (web panel); empty = not proxied by Caddy. */
  consoleDomain?: string;
  /** Upstream for the console domain, e.g. `host.docker.internal:8787`. */
  consoleUpstream?: string;
}

interface DesiredRoute {
  host: string;
  path: string;
  upstream: string;
  appId?: string;
  tls: boolean;
  /** Existing certificate on disk (skips ACME for this host). */
  certFile?: string;
  keyFile?: string;
}

const CERT_CACHE_TTL_MS = 5 * 60_000;

/**
 * Caddy integration through its Admin API (single binary, no Nginx).
 *  - managed: POST /load rebuilds the whole config atomically → zero-downtime route switch.
 *  - dry-run: no Caddy reachable; routes are still tracked in SQLite and a Caddyfile
 *    is written to `dataDir/caddy/Caddyfile` so the operator can apply it later.
 */
export class CaddyService implements ProxySyncer {
  private mode: 'managed' | 'dry-run' = 'dry-run';
  private available = false;
  private lastSyncAt: string | undefined;
  private lastSyncError: string | undefined;
  private certCache = new Map<string, { at: number; cert: NonNullable<ProxyRoute['certificate']> }>();
  private syncing: Promise<void> | undefined;

  constructor(private readonly deps: CaddyServiceDeps) {}

  async init(): Promise<void> {
    const settings = this.deps.settings.get().caddy;
    if (!settings.enabled) {
      this.mode = 'dry-run';
      this.available = false;
      return;
    }
    this.available = await this.ping();
    this.mode = this.available ? 'managed' : 'dry-run';
    if (this.available) {
      await this.syncAll().catch((error) => {
        this.lastSyncError = (error as Error).message;
        this.deps.logger.warn({ err: error }, 'initial caddy sync failed');
      });
    } else {
      this.deps.logger.info('Caddy admin API unreachable — reverse proxy runs in dry-run mode');
      this.writeDryRunFiles();
    }
  }

  isManaged(): boolean {
    return this.mode === 'managed';
  }

  private adminUrl(): string {
    return this.deps.settings.get().caddy.adminUrl.replace(/\/$/, '');
  }

  private async ping(): Promise<boolean> {
    try {
      const response = await fetch(`${this.adminUrl()}/config/`, {
        method: 'GET',
        signal: AbortSignal.timeout(2000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------- desired state

  private upstreamHost(): string {
    return this.deps.upstreamHost ?? '127.0.0.1';
  }

  private desiredRoutes(): DesiredRoute[] {
    const allocations = this.deps.apps.allocatedPorts();
    const out: DesiredRoute[] = [];
    // Console itself (optional): the web panel behind the same Caddy instance.
    if (this.deps.consoleDomain && this.deps.consoleUpstream) {
      out.push({ host: this.deps.consoleDomain, path: '/', upstream: this.deps.consoleUpstream, tls: true });
    }
    for (const app of this.deps.apps.list()) {
      if (!app.enabled || app.domains.length === 0) continue;
      const port = app.portMode === 'fixed' && app.hostPort ? app.hostPort : allocations.get(app.id);
      if (!port) continue;
      for (const domain of app.domains) {
        out.push({
          host: domain.host,
          path: domain.path || '/',
          upstream: `${this.upstreamHost()}:${port}`,
          appId: app.id,
          tls: domain.tls,
          ...(domain.certFile && domain.keyFile ? { certFile: domain.certFile, keyFile: domain.keyFile } : {}),
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- ProxySyncer

  async syncApp(app: AppConfig, hostPort: number): Promise<void> {
    // Persist the desired route immediately, then push the whole config to Caddy.
    this.upsertRoutesForApp(app, hostPort);
    if (this.mode === 'managed') {
      try {
        await this.syncAll();
      } catch (error) {
        this.lastSyncError = (error as Error).message;
        for (const domain of app.domains) {
          const existing = this.deps.routes.findByHostPath(domain.host, domain.path || '/');
          if (existing) {
            this.deps.routes.upsert({
              host: existing.host,
              path: existing.path,
              upstream: existing.upstream,
              appId: existing.appId ?? app.id,
              tls: existing.tls,
              status: 'error',
            });
          }
        }
        throw error;
      }
    } else {
      this.writeDryRunFiles();
    }
  }

  async removeApp(appId: string): Promise<void> {
    this.deps.routes.deleteByApp(appId);
    if (this.mode === 'managed') {
      await this.syncAll().catch((error) => {
        this.lastSyncError = (error as Error).message;
        this.deps.logger.warn({ err: error, appId }, 'caddy sync after app removal failed');
      });
    } else {
      this.writeDryRunFiles();
    }
  }

  private upsertRoutesForApp(app: AppConfig, hostPort: number): void {
    const keep = new Set<string>();
    for (const domain of app.domains) {
      const routePath = domain.path || '/';
      keep.add(`${domain.host}${routePath}`);
      this.deps.routes.upsert({
        host: domain.host,
        path: routePath,
        upstream: `${this.upstreamHost()}:${hostPort}`,
        appId: app.id,
        tls: domain.tls,
        status: this.mode === 'managed' ? 'active' : 'pending',
        lastSyncedAt: new Date().toISOString(),
      });
    }
    for (const route of this.deps.routes.list()) {
      if (route.appId === app.id && !keep.has(`${route.host}${route.path}`)) {
        this.deps.routes.delete(route.id);
      }
    }
  }

  // ---------------------------------------------------------------- full sync

  /** Rebuild the complete Caddy config from all desired routes and load it atomically. */
  async syncAll(): Promise<void> {
    if (this.syncing) return this.syncing;
    this.syncing = this.doSyncAll().finally(() => {
      this.syncing = undefined;
    });
    return this.syncing;
  }

  private async doSyncAll(): Promise<void> {
    const desired = this.desiredRoutes();
    const now = new Date().toISOString();

    // Keep the DB route table in sync with what apps actually declare.
    const wanted = new Set(desired.map((route) => `${route.host}${route.path}`));
    for (const existing of this.deps.routes.list()) {
      if (!wanted.has(`${existing.host}${existing.path}`) && existing.appId) {
        this.deps.routes.delete(existing.id);
      }
    }
    for (const route of desired) {
      this.deps.routes.upsert({
        host: route.host,
        path: route.path,
        upstream: route.upstream,
        appId: route.appId,
        tls: route.tls,
        status: this.mode === 'managed' ? 'active' : 'pending',
        lastSyncedAt: now,
      });
    }

    if (this.mode !== 'managed') {
      this.writeDryRunFiles();
      return;
    }

    const config = this.buildCaddyConfig(desired);
    const response = await fetch(`${this.adminUrl()}/load`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config, force: false }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`caddy /load failed (${response.status}): ${body.slice(0, 300)}`);
    }
    this.lastSyncAt = now;
    this.lastSyncError = undefined;
    this.deps.logger.info({ routes: desired.length }, 'caddy config loaded');
  }

  /** Caddy JSON config: one HTTP server on :80/:443, host-matched reverse_proxy routes. */
  buildCaddyConfig(routes: DesiredRoute[]): Record<string, unknown> {
    const settings = this.deps.settings.get().caddy;
    const routesJson = routes
      .slice()
      .sort((a, b) => b.path.length - a.path.length)
      .map((route) => ({
        match: [
          {
            host: [route.host],
            ...(route.path !== '/' ? { path: [`${route.path.replace(/\/$/, '')}/*`, route.path] } : {}),
          },
        ],
        handle: [
          {
            handler: 'reverse_proxy',
            upstreams: [{ dial: route.upstream }],
            headers: {
              request: { set: { 'X-Forwarded-Host': ['{http.request.host}'] } },
            },
          },
        ],
        terminal: true,
      }));

    const config: Record<string, unknown> = {
      admin: { listen: this.adminUrl().replace(/^https?:\/\//, '') },
      apps: {
        http: {
          servers: {
            pulldeck: {
              listen: [':80', ':443'],
              routes: routesJson,
              tls_connection_policies: [{}],
              automatic_https: { disable: false },
            },
          },
        },
      },
    };

    // Custom certificates: routes whose domain declares certFile/keyFile load the PEM
    // from disk and skip ACME for that host (covers certs already present on the server).
    const custom = routes.filter((route) => route.tls && route.certFile && route.keyFile);
    const acmeHosts = routes.filter((route) => route.tls && !(route.certFile && route.keyFile)).map((route) => route.host);
    const appsConfig = config.apps as { tls?: Record<string, unknown>; [key: string]: unknown };
    const tlsConfig: Record<string, unknown> = {};

    if (custom.length > 0) {
      const byPair = new Map<string, string[]>();
      for (const route of custom) {
        const key = `${route.certFile}|${route.keyFile}`;
        const list = byPair.get(key) ?? [];
        list.push(route.host);
        byPair.set(key, list);
      }
      tlsConfig.certificates = {
        load_files: [...byPair.entries()].map(([key]) => {
          const [certificate, keyFile] = key.split('|') as [string, string];
          return { certificate, key: keyFile, tags: ['pulldeck'] };
        }),
      };
      // Bind custom-cert hosts to the loaded certificate via a catch-all automation skip.
      tlsConfig.automation = {
        policies: [
          ...(acmeHosts.length > 0
            ? [{ subjects: acmeHosts, issuers: [{ module: 'acme', ...(settings.email ? { email: settings.email } : {}) }] }]
            : []),
          { subjects: custom.map((route) => route.host), on_demand: false, disable: true },
        ],
      };
    } else if (settings.email && acmeHosts.length > 0) {
      tlsConfig.automation = {
        policies: [{ subjects: acmeHosts, issuers: [{ module: 'acme', email: settings.email }] }],
      };
    }

    if (Object.keys(tlsConfig).length > 0) {
      appsConfig.tls = tlsConfig;
    }
    return config;
  }

  /** Human-readable Caddyfile for dry-run deployments / manual apply. */
  renderCaddyfile(routes: DesiredRoute[]): string {
    const settings = this.deps.settings.get().caddy;
    const lines: string[] = ['{', `  admin ${this.adminUrl()}`, ...(settings.email ? [`  email ${settings.email}`] : []), '}', ''];
    for (const route of routes) {
      const site = route.tls ? route.host : `http://${route.host}`;
      lines.push(`${site} {`);
      if (route.tls && route.certFile && route.keyFile) {
        lines.push(`  tls ${route.certFile} ${route.keyFile}`);
      }
      if (route.path !== '/') lines.push(`  handle_path ${route.path}* {`);
      lines.push(`    reverse_proxy ${route.upstream}`);
      if (route.path !== '/') lines.push('  }');
      lines.push('}', '');
    }
    return lines.join('\n');
  }

  private writeDryRunFiles(): void {
    const dir = path.join(this.deps.dataDir, 'caddy');
    try {
      fs.mkdirSync(dir, { recursive: true });
      const routes = this.desiredRoutes();
      fs.writeFileSync(path.join(dir, 'Caddyfile'), this.renderCaddyfile(routes), 'utf8');
      fs.writeFileSync(path.join(dir, 'caddy.json'), JSON.stringify(this.buildCaddyConfig(routes), null, 2), 'utf8');
    } catch (error) {
      this.deps.logger.warn({ err: error }, 'could not write dry-run caddy files');
    }
  }

  // ---------------------------------------------------------------- status / certs

  async status(): Promise<CaddyStatus> {
    const status: CaddyStatus = {
      mode: this.mode,
      available: this.mode === 'managed' ? await this.ping() : false,
      adminUrl: this.adminUrl(),
      routeCount: this.deps.routes.list().length,
    };
    if (this.lastSyncAt) status.lastSyncAt = this.lastSyncAt;
    if (this.lastSyncError) status.lastSyncError = this.lastSyncError;
    return status;
  }

  /** Refresh certificate metadata for active routes (TLS handshake to the domain). */
  async refreshCertificates(): Promise<void> {
    if (this.mode !== 'managed') return;
    for (const route of this.deps.routes.list()) {
      if (!route.tls) continue;
      const cached = this.certCache.get(route.host);
      if (cached && Date.now() - cached.at < CERT_CACHE_TTL_MS) continue;
      const cert = await this.probeCertificate(route.host);
      if (cert) {
        this.certCache.set(route.host, { at: Date.now(), cert });
        this.deps.routes.upsert({
          host: route.host,
          path: route.path,
          upstream: route.upstream,
          ...(route.appId ? { appId: route.appId } : {}),
          tls: route.tls,
          status: route.status,
          certificate: cert,
          ...(route.lastSyncedAt ? { lastSyncedAt: route.lastSyncedAt } : {}),
        });
      }
    }
  }

  async listRoutes(): Promise<ProxyRoute[]> {
    await this.refreshCertificates().catch(() => undefined);
    return this.deps.routes.list();
  }

  private probeCertificate(host: string): Promise<NonNullable<ProxyRoute['certificate']> | undefined> {
    return new Promise((resolve) => {
      const socket = tls.connect(
        { host, port: 443, servername: host, rejectUnauthorized: false, timeout: 3000 },
        () => {
          try {
            const cert = socket.getPeerCertificate();
            socket.end();
            if (!cert || !cert.valid_to) {
              resolve({ status: 'unknown' });
              return;
            }
            const notAfter = new Date(cert.valid_to);
            const daysRemaining = Math.floor((notAfter.getTime() - Date.now()) / 86_400_000);
            resolve({
              subject: (Array.isArray(cert.subject?.CN) ? cert.subject?.CN[0] : cert.subject?.CN) ?? host,
              issuer: (Array.isArray(cert.issuer?.O) ? cert.issuer?.O[0] : cert.issuer?.O) ?? (Array.isArray(cert.issuer?.CN) ? cert.issuer?.CN[0] : cert.issuer?.CN) ?? undefined,
              notAfter: notAfter.toISOString(),
              daysRemaining,
              status: daysRemaining < 0 ? 'invalid' : daysRemaining < 14 ? 'expiring' : 'valid',
            });
          } catch {
            resolve({ status: 'unknown' });
          }
        },
      );
      socket.once('error', () => resolve(undefined));
      socket.once('timeout', () => {
        socket.destroy();
        resolve(undefined);
      });
    });
  }
}
