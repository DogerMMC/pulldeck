import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import si from 'systeminformation';
import type { ContainerStats, HostMetrics, MetricPoint, MetricSeries, MetricsRange } from '@pulldeck/shared';
import type { Logger } from 'pino';
import type { DaemonEnv } from '../config/env.js';
import type { MetricsRepository } from '../db/repos/ops.js';
import { parseJson } from '../db/database.js';
import type { DockerRuntime } from '../docker/types.js';
import type { EventBus } from '../lib/events.js';
import type { SettingsService } from './settings.js';

export interface HostSample extends HostMetrics {
  tsMs: number;
}

const RANGE_MS: Record<MetricsRange, number> = {
  '1h': 3_600_000,
  '6h': 21_600_000,
  '24h': 86_400_000,
  '7d': 604_800_000,
  '30d': 2_592_000_000,
};

const FIVE_MIN_MS = 5 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;

interface BucketAccumulator {
  ts: number;
  count: number;
  sum: Record<string, number>;
}

/**
 * Metrics pipeline:
 *   collect host (5s) + container stats (10s) → raw tables
 *   rollup: raw (24h) → 5-min buckets (7d) → 1-hour buckets (30d)
 *   push latest snapshot on the event bus → `/ws/metrics`
 */
export class MetricsService {
  private hostTimer: NodeJS.Timeout | undefined;
  private containerTimer: NodeJS.Timeout | undefined;
  private rollupTimer: NodeJS.Timeout | undefined;
  private latestHost: HostSample | undefined;
  private latestContainers = new Map<string, ContainerStats>();
  private hostIntervalMs: number;
  private containerIntervalMs: number;
  private retention: { rawHours: number; fiveMinDays: number; hourlyDays: number };
  private lastNet: { rx: number; tx: number; at: number } | undefined;
  private collectingHost = false;
  private collectingContainers = false;

  constructor(
    private readonly env: DaemonEnv,
    private readonly settings: SettingsService,
    private readonly repo: MetricsRepository,
    private readonly docker: DockerRuntime,
    private readonly bus: EventBus,
    private readonly logger: Logger,
  ) {
    const monitoring = settings.get().monitoring;
    this.hostIntervalMs = monitoring.hostIntervalMs;
    this.containerIntervalMs = monitoring.containerIntervalMs;
    this.retention = { ...monitoring.retention };
    settings.onReload((next) => {
      this.hostIntervalMs = next.monitoring.hostIntervalMs;
      this.containerIntervalMs = next.monitoring.containerIntervalMs;
      this.retention = { ...next.monitoring.retention };
      this.restartTimers();
    });
  }

  start(): void {
    this.restartTimers();
    void this.collectHost();
    void this.collectContainers();
  }

  private restartTimers(): void {
    this.stop();
    this.hostTimer = setInterval(() => void this.collectHost(), this.hostIntervalMs);
    this.containerTimer = setInterval(() => void this.collectContainers(), this.containerIntervalMs);
    this.rollupTimer = setInterval(() => this.rollup(), 60_000);
    this.hostTimer.unref?.();
    this.containerTimer.unref?.();
    this.rollupTimer.unref?.();
  }

  stop(): void {
    if (this.hostTimer) clearInterval(this.hostTimer);
    if (this.containerTimer) clearInterval(this.containerTimer);
    if (this.rollupTimer) clearInterval(this.rollupTimer);
    this.hostTimer = undefined;
    this.containerTimer = undefined;
    this.rollupTimer = undefined;
  }

  // ---------------------------------------------------------------- collection

