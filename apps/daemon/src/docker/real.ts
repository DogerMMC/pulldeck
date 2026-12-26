import Docker from 'dockerode';
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Logger } from 'pino';
import type {
  ContainerDetail,
  ContainerStats,
  ContainerSummary,
  ImageSummary,
  LogEntry,
} from '@pulldeck/shared';
import type {
  BuildRequest,
  ContainerSpec,
  DockerDiskUsage,
  DockerRuntime,
  ExecHandle,
  PullProgress,
} from './types.js';
import { parseSizeBytes } from './simulated.js';

const STDERR_FRAME = 2;

/** Decode Docker's multiplexed log frame format (`[type,0,0,0,size(4)] + payload`). */
function demuxBuffer(buffer: Buffer): Array<{ stream: 'stdout' | 'stderr'; text: string }> {
  const frames: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];
  let offset = 0;
  // Not multiplexed (Tty container or plain text): return as-is.
  if (buffer.length < 8 || buffer[0]! > 2 || buffer[1] !== 0 || buffer[2] !== 0 || buffer[3] !== 0) {
    return buffer.length > 0 ? [{ stream: 'stdout', text: buffer.toString('utf8') }] : [];
  }
  while (offset + 8 <= buffer.length) {
    const stream = buffer[offset] === STDERR_FRAME ? 'stderr' : 'stdout';
    const size = buffer.readUInt32BE(offset + 4);
    const start = offset + 8;
    const end = Math.min(start + size, buffer.length);
    frames.push({ stream, text: buffer.subarray(start, end).toString('utf8') });
    offset = start + size;
  }
  return frames;
}

/** Stateful demuxer for `follow` log streams. */
class FrameDemuxer {
  private pending = Buffer.alloc(0);
  private raw = false;

  constructor(private readonly onText: (stream: 'stdout' | 'stderr', text: string) => void) {}

  push(chunk: Buffer): void {
    if (this.raw) {
      this.onText('stdout', chunk.toString('utf8'));
      return;
    }
    this.pending = Buffer.concat([this.pending, chunk]);
    if (this.pending.length >= 8) {
      const looksFramed = this.pending[0]! <= 2 && this.pending[1] === 0 && this.pending[2] === 0 && this.pending[3] === 0;
      if (!looksFramed) {
        this.raw = true;
        const text = this.pending.toString('utf8');
        this.pending = Buffer.alloc(0);
        if (text) this.onText('stdout', text);
        return;
      }
    }
    while (this.pending.length >= 8) {
      const stream = this.pending[0] === STDERR_FRAME ? 'stderr' : 'stdout';
      const size = this.pending.readUInt32BE(4);
      if (this.pending.length < 8 + size) break;
      const text = this.pending.subarray(8, 8 + size).toString('utf8');
      this.pending = this.pending.subarray(8 + size);
      if (text) this.onText(stream, text);
    }
  }
}

interface ParsedLogLine {
  ts: string;
  stream: 'stdout' | 'stderr';
  message: string;
}

function parseTimestampedLines(stream: 'stdout' | 'stderr', text: string, fallbackTs: string): ParsedLogLine[] {
  const out: ParsedLogLine[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.length === 0) continue;
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s?(.*)$/.exec(line);
    if (match) out.push({ ts: match[1]!, stream, message: match[2] ?? '' });
    else out.push({ ts: fallbackTs, stream, message: line });
  }
  return out;
}

/** Normalise dockerode container states onto the shared enum. */
function normaliseState(state: string | undefined): ContainerSummary['state'] {
  switch ((state ?? '').toLowerCase()) {
    case 'running':
      return 'running';
    case 'exited':
      return 'exited';
    case 'paused':
      return 'paused';
    case 'created':
      return 'created';
    case 'restarting':
      return 'restarting';
    case 'dead':
      return 'dead';
    case 'removing':
      return 'removing';
    default:
      return 'unknown';
  }
}

/**
 * Real Docker engine driver: dockerode for queries/lifecycle, docker CLI for
 * builds and pruning (matches the roadmap's "dockerode + CLI subprocess" split).
 */
