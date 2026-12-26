import type {
  ContainerDetail,
  ContainerStats,
  ContainerSummary,
  ImageSummary,
  LogEntry,
} from '@pulldeck/shared';

export interface ContainerSpec {
  name: string;
  image: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  ports: Array<{ containerPort: number; hostPort: number }>;
  volumes: Array<{ source: string; target: string; readOnly?: boolean }>;
  restartPolicy: string;
  logConfig: { driver: 'json-file' | 'local'; maxSize: string; maxFiles: number };
  /** Optional user-defined docker network to join (so sibling containers resolve each other). */
  network?: string;
  /** Network aliases for `network` (defaults to the container name). */
  networkAliases?: string[];
  command?: string[];
  healthcheck?: {
    test: string[];
    intervalMs: number;
    timeoutMs: number;
    retries: number;
    startPeriodMs: number;
  };
}

export interface PullProgress {
  status: string;
  id?: string;
  progress?: string;
}

export interface BuildRequest {
  /** Dockerfile path relative to context. */
  dockerfile: string;
  contextDir: string;
  tag: string;
  target?: string;
  args?: Record<string, string>;
}

export interface ExecHandle {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
  onData(listener: (chunk: string) => void): void;
  onExit(listener: (code: number | null) => void): void;
}

export interface DockerDiskUsage {
  imagesBytes: number;
  containersBytes: number;
  volumesBytes: number;
  buildCacheBytes: number;
}

export interface DockerRuntime {
  readonly mode: 'docker' | 'simulated';
  ping(): Promise<boolean>;

  listContainers(options?: { all?: boolean }): Promise<ContainerSummary[]>;
  getContainer(idOrName: string): Promise<ContainerDetail | undefined>;
  createContainer(spec: ContainerSpec): Promise<{ id: string }>;
  startContainer(id: string): Promise<void>;
  stopContainer(id: string): Promise<void>;
  restartContainer(id: string): Promise<void>;
  removeContainer(id: string, options?: { force?: boolean }): Promise<void>;
  /** Recent log lines (non-follow). */
  logs(id: string, options?: { tail?: number; since?: string }): Promise<LogEntry[]>;
  /** Follow new log lines; returns an unsubscribe function. */
  followLogs(id: string, listener: (entry: LogEntry) => void): () => void;
  stats(id: string): Promise<ContainerStats>;
  openExec(id: string, command: string, cols: number, rows: number): Promise<ExecHandle>;

  listImages(): Promise<ImageSummary[]>;
  pullImage(
    reference: string,
    onProgress?: (progress: PullProgress) => void,
    auth?: { username: string; password: string; serveraddress?: string },
  ): Promise<{ digest: string }>;
  /** Push a locally built image to a registry. */
  pushImage(reference: string, onProgress?: (progress: PullProgress) => void): Promise<void>;
  buildImage(request: BuildRequest, onLog?: (line: string) => void): Promise<{ digest: string }>;
  removeImage(id: string): Promise<void>;
  /** Resolve an image reference to its repo digest (registry id). */
  inspectImage(reference: string): Promise<{ id: string; digest: string; repoTags: string[] } | undefined>;
  pruneImages(): Promise<{ reclaimedBytes: number; removed: number }>;
  pruneBuilder(keepStorage: string): Promise<{ reclaimedBytes: number }>;
  diskUsage(): Promise<DockerDiskUsage>;
  /** Release driver resources (listeners, sockets) on daemon shutdown. */
  close?(): void;
}