  async collectHost(): Promise<HostSample | undefined> {
    if (this.collectingHost) return undefined;
    this.collectingHost = true;
    try {
      const [load, mem, fsSizes, net, time] = await Promise.all([
        si.currentLoad(),
        si.mem(),
        si.fsSize(),
        si.networkStats(),
        si.time(),
      ]);
      const rx = net.reduce((sum, item) => sum + (item.rx_bytes ?? 0), 0);
      const tx = net.reduce((sum, item) => sum + (item.tx_bytes ?? 0), 0);
      const now = Date.now();
      let rxRate = 0;
      let txRate = 0;
      if (this.lastNet && now > this.lastNet.at) {
        const seconds = (now - this.lastNet.at) / 1000;
        rxRate = Math.max(0, (rx - this.lastNet.rx) / seconds);
        txRate = Math.max(0, (tx - this.lastNet.tx) / seconds);
      }
      this.lastNet = { rx, tx, at: now };

      const disks = fsSizes
        .filter((item) => item.size > 0)
        .map((item) => ({
          mount: item.mount,
          totalBytes: item.size,
          usedBytes: item.used,
          freeBytes: Math.max(0, item.size - item.used),
          percent: Number(item.use.toFixed(2)),
        }));
      const sample: HostSample = {
        tsMs: now,
        ts: new Date(now).toISOString(),
        hostname: os.hostname(),
        platform: `${os.platform()} ${os.release()}`,
        cpuPercent: Number((load.currentLoad ?? 0).toFixed(2)),
        cpuCores: os.cpus().length,
        loadAvg: [load.avgLoad ?? 0, ...(os.loadavg().slice(1) as [number, number])] as [number, number, number],
        memUsedBytes: mem.used,
        memTotalBytes: mem.total,
        memPercent: mem.total > 0 ? Number(((mem.used / mem.total) * 100).toFixed(2)) : 0,
        swapUsedBytes: mem.swapused ?? 0,
        swapTotalBytes: mem.swaptotal ?? 0,
        disks,
        netRxBytesPerSec: Math.round(rxRate),
        netTxBytesPerSec: Math.round(txRate),
        uptimeSeconds: Math.round(time.uptime ?? os.uptime()),
      };
      this.latestHost = sample;
      const { tsMs, ...payload } = sample;
      this.repo.insertHost(tsMs, JSON.stringify(payload));
      this.bus.emitEvent({ channel: 'metrics', type: 'metrics', data: { host: payload, containers: [...this.latestContainers.values()] } });
      return sample;
    } catch (error) {
      this.logger.warn({ err: error }, 'host metrics collection failed');
      return undefined;
    } finally {
      this.collectingHost = false;
    }
  }

  async collectContainers(): Promise<void> {
    if (this.collectingContainers) return;
    this.collectingContainers = true;
    try {
      const containers = await this.docker.listContainers({ all: false });
      const active = new Set(containers.map((container) => container.id));
      for (const container of containers) {
        try {
          const stats = await this.docker.stats(container.id);
          const enriched: ContainerStats = { ...stats, name: container.name };
          this.latestContainers.set(container.id, enriched);
          this.repo.insertContainer(Date.parse(stats.ts), container.id, JSON.stringify(enriched));
        } catch (error) {
          this.logger.debug({ err: error, container: container.name }, 'container stats failed');
        }
      }
      for (const id of [...this.latestContainers.keys()]) {
        if (!active.has(id)) this.latestContainers.delete(id);
      }
    } catch (error) {
      this.logger.warn({ err: error }, 'container metrics collection failed');
    } finally {
      this.collectingContainers = false;
    }
  }

  // ---------------------------------------------------------------- rollups

  /** Fold raw rows older than retention into 5-min buckets, then 5-min into hourly. */
  rollup(now = Date.now()): { rawHost: number; rawContainer: number; hourly: number } {
    const rawCutoff = now - this.retention.rawHours * 3_600_000;
    const fiveMinCutoff = now - this.retention.fiveMinDays * 86_400_000;
    const hourlyCutoff = now - this.retention.hourlyDays * 86_400_000;
    let rawHost = 0;
    let rawContainer = 0;
    let hourly = 0;

    // raw host → 5m
    const hostRaw = this.repo.rawHostBefore(rawCutoff);
    if (hostRaw.length > 0) {
      for (const bucket of aggregateHost(hostRaw)) {
        this.repo.insertHostBucket('metrics_host_5m', bucket.ts, bucket.data);
      }
      rawHost = this.repo.deleteHostRawBefore(rawCutoff);
    }
    // raw container → 5m
    const containerRaw = this.repo.rawContainerBefore(rawCutoff);
    if (containerRaw.length > 0) {
      for (const bucket of aggregateContainers(containerRaw)) {
        this.repo.insertContainerBucket('metrics_container_5m', bucket.ts, bucket.containerId, bucket.data);
      }
      rawContainer = this.repo.deleteContainerRawBefore(rawCutoff);
    }
    // 5m host → 1h
    const hostFiveMin = this.repo.fiveMinHostBefore(fiveMinCutoff);
    if (hostFiveMin.length > 0) {
      for (const bucket of aggregateHost(hostFiveMin)) {
        this.repo.insertHostBucket('metrics_host_1h', bucket.ts, bucket.data);
      }
      this.repo.deleteHostBucketBefore('metrics_host_5m', fiveMinCutoff);
    }
    // 5m container → 1h
    const containerFiveMin = this.repo.fiveMinContainerBefore(fiveMinCutoff);
    if (containerFiveMin.length > 0) {
      for (const bucket of aggregateContainers(containerFiveMin)) {
        this.repo.insertContainerBucket('metrics_container_1h', bucket.ts, bucket.containerId, bucket.data);
      }
      this.repo.deleteContainerBucketBefore('metrics_container_5m', fiveMinCutoff);
    }
    // hard retention caps
    this.repo.deleteHostBucketBefore('metrics_host_1h', hourlyCutoff);
    this.repo.deleteContainerBucketBefore('metrics_container_1h', hourlyCutoff);
    hourly = this.repo.hostRange('metrics_host_1h', hourlyCutoff, now).length;
    void FIVE_MIN_MS;
    void ONE_HOUR_MS;
    return { rawHost, rawContainer, hourly };
  }

