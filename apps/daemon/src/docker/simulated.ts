import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ContainerDetail,
  ContainerStats,
  ContainerSummary,
  ImageSummary,
  LogEntry,
} from '@pulldeck/shared';
import type { Logger } from 'pino';
import type {
  BuildRequest,
  ContainerSpec,
  DockerDiskUsage,
  DockerRuntime,
  ExecHandle,
  PullProgress,
} from './types.js';

interface SimContainer {
  id: string;
  name: string;
  image: string;
  imageId: string;
  state: ContainerSummary['state'];
  status: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number;
  spec: ContainerSpec;
  cpuBase: number;
  memBase: number;
}

interface SimImage {
  id: string;
  repoTags: string[];
  repoDigests: string[];
  sizeBytes: number;
  createdAt: string;
}

interface SimState {
  containers: SimContainer[];
  images: SimImage[];
  logs: Record<string, Array<{ ts: string; stream: 'stdout' | 'stderr'; message: string }>>;
  buildCacheBytes: number;
}

function shortHash(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 64);
}

/**
 * In-memory Docker stand-in used when the Docker engine is unavailable
 * (CI, Windows dev boxes, tests). It mirrors the real runtime's contract so
 * the deploy state machine, health checks, metrics and WS streaming all run.
 * State is persisted to `stateFile` so restarts behave like a real daemon.
 */
export class SimulatedDockerRuntime implements DockerRuntime {
  readonly mode = 'simulated' as const;
  private state: SimState;
  private followers = new Map<string, Set<(entry: LogEntry) => void>>();
  private saveTimer: NodeJS.Timeout | undefined;
  /** Real TCP listeners bound to published host ports so healthchecks/proxies work offline. */
  private listeners = new Map<string, import('node:http').Server>();

  constructor(
    private readonly stateFile: string,
    private readonly logger: Logger,
  ) {
    this.state = this.load();
    this.reconcile();
  }