export function splitImageReference(reference: string): [string, string] {
  const digestIndex = reference.indexOf('@');
  if (digestIndex >= 0) return [reference.slice(0, digestIndex), reference.slice(digestIndex + 1)];
  const lastSlash = reference.lastIndexOf('/');
  const lastColon = reference.lastIndexOf(':');
  if (lastColon > lastSlash) return [reference.slice(0, lastColon), reference.slice(lastColon + 1)];
  return [reference, 'latest'];
}

export class DockerodeRuntime implements DockerRuntime {
  readonly mode = 'docker' as const;
  private readonly docker: Docker;

  constructor(
    options: { socketPath?: string; host?: string; port?: number },
    private readonly logger: Logger,
  ) {
    this.docker = new Docker(
      options.host
        ? { host: options.host, port: options.port ?? 2375, protocol: 'http' }
        : { socketPath: options.socketPath ?? (process.platform === 'win32' ? '//./pipe/docker_engine' : '/var/run/docker.sock') },
    );
  }

  async ping(): Promise<boolean> {
    try {
      await this.docker.ping();
      return true;
    } catch {
      return false;
    }
  }

  async listContainers(options: { all?: boolean } = {}): Promise<ContainerSummary[]> {
    const list = (await this.docker.listContainers({ all: options.all ?? true })) as Docker.ContainerInfo[];
    return list
      .map((info) => {
        const summary: ContainerSummary = {
          id: info.Id,
          name: (info.Names?.[0] ?? info.Id.slice(0, 12)).replace(/^\//, ''),
          image: info.Image,
          imageId: info.ImageID,
          state: normaliseState(info.State),
          status: info.Status,
          createdAt: new Date(info.Created * 1000).toISOString(),
          ports: (info.Ports ?? []).map((port) => ({
            privatePort: port.PrivatePort,
            type: (port.Type === 'udp' || port.Type === 'sctp' ? port.Type : 'tcp') as 'tcp' | 'udp' | 'sctp',
            ...(port.IP ? { ip: port.IP } : {}),
            ...(port.PublicPort ? { publicPort: port.PublicPort } : {}),
          })),
          labels: info.Labels ?? {},
        };
        if (summary.labels['pulldeck.app']) summary.appId = summary.labels['pulldeck.app'];
        return summary;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getContainer(idOrName: string): Promise<ContainerDetail | undefined> {
    try {
      const info = (await this.docker.getContainer(idOrName).inspect()) as Record<string, any>;
      const state = info.State ?? {};
      const config = info.Config ?? {};
      const hostConfig = info.HostConfig ?? {};
      const portBindings = hostConfig.PortBindings ?? {};
      const ports: ContainerSummary['ports'] = [];
      for (const [key, bindings] of Object.entries(portBindings as Record<string, Array<{ HostPort?: string; HostIp?: string }>>)) {
        const [privatePortRaw, typeRaw] = key.split('/');
        const privatePort = Number(privatePortRaw);
        if (!Number.isFinite(privatePort)) continue;
        for (const binding of bindings ?? []) {
          ports.push({
            privatePort,
            type: typeRaw === 'udp' ? 'udp' : 'tcp',
            ...(binding.HostPort ? { publicPort: Number(binding.HostPort) } : {}),
            ...(binding.HostIp ? { ip: binding.HostIp } : {}),
          });
        }
      }
      const detail: ContainerDetail = {
        id: info.Id as string,
        name: String(info.Name ?? '').replace(/^\//, ''),
        image: String(config.Image ?? ''),
        imageId: String(info.Image ?? ''),
        state: normaliseState(state.Status),
        status: String(state.Status ?? ''),
        createdAt: String(info.Created ?? new Date().toISOString()),
        ports,
        labels: (config.Labels ?? {}) as Record<string, string>,
        mounts: ((info.Mounts ?? []) as Array<Record<string, any>>).map((mount) => ({
          type: String(mount.Type ?? 'volume'),
          destination: String(mount.Destination ?? ''),
          readOnly: mount.RW === false,
          ...(mount.Source ? { source: String(mount.Source) } : {}),
        })),
        restartPolicy: String(hostConfig.RestartPolicy?.Name ?? 'no'),
        env: (config.Env ?? []) as string[],
        healthStatus: state.Health?.Status as string | undefined,
        ...(hostConfig.LogConfig?.Type
          ? {
              logConfig: {
                driver: String(hostConfig.LogConfig.Type),
                ...(hostConfig.LogConfig.Config?.['max-size']
                  ? { maxSize: String(hostConfig.LogConfig.Config['max-size']) }
                  : {}),
                ...(hostConfig.LogConfig.Config?.['max-file']
                  ? { maxFiles: Number(hostConfig.LogConfig.Config['max-file']) }
                  : {}),
              },
            }
          : {}),
        ...(hostConfig.NetworkMode && hostConfig.NetworkMode !== 'default'
          ? { network: String(hostConfig.NetworkMode) }
          : {}),
      };
      const networkSettings = info.NetworkSettings?.Networks as Record<string, { Aliases?: string[] }> | undefined;
      if (networkSettings) {
        const attached = Object.keys(networkSettings);
        if (attached.length > 0 && !detail.network) detail.network = attached[0];
        const aliases = attached[0] ? networkSettings[attached[0]]?.Aliases : undefined;
        if (aliases?.length) detail.networkAliases = aliases;
      }
      if (detail.labels['pulldeck.app']) detail.appId = detail.labels['pulldeck.app'];
      if (config.Cmd) detail.command = (config.Cmd as string[]).join(' ');
      if (config.Entrypoint) detail.entrypoint = (config.Entrypoint as string[]).join(' ');
      if (typeof state.ExitCode === 'number') detail.exitCode = state.ExitCode;
      if (state.StartedAt && state.StartedAt !== '0001-01-01T00:00:00Z') detail.startedAt = state.StartedAt;
      if (state.FinishedAt && state.FinishedAt !== '0001-01-01T00:00:00Z') detail.finishedAt = state.FinishedAt;
      return detail;
    } catch (error) {
      const statusCode = (error as { statusCode?: number }).statusCode;
      if (statusCode === 404) return undefined;
      throw error;
    }
  }

  async createContainer(spec: ContainerSpec): Promise<{ id: string }> {
    const portBindings: Record<string, Array<{ HostPort: string }>> = {};
    const exposedPorts: Record<string, Record<string, never>> = {};
    for (const port of spec.ports) {
      const key = `${port.containerPort}/tcp`;
      portBindings[key] = [{ HostPort: String(port.hostPort) }];
      exposedPorts[key] = {};
    }
    const binds = spec.volumes.map(
      (volume) => `${volume.source}:${volume.target}${volume.readOnly ? ':ro' : ''}`,
    );
    const createOptions: Docker.ContainerCreateOptions = {
      name: spec.name,
      Image: spec.image,
      Env: Object.entries(spec.env).map(([key, value]) => `${key}=${value}`),
      Labels: spec.labels,
      ExposedPorts: exposedPorts,
      ...(spec.command?.length ? { Cmd: spec.command } : {}),
      HostConfig: {
        PortBindings: portBindings,
        Binds: binds,
        RestartPolicy: { Name: spec.restartPolicy as Docker.HostConfig['RestartPolicy'] extends infer R ? R extends { Name: infer N } ? N : never : never },
        // Mandatory container log quota: max-size + max-file on every container we create.
        LogConfig: {
          Type: spec.logConfig.driver,
          Config: { 'max-size': spec.logConfig.maxSize, 'max-file': String(spec.logConfig.maxFiles) },
        },
        ...(spec.network ? { NetworkMode: spec.network } : {}),
      },
      ...(spec.network
        ? {
            NetworkingConfig: {
              EndpointsConfig: {
                [spec.network]: {
                  Aliases: spec.networkAliases?.length ? spec.networkAliases : [spec.name],
                },
              },
            },
          }
        : {}),
      ...(spec.healthcheck
        ? {
            Healthcheck: {
              Test: spec.healthcheck.test,
              Interval: spec.healthcheck.intervalMs * 1_000_000,
              Timeout: spec.healthcheck.timeoutMs * 1_000_000,
              Retries: spec.healthcheck.retries,
              StartPeriod: spec.healthcheck.startPeriodMs * 1_000_000,
            },
          }
        : {}),
    };
    const container = await this.docker.createContainer(createOptions);
    return { id: container.id };
  }

  async startContainer(id: string): Promise<void> {
    await this.docker.getContainer(id).start();
  }

  async stopContainer(id: string): Promise<void> {
    await this.docker.getContainer(id).stop({ t: 10 });
  }

  async restartContainer(id: string): Promise<void> {
    await this.docker.getContainer(id).restart({ t: 10 });
  }

  async removeContainer(id: string, options: { force?: boolean } = {}): Promise<void> {
    await this.docker.getContainer(id).remove({ force: options.force ?? false, v: false });
  }

  async logs(id: string, options: { tail?: number; since?: string } = {}): Promise<LogEntry[]> {
    const buffer = (await this.docker.getContainer(id).logs({
      stdout: true,
      stderr: true,
      timestamps: true,
      follow: false,
      tail: options.tail ?? 200,
      ...(options.since ? { since: Math.floor(Date.parse(options.since) / 1000) } : {}),
    })) as unknown as Buffer;
    const now = new Date().toISOString();
    const entries: LogEntry[] = [];
    for (const frame of demuxBuffer(buffer)) {
      for (const line of parseTimestampedLines(frame.stream, frame.text, now)) {
        entries.push({ ...line, containerId: id });
      }
    }
    return entries;
  }

  followLogs(id: string, listener: (entry: LogEntry) => void): () => void {
    let closed = false;
    let stream: NodeJS.ReadableStream | undefined;
    const demuxer = new FrameDemuxer((streamName, text) => {
      for (const line of parseTimestampedLines(streamName, text, new Date().toISOString())) {
        listener({ ...line, containerId: id });
      }
    });
    this.docker
      .getContainer(id)
      .logs({ stdout: true, stderr: true, timestamps: true, follow: true, tail: 20 })
      .then((result) => {
        if (closed) {
          (result as unknown as { destroy?: () => void }).destroy?.();
          return;
        }
        stream = result as unknown as NodeJS.ReadableStream;
        stream.on('data', (chunk: Buffer) => demuxer.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
        stream.on('error', () => undefined);
      })
      .catch((error) => this.logger.debug({ err: error, id }, 'log follow failed'));
    return () => {
      closed = true;
      (stream as unknown as { destroy?: () => void } | undefined)?.destroy?.();
    };
  }

  async stats(id: string): Promise<ContainerStats> {
    const raw = (await this.docker.getContainer(id).stats({ stream: false })) as unknown as Record<string, any>;
    const cpuDelta = (raw.cpu_stats?.cpu_usage?.total_usage ?? 0) - (raw.precpu_stats?.cpu_usage?.total_usage ?? 0);
    const systemDelta = (raw.cpu_stats?.system_cpu_usage ?? 0) - (raw.precpu_stats?.system_cpu_usage ?? 0);
    const cores = raw.cpu_stats?.online_cpus ?? raw.cpu_stats?.cpu_usage?.percpu_usage?.length ?? 1;
    const cpuPercent = systemDelta > 0 && cpuDelta > 0 ? (cpuDelta / systemDelta) * cores * 100 : 0;
    const memUsage = (raw.memory_stats?.usage ?? 0) - (raw.memory_stats?.stats?.cache ?? 0);
    const memLimit = raw.memory_stats?.limit ?? 0;
    let rx = 0;
    let tx = 0;
    for (const network of Object.values((raw.networks ?? {}) as Record<string, { rx_bytes?: number; tx_bytes?: number }>)) {
      rx += network.rx_bytes ?? 0;
      tx += network.tx_bytes ?? 0;
    }
    let blockRead = 0;
    let blockWrite = 0;
    for (const entry of (raw.blkio_stats?.io_service_bytes_recursive ?? []) as Array<{ op?: string; value?: number }>) {
      if (entry.op === 'Read' || entry.op === 'read') blockRead += entry.value ?? 0;
      if (entry.op === 'Write' || entry.op === 'write') blockWrite += entry.value ?? 0;
    }
    return {
      containerId: id,
      cpuPercent: Number(cpuPercent.toFixed(2)),
      memUsageBytes: Math.max(0, memUsage),
      memLimitBytes: memLimit,
      memPercent: memLimit > 0 ? Number(((Math.max(0, memUsage) / memLimit) * 100).toFixed(2)) : 0,
      netRxBytes: rx,
      netTxBytes: tx,
      blockReadBytes: blockRead,
      blockWriteBytes: blockWrite,
      pids: raw.pids_stats?.current ?? 0,
      ts: new Date().toISOString(),
    };
  }

  async openExec(id: string, command: string, cols: number, rows: number): Promise<ExecHandle> {
    const container = this.docker.getContainer(id);
    const exec = await container.exec({
      Cmd: ['/bin/sh', '-c', command],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
    });
    const stream = (await exec.start({ hijack: true, stdin: true, Tty: true })) as unknown as NodeJS.ReadWriteStream;
    const dataListeners: Array<(chunk: string) => void> = [];
    const exitListeners: Array<(code: number | null) => void> = [];
    stream.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const listener of dataListeners) listener(text);
    });
    stream.on('close', () => {
      void exec
        .inspect()
        .then((info) => {
          for (const listener of exitListeners) listener(info.ExitCode ?? null);
        })
        .catch(() => {
          for (const listener of exitListeners) listener(null);
        });
    });
    stream.on('error', () => undefined);
    void exec.resize({ h: rows, w: cols }).catch(() => undefined);
    return {
      write: (data: string) => {
        stream.write(data);
      },
      resize: (newCols: number, newRows: number) => {
        void exec.resize({ h: newRows, w: newCols }).catch(() => undefined);
      },
      close: () => {
        stream.end();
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
    const list = (await this.docker.listImages({ all: true })) as Docker.ImageInfo[];
    return list
      .map((info) => ({
        id: info.Id,
        repoTags: info.RepoTags ?? [],
        repoDigests: info.RepoDigests ?? [],
        sizeBytes: info.Size,
        createdAt: new Date(info.Created * 1000).toISOString(),
        containers: info.Containers ?? 0,
        dangling: !info.RepoTags || info.RepoTags.length === 0,
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async pullImage(
    reference: string,
    onProgress?: (progress: PullProgress) => void,
    auth?: { username: string; password: string; serveraddress?: string },
  ): Promise<{ digest: string }> {
    // dockerode's typed overloads lag the runtime signature: pull(repoTag, opts, auth)
    // returns a stream, and uth is the X-Registry-Auth payload.
    const pull = this.docker.pull.bind(this.docker) as (
      reference: string,
      options?: Record<string, unknown>,
      auth?: { username: string; password: string; serveraddress?: string },
    ) => Promise<NodeJS.ReadableStream>;
    const stream = auth ? await pull(reference, {}, auth) : await pull(reference);
    let lastError: string | undefined;
    await new Promise<void>((resolve, reject) => {
      let buffer = '';
      stream.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as { status?: string; id?: string; progress?: string; error?: string; errorDetail?: { message?: string } };
            if (parsed.error) {
              lastError = parsed.error;
              continue;
            }
            onProgress?.({
              status: parsed.status ?? '',
              ...(parsed.id ? { id: parsed.id } : {}),
              ...(parsed.progress ? { progress: parsed.progress } : {}),
            });
          } catch {
            // partial JSON line; ignore
          }
        }
      });
      stream.on('end', () => resolve());
      stream.on('error', (error: Error) => reject(error));
    });
    if (lastError) throw new Error(`docker pull failed: ${lastError}`);
    const inspected = await this.inspectImage(reference);
    return { digest: inspected?.digest ?? '' };
  }

  async pushImage(reference: string, onProgress?: (progress: PullProgress) => void): Promise<void> {
    const [image, tag = 'latest'] = splitImageReference(reference);
    const stream = (await this.docker.getImage(image).push({ tag })) as unknown as NodeJS.ReadableStream;
    let lastError: string | undefined;
    await new Promise<void>((resolve, reject) => {
      let buffer = '';
      stream.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as { status?: string; id?: string; progress?: string; error?: string };
            if (parsed.error) {
              lastError = parsed.error;
              continue;
            }
            onProgress?.({
              status: parsed.status ?? '',
              ...(parsed.id ? { id: parsed.id } : {}),
              ...(parsed.progress ? { progress: parsed.progress } : {}),
            });
          } catch {
            // ignore partial lines
          }
        }
      });
      stream.on('end', () => resolve());
      stream.on('error', (error: Error) => reject(error));
    });
    if (lastError) throw new Error(`docker push failed: ${lastError}`);
  }

  async buildImage(request: BuildRequest, onLog?: (line: string) => void): Promise<{ digest: string }> {
    // `-f` is resolved against the CLI cwd, so always pass an absolute Dockerfile path.
    const dockerfile = path.isAbsolute(request.dockerfile)
      ? request.dockerfile
      : path.join(request.contextDir, request.dockerfile);
    const args = ['build', '-f', dockerfile, '-t', request.tag];
    if (request.target) args.push('--target', request.target);
    for (const [key, value] of Object.entries(request.args ?? {})) args.push('--build-arg', `${key}=${value}`);
    args.push(request.contextDir);
    const tail: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const emit = (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          const text = line.trimEnd();
          if (!text) continue;
          onLog?.(text);
          tail.push(text);
          if (tail.length > 20) tail.shift();
        }
      };
      child.stdout.on('data', emit);
      child.stderr.on('data', emit);
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`docker build exited with code ${code}: ${tail.slice(-5).join(' | ')}`));
      });
    });
    const inspected = await this.inspectImage(request.tag);
    return { digest: inspected?.digest ?? '' };
  }

  async removeImage(id: string): Promise<void> {
    await this.docker.getImage(id).remove({ force: true });
  }

  async inspectImage(reference: string): Promise<{ id: string; digest: string; repoTags: string[] } | undefined> {
    try {
      const info = (await this.docker.getImage(reference).inspect()) as unknown as {
        Id: string;
        RepoDigests?: string[];
        RepoTags?: string[];
      };
      const digest = info.RepoDigests?.[0]?.split('@')[1] ?? info.Id;
      return { id: info.Id, digest, repoTags: info.RepoTags ?? [] };
    } catch {
      return undefined;
    }
  }

  async pruneImages(): Promise<{ reclaimedBytes: number; removed: number }> {
    const result = (await this.docker.pruneImages({ filters: { dangling: ['true'] } })) as unknown as {
      SpaceReclaimed?: number;
      ImagesDeleted?: unknown[] | null;
    };
    return { reclaimedBytes: result.SpaceReclaimed ?? 0, removed: result.ImagesDeleted?.length ?? 0 };
  }

  async pruneBuilder(keepStorage: string): Promise<{ reclaimedBytes: number }> {
    // dockerode's typings lag the Engine API here; `keep-storage` is a documented prune filter.
    const prune = this.docker.pruneBuilder.bind(this.docker) as (options: unknown) => Promise<{ SpaceReclaimed?: number }>;
    const result = await prune({ filters: { 'keep-storage': String(parseSizeBytes(keepStorage)) } });
    return { reclaimedBytes: result.SpaceReclaimed ?? 0 };
  }

  async diskUsage(): Promise<DockerDiskUsage> {
    const df = (await this.docker.df()) as unknown as {
      LayersSize?: number;
      Images?: Array<{ Size?: number }>;
      Containers?: Array<{ SizeRw?: number }>;
      Volumes?: Array<{ UsageData?: { Size?: number } }>;
      BuildCache?: Array<{ Size?: number }>;
    };
    const sum = (list: Array<{ Size?: number }> | undefined) => (list ?? []).reduce((acc, item) => acc + (item.Size ?? 0), 0);
    return {
      imagesBytes: sum(df.Images) || df.LayersSize || 0,
      containersBytes: (df.Containers ?? []).reduce((acc, item) => acc + (item.SizeRw ?? 0), 0),
      volumesBytes: (df.Volumes ?? []).reduce((acc, item) => acc + (item.UsageData?.Size ?? 0), 0),
      buildCacheBytes: sum(df.BuildCache),
    };
  }
}