  // ---------------------------------------------------------------- queries

  latest(): { host?: HostSample; containers: ContainerStats[] } {
    return {
      ...(this.latestHost ? { host: this.latestHost } : {}),
      containers: [...this.latestContainers.values()],
    };
  }

  private pickTable(range: MetricsRange): 'metrics_host' | 'metrics_host_5m' | 'metrics_host_1h' {
    if (range === '1h' || range === '6h') return 'metrics_host_5m';
    if (range === '24h') return 'metrics_host_5m';
    return 'metrics_host_1h';
  }

  private containerTable(range: MetricsRange): 'metrics_container' | 'metrics_container_5m' | 'metrics_container_1h' {
    if (range === '1h') return 'metrics_container';
    if (range === '6h' || range === '24h') return 'metrics_container_5m';
    return 'metrics_container_1h';
  }

  /** Host series for the dashboard charts (downsampled to a readable number of points). */
  series(range: MetricsRange, now = Date.now()): MetricSeries[] {
    const from = now - RANGE_MS[range];
    const table = this.pickTable(range);
    const rows = this.repo.hostRange(table, from, now).map((row) => ({
      ts: row.ts,
      data: parseJson<HostMetrics>(row.data, {} as HostMetrics),
    }));
    if (rows.length === 0) return [];
    const maxPoints = 240;
    const stride = Math.max(1, Math.ceil(rows.length / maxPoints));
    const sampled = rows.filter((_, index) => index % stride === 0);

    const definitions: Array<{ metric: string; unit: string; get: (data: HostMetrics) => number }> = [
      { metric: 'cpu', unit: '%', get: (data) => data.cpuPercent ?? 0 },
      { metric: 'memory', unit: '%', get: (data) => data.memPercent ?? 0 },
      { metric: 'disk', unit: '%', get: (data) => Math.max(0, ...(data.disks ?? []).map((disk) => disk.percent ?? 0)) },
      { metric: 'net_rx', unit: 'B/s', get: (data) => data.netRxBytesPerSec ?? 0 },
      { metric: 'net_tx', unit: 'B/s', get: (data) => data.netTxBytesPerSec ?? 0 },
    ];
    return definitions.map((definition) => ({
      metric: definition.metric,
      unit: definition.unit,
      points: sampled.map((row) => ({ ts: new Date(row.ts).toISOString(), value: Number(definition.get(row.data).toFixed(2)) })) as MetricPoint[],
    }));
  }

  containerSeries(containerId: string, range: MetricsRange, now = Date.now()): MetricSeries[] {
    const from = now - RANGE_MS[range];
    const rows = this.repo
      .containerRange(this.containerTable(range), containerId, from, now)
      .map((row) => ({ ts: row.ts, data: parseJson<ContainerStats>(row.data, {} as ContainerStats) }));
    if (rows.length === 0) return [];
    const stride = Math.max(1, Math.ceil(rows.length / 240));
    const sampled = rows.filter((_, index) => index % stride === 0);
    return [
      { metric: 'cpu', unit: '%', points: sampled.map((row) => ({ ts: new Date(row.ts).toISOString(), value: row.data.cpuPercent ?? 0 })) },
      { metric: 'memory', unit: '%', points: sampled.map((row) => ({ ts: new Date(row.ts).toISOString(), value: row.data.memPercent ?? 0 })) },
    ];
  }

  // ---------------------------------------------------------------- disk budget