  private load(): SimState {
    try {
      if (fs.existsSync(this.stateFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as SimState;
        if (parsed && Array.isArray(parsed.containers) && Array.isArray(parsed.images)) {
          parsed.logs ??= {};
          parsed.buildCacheBytes ??= 0;
          return parsed;
        }
      }
    } catch (error) {
      this.logger.warn({ err: error }, 'failed to load simulated docker state; starting fresh');
    }
    return { containers: [], images: [], logs: {}, buildCacheBytes: 0 };
  }

  private save(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      try {
        fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
        fs.writeFileSync(this.stateFile, JSON.stringify(this.state));
      } catch (error) {
        this.logger.warn({ err: error }, 'failed to persist simulated docker state');
      }
    }, 50);
    this.saveTimer.unref?.();
  }

  /** Containers left "running" by a crash are restarted, like Docker's restart policy. */
  private reconcile(): void {
    let changed = false;
    for (const container of this.state.containers) {
      if (container.state === 'running' && !container.startedAt) {
        container.state = 'exited';
        container.finishedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) this.save();
  }

  async ping(): Promise<boolean> {
    return true;
  }

  private toSummary(container: SimContainer): ContainerSummary {
    const summary: ContainerSummary = {
      id: container.id,
      name: container.name,
      image: container.image,
      imageId: container.imageId,
      state: container.state,
      status: container.status,
      createdAt: container.createdAt,
      ports: container.spec.ports.map((port) => ({
        privatePort: port.containerPort,
        publicPort: port.hostPort,
        type: 'tcp',
      })),
      labels: container.spec.labels,
    };
    if (container.spec.labels['pulldeck.app']) summary.appId = container.spec.labels['pulldeck.app'];
    return summary;
  }

  async listContainers(options: { all?: boolean } = {}): Promise<ContainerSummary[]> {
    return this.state.containers
      .filter((container) => (options.all ? true : container.state === 'running'))
      .map((container) => this.toSummary(container))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private find(idOrName: string): SimContainer | undefined {
    return this.state.containers.find(
      (container) =>
        container.id === idOrName ||
        container.name === idOrName ||
        container.name === idOrName.replace(/^\//, '') ||
        container.id.startsWith(idOrName),
    );
  }

  async getContainer(idOrName: string): Promise<ContainerDetail | undefined> {
    const container = this.find(idOrName);
    if (!container) return undefined;
    const detail: ContainerDetail = {
      ...this.toSummary(container),
      mounts: container.spec.volumes.map((volume) => ({
        type: volume.source.startsWith('/') ? 'bind' : 'volume',
        source: volume.source,
        destination: volume.target,
        readOnly: volume.readOnly ?? false,
      })),
      restartPolicy: container.spec.restartPolicy,
      env: Object.entries(container.spec.env).map(([key, value]) => `${key}=${value}`),
      healthStatus: container.state === 'running' ? 'healthy' : 'none',
      logConfig: {
        driver: container.spec.logConfig.driver,
        maxSize: container.spec.logConfig.maxSize,
        maxFiles: container.spec.logConfig.maxFiles,
      },
      ...(container.spec.network ? { network: container.spec.network } : {}),
      ...(container.spec.networkAliases?.length ? { networkAliases: container.spec.networkAliases } : {}),
    };
    if (container.spec.command?.length) detail.command = container.spec.command.join(' ');
    if (container.startedAt) detail.startedAt = container.startedAt;
    if (container.finishedAt) detail.finishedAt = container.finishedAt;
    if (container.exitCode !== undefined) detail.exitCode = container.exitCode;
    return detail;
  }

  private appendLog(container: SimContainer, message: string, stream: 'stdout' | 'stderr' = 'stdout'): void {
    const entry = { ts: new Date().toISOString(), stream, message };
    const list = this.state.logs[container.id] ?? [];
    list.push(entry);
    if (list.length > 2000) list.splice(0, list.length - 2000);
    this.state.logs[container.id] = list;
    const listeners = this.followers.get(container.id);
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener({ ...entry, containerId: container.id });
        } catch {
          // ignore listener errors
        }
      }
    }
  }

  async createContainer(spec: ContainerSpec): Promise<{ id: string }> {
    if (this.state.containers.some((container) => container.name === spec.name)) {
      throw new Error(`container name ${spec.name} is already in use`);
    }
    const id = shortHash(`${spec.name}:${spec.image}:${randomUUID()}`);
    const image = this.state.images.find(
      (candidate) =>
        candidate.repoTags.includes(spec.image) ||
        candidate.repoDigests.some((digest) => digest.endsWith(`@${spec.image}`)),
    );
    const container: SimContainer = {
      id,
      name: spec.name,
      image: spec.image,
      imageId: image?.id ?? shortHash(spec.image).slice(0, 12),
      state: 'created',
      status: 'Created',
      createdAt: new Date().toISOString(),
      spec,
      cpuBase: 2 + (Number.parseInt(id.slice(0, 4), 16) % 1800) / 100,
      memBase: 40 + (Number.parseInt(id.slice(4, 8), 16) % 6000) / 100,
    };
    this.state.containers.push(container);
    this.appendLog(
      container,
      `container ${spec.name} created from ${spec.image}${spec.network ? ` on network ${spec.network}` : ''}`,
    );
    this.save();
    return { id };
  }

  async startContainer(id: string): Promise<void> {
    const container = this.find(id);
    if (!container) throw new Error(`no such container: ${id}`);
    if (container.state === 'running') return;
    container.state = 'running';
    container.status = 'Up';
    container.startedAt = new Date().toISOString();
    container.finishedAt = undefined;
    container.exitCode = undefined;
    this.appendLog(container, `starting ${container.name}`);
    this.appendLog(container, `listening on container port ${container.spec.ports[0]?.containerPort ?? 80}`);
    await this.listen(container);
    this.save();
  }

  /** Bind a tiny HTTP responder on every published host port (stands in for the app process). */
  private async listen(container: SimContainer): Promise<void> {
    for (const port of container.spec.ports) {
      const key = `${container.id}:${port.hostPort}`;
      if (this.listeners.has(key)) continue;
      const server = http.createServer((request, response) => {
        const url = request.url ?? '/';
        if (url.startsWith('/health') || url === '/' || url.startsWith('/healthz')) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ status: 'ok', container: container.name, image: container.image }));
          return;
        }
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'not found' }));
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port.hostPort, '127.0.0.1', () => resolve());
      });
      this.listeners.set(key, server);
    }
  }

  private unlisten(containerId: string): void {
    for (const [key, server] of [...this.listeners.entries()]) {
      if (!key.startsWith(`${containerId}:`)) continue;
      server.close();
      this.listeners.delete(key);
    }
  }

  /** Close every simulated port listener (daemon shutdown / test teardown). */
  close(): void {
    for (const server of this.listeners.values()) server.close();
    this.listeners.clear();
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
  }

  async stopContainer(id: string): Promise<void> {
    const container = this.find(id);
    if (!container) throw new Error(`no such container: ${id}`);
    if (container.state !== 'running') return;
    container.state = 'exited';
    container.status = 'Exited (0)';
    container.finishedAt = new Date().toISOString();
    container.exitCode = 0;
    this.unlisten(container.id);
    this.appendLog(container, `container ${container.name} stopped`);
    this.save();
  }

  async restartContainer(id: string): Promise<void> {
    await this.stopContainer(id);
    await this.startContainer(id);
  }

  async removeContainer(id: string, options: { force?: boolean } = {}): Promise<void> {
    const container = this.find(id);
    if (!container) throw new Error(`no such container: ${id}`);
    if (container.state === 'running' && !options.force) {
      throw new Error(`container ${container.name} is running; stop it first or force`);
    }
    this.unlisten(container.id);
    this.state.containers = this.state.containers.filter((candidate) => candidate.id !== container.id);
    delete this.state.logs[container.id];
    this.followers.delete(container.id);
    this.save();
  }

  async logs(id: string, options: { tail?: number; since?: string } = {}): Promise<LogEntry[]> {
    const container = this.find(id);
    if (!container) return [];
    let entries = this.state.logs[container.id] ?? [];
    if (options.since) {
      const since = Date.parse(options.since);
      entries = entries.filter((entry) => Date.parse(entry.ts) >= since);
    }
    const tail = options.tail ?? 200;
    return entries.slice(-tail).map((entry) => ({ ...entry, containerId: container.id }));
  }

  followLogs(id: string, listener: (entry: LogEntry) => void): () => void {
    const container = this.find(id);
    if (!container) return () => undefined;
    const set = this.followers.get(container.id) ?? new Set();
    set.add(listener);
    this.followers.set(container.id, set);
    return () => {
      set.delete(listener);
    };
  }

  async stats(id: string): Promise<ContainerStats> {
    const container = this.find(id);
    if (!container) throw new Error(`no such container: ${id}`);
    const tick = Date.now() / 1000;
    const running = container.state === 'running';
    const cpuPercent = running ? Math.max(0.1, container.cpuBase + Math.sin(tick / 7 + container.cpuBase) * 3) : 0;
    const memLimit = 512 * 1024 * 1024;
    const memUsage = running ? Math.round(memLimit * (container.memBase / 100)) : 0;
    return {
      containerId: container.id,
      name: container.name,
      cpuPercent: Number(cpuPercent.toFixed(2)),
      memUsageBytes: memUsage,
      memLimitBytes: memLimit,
      memPercent: Number(((memUsage / memLimit) * 100).toFixed(2)),
      netRxBytes: running ? Math.round(1024 * 1024 * (1 + (container.cpuBase % 5))) : 0,
      netTxBytes: running ? Math.round(512 * 1024 * (1 + (container.memBase % 3))) : 0,
      blockReadBytes: 0,
      blockWriteBytes: running ? 4096 * 4 : 0,
      pids: running ? 3 + (container.cpuBase % 4) : 0,
      ts: new Date().toISOString(),
    };
  }

  async openExec(id: string, command: string, _cols: number, _rows: number): Promise<ExecHandle> {
    const container = this.find(id);
    if (!container) throw new Error(`no such container: ${id}`);
    const dataListeners: Array<(chunk: string) => void> = [];
    const exitListeners: Array<(code: number | null) => void> = [];
    const emit = (text: string) => {
      for (const listener of dataListeners) listener(text);
    };
    // Emit the banner on the next tick so the caller can attach its data listener first.
    setTimeout(() => {
      emit(`# simulated exec in ${container.name} (${container.image})\r\n$ ${command}\r\n`);
    }, 0);
    return {
      write: (data: string) => {
        const clean = data.replaceAll('\r', '').trim();
        if (!clean) return;
        emit(`$ ${clean}\r\n`);
        if (clean === 'exit') {
          for (const listener of exitListeners) listener(0);
          return;
        }
        emit(`simulated output for: ${clean}\r\n`);
      },
      resize: () => undefined,
      close: () => {
        for (const listener of exitListeners) listener(0);
      },
      onData: (listener) => {
        dataListeners.push(listener);
      },
      onExit: (listener) => {
        exitListeners.push(listener);
      },
    };
  }

  async listImages(): Promise<ImageSummary[]> {
    return this.state.images
      .map((image) => ({
        id: image.id,
        repoTags: image.repoTags,
        repoDigests: image.repoDigests,
        sizeBytes: image.sizeBytes,
        createdAt: image.createdAt,
        containers: this.state.containers.filter((container) => container.imageId === image.id).length,
        dangling: image.repoTags.length === 0,
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async pullImage(
    reference: string,
    onProgress?: (progress: PullProgress) => void,
    auth?: { username: string; password: string; serveraddress?: string },
  ): Promise<{ digest: string }> {
    void auth;
    const digest = `sha256:${shortHash(reference)}`;
    const existing = this.state.images.find((image) => image.repoTags.includes(reference));
    if (!existing) {
      const tag = reference.includes(':') || reference.includes('@') ? reference : `${reference}:latest`;
      this.state.images.push({
        id: shortHash(`image:${reference}`).slice(0, 12),
        repoTags: [tag],
        repoDigests: [`${tag.split(':')[0]}@${digest}`],
        sizeBytes: 20 * 1024 * 1024 + (Number.parseInt(digest.slice(7, 11), 16) % 80) * 1024 * 1024,
        createdAt: new Date().toISOString(),
      });
      onProgress?.({ status: 'Pulling from simulated registry', id: reference });
      onProgress?.({ status: 'Download complete', id: digest.slice(0, 19) });
      onProgress?.({ status: 'Pull complete', id: digest.slice(0, 19) });
      this.save();
    }
    return { digest };
  }

  async pushImage(reference: string, onProgress?: (progress: PullProgress) => void): Promise<void> {
    onProgress?.({ status: 'Pushing to simulated registry', id: reference });
    onProgress?.({ status: 'Pushed', id: reference });
  }

  async buildImage(request: BuildRequest, onLog?: (line: string) => void): Promise<{ digest: string }> {
    onLog?.('simulated build: resolving build context');
    onLog?.(`simulated build: dockerfile=${request.dockerfile} target=${request.target ?? 'default'}`);
    this.state.buildCacheBytes += 64 * 1024 * 1024;
    onLog?.(`simulated build: tagging ${request.tag}`);
    const digest = `sha256:${shortHash(`built:${request.tag}:${Date.now()}`)}`;
    const repo = request.tag.split(':')[0] ?? request.tag;
    this.state.images.push({
      id: shortHash(`built:${request.tag}`).slice(0, 12),
      repoTags: [request.tag],
      repoDigests: [`${repo}@${digest}`],
      sizeBytes: 30 * 1024 * 1024,
      createdAt: new Date().toISOString(),
    });
    this.save();
    return { digest };
  }

  async removeImage(id: string): Promise<void> {
    this.state.images = this.state.images.filter((image) => image.id !== id && !image.repoTags.includes(id));
    this.save();
  }

  async inspectImage(reference: string): Promise<{ id: string; digest: string; repoTags: string[] } | undefined> {
    const image = this.state.images.find(
      (candidate) =>
        candidate.repoTags.includes(reference) ||
        candidate.repoDigests.some((digest) => digest.endsWith(reference)) ||
        candidate.id === reference,
    );
    if (!image) return undefined;
    const digest = image.repoDigests[0]?.split('@')[1] ?? `sha256:${image.id}`;
    return { id: image.id, digest, repoTags: image.repoTags };
  }

  async pruneImages(): Promise<{ reclaimedBytes: number; removed: number }> {
    const dangling = this.state.images.filter((image) => image.repoTags.length === 0);
    const reclaimed = dangling.reduce((sum, image) => sum + image.sizeBytes, 0);
    this.state.images = this.state.images.filter((image) => image.repoTags.length > 0);
    this.save();
    return { reclaimedBytes: reclaimed, removed: dangling.length };
  }

  async pruneBuilder(keepStorage: string): Promise<{ reclaimedBytes: number }> {
    const limit = parseSizeBytes(keepStorage);
    const reclaimed = Math.max(0, this.state.buildCacheBytes - limit);
    this.state.buildCacheBytes = Math.min(this.state.buildCacheBytes, limit);
    this.save();
    return { reclaimedBytes: reclaimed };
  }

  async diskUsage(): Promise<DockerDiskUsage> {
    return {
      imagesBytes: this.state.images.reduce((sum, image) => sum + image.sizeBytes, 0),
      containersBytes: this.state.containers.length * 1024 * 1024,
      volumesBytes: 0,
      buildCacheBytes: this.state.buildCacheBytes,
    };
  }
}

export function parseSizeBytes(value: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([kmgt]?)b?$/i.exec(value.trim());
  if (!match) return 0;
  const amount = Number(match[1]);
  const unit = (match[2] ?? '').toLowerCase();
  const factor = unit === 'k' ? 1024 : unit === 'm' ? 1024 ** 2 : unit === 'g' ? 1024 ** 3 : unit === 't' ? 1024 ** 4 : 1;
  return Math.round(amount * factor);
}