  /** Filesystem usage for the data dir + budget thresholds from settings. */
  diskBudget(targetPath = this.env.dataDir): {
    path: string;
    totalBytes: number;
    usedBytes: number;
    freeBytes: number;
    percent: number;
    warnPercent: number;
    criticalPercent: number;
    level: 'ok' | 'warning' | 'critical';
  } {
    let stat: fs.StatsFs;
    try {
      stat = fs.statfsSync(targetPath);
    } catch {
      const disk = this.latestHost?.disks.find((item) => targetPath.startsWith(item.mount)) ?? this.latestHost?.disks[0];
      const total = disk?.totalBytes ?? 0;
      const used = disk?.usedBytes ?? 0;
      const percent = disk?.percent ?? 0;
      const thresholds = this.diskThresholds();
      return {
        path: targetPath,
        totalBytes: total,
        usedBytes: used,
        freeBytes: Math.max(0, total - used),
        percent,
        ...thresholds,
        level: percent >= thresholds.criticalPercent ? 'critical' : percent >= thresholds.warnPercent ? 'warning' : 'ok',
      };
    }
    const totalBytes = Number(stat.blocks) * Number(stat.bsize);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    const usedBytes = totalBytes - Number(stat.bfree) * Number(stat.bsize);
    const percent = totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(2)) : 0;
    const thresholds = this.diskThresholds();
    return {
      path: targetPath,
      totalBytes,
      usedBytes,
      freeBytes,
      percent,
      ...thresholds,
      level: percent >= thresholds.criticalPercent ? 'critical' : percent >= thresholds.warnPercent ? 'warning' : 'ok',
    };
  }

  private diskThresholds(): { warnPercent: number; criticalPercent: number } {
    const disk = this.settings.get().disk;
    return { warnPercent: disk.warnPercent, criticalPercent: disk.criticalPercent };
  }
}

function averageMetrics(samples: Array<Record<string, unknown>>): Record<string, unknown> {
  const numeric: Record<string, number[]> = {};
  const passthrough: Record<string, unknown> = {};
  for (const sample of samples) {
    for (const [key, value] of Object.entries(sample)) {
      if (typeof value === 'number') (numeric[key] ??= []).push(value);
      else if (key !== 'ts' && key !== 'hostname' && key !== 'platform') passthrough[key] = value;
    }
  }
  const out: Record<string, unknown> = { ...passthrough };
  for (const [key, values] of Object.entries(numeric)) {
    out[key] = Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2));
  }
  // Disks are averaged per mount so the budget chart stays meaningful.
  const first = samples[0] as { disks?: Array<{ mount: string; totalBytes: number; usedBytes: number; freeBytes: number; percent: number }> } | undefined;
  if (first?.disks) {
    out.disks = first.disks.map((disk) => {
      const same = samples
        .map((sample) => (sample as { disks?: Array<{ mount: string; percent: number }> }).disks?.find((item) => item.mount === disk.mount))
        .filter((item): item is { mount: string; percent: number } => Boolean(item));
      const percent = same.length > 0 ? same.reduce((sum, item) => sum + item.percent, 0) / same.length : disk.percent;
      const usedBytes = Math.round((disk.totalBytes * percent) / 100);
      return { mount: disk.mount, totalBytes: disk.totalBytes, usedBytes, freeBytes: Math.max(0, disk.totalBytes - usedBytes), percent: Number(percent.toFixed(2)) };
    });
  }
  return out;
}

function aggregateHost(rows: Array<{ ts: number; data: string }>): Array<{ ts: number; data: string }> {
  const buckets = new Map<number, Array<Record<string, unknown>>>();
  for (const row of rows) {
    const bucketTs = Math.floor(row.ts / FIVE_MIN_MS) * FIVE_MIN_MS;
    const list = buckets.get(bucketTs) ?? [];
    list.push(parseJson<Record<string, unknown>>(row.data, {}));
    buckets.set(bucketTs, list);
  }
  return [...buckets.entries()].map(([ts, samples]) => ({
    ts,
    data: JSON.stringify({ ...averageMetrics(samples), ts: new Date(ts).toISOString() }),
  }));
}

function aggregateContainers(
  rows: Array<{ ts: number; container_id: string; data: string }>,
): Array<{ ts: number; containerId: string; data: string }> {
  const buckets = new Map<string, { ts: number; containerId: string; samples: Array<Record<string, unknown>> }>();
  for (const row of rows) {
    const bucketTs = Math.floor(row.ts / FIVE_MIN_MS) * FIVE_MIN_MS;
    const key = `${bucketTs}:${row.container_id}`;
    const entry = buckets.get(key) ?? { ts: bucketTs, containerId: row.container_id, samples: [] };
    entry.samples.push(parseJson<Record<string, unknown>>(row.data, {}));
    buckets.set(key, entry);
  }
  return [...buckets.values()].map((entry) => ({
    ts: entry.ts,
    containerId: entry.containerId,
    data: JSON.stringify({ ...averageMetrics(entry.samples), containerId: entry.containerId, ts: new Date(entry.ts).toISOString() }),
  }));
}

export { path };
