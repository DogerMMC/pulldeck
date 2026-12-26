<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>概览</h1>
        <p>主机资源、容器状态、最近部署与告警摘要</p>
      </div>
      <div class="toolbar">
        <el-tag v-if="info" type="info" effect="plain">daemon v{{ info.version }}</el-tag>
        <el-tag v-if="info" :type="info.dockerMode === 'docker' ? 'success' : 'warning'" effect="plain">
          Docker：{{ info.dockerMode === 'docker' ? '真实引擎' : '模拟驱动' }}
        </el-tag>
        <el-tag v-if="info" :type="info.caddyMode === 'managed' ? 'success' : 'info'" effect="plain">
          Caddy：{{ info.caddyMode === 'managed' ? '托管中' : 'dry-run' }}
        </el-tag>
        <el-button :icon="RefreshCw" :loading="loading" @click="loadAll">刷新</el-button>
      </div>
    </div>

    <div class="grid grid-4">
      <div class="stat-card">
        <div class="label"><el-icon><Cpu /></el-icon> CPU 使用率</div>
        <div class="value">{{ formatPercent(host?.cpuPercent) }}</div>
        <div class="sub">{{ host?.cpuCores ?? '—' }} 核 · 负载 {{ (host?.loadAvg ?? []).map((n) => n.toFixed(2)).join(' / ') || '—' }}</div>
      </div>
      <div class="stat-card">
        <div class="label"><el-icon><MemoryStick /></el-icon> 内存使用率</div>
        <div class="value">{{ formatPercent(host?.memPercent) }}</div>
        <div class="sub">{{ formatBytes(host?.memUsedBytes) }} / {{ formatBytes(host?.memTotalBytes) }}</div>
      </div>
      <div class="stat-card">
        <div class="label"><el-icon><HardDrive /></el-icon> 磁盘使用率</div>
        <div class="value" :class="{ danger: (worstDisk?.percent ?? 0) >= 90 }">{{ formatPercent(worstDisk?.percent) }}</div>
        <div class="sub">{{ worstDisk?.mount ?? '—' }} · {{ formatBytes(worstDisk?.usedBytes) }} / {{ formatBytes(worstDisk?.totalBytes) }}</div>
      </div>
      <div class="stat-card">
        <div class="label"><el-icon><Boxes /></el-icon> 容器</div>
        <div class="value">{{ runningCount }} <span class="muted" style="font-size: 14px; font-weight: 400">/ {{ containers.length }}</span></div>
        <div class="sub">
          运行中 {{ runningCount }} · 异常/停止 {{ containers.length - runningCount }}
        </div>
      </div>
    </div>

    <div class="grid grid-2">
      <div class="panel">
        <div class="panel-title">资源趋势 <span class="hint">最近 1 小时</span></div>
        <EChart v-if="trendOption" :option="trendOption" height="260px" />
        <div v-else class="empty">暂无指标数据</div>
      </div>
      <div class="panel">
        <div class="panel-title">磁盘与运行环境</div>
        <div class="env-grid">
          <div v-for="disk in host?.disks ?? []" :key="disk.mount" class="env-row">
            <div class="env-label">{{ disk.mount }}</div>
            <el-progress
              :percentage="Math.min(100, Number(disk.percent.toFixed(1)))"
              :stroke-width="10"
              :color="disk.percent >= 90 ? '#dc2626' : disk.percent >= 80 ? '#d97706' : '#16a34a'"
            />
            <div class="env-sub muted">{{ formatBytes(disk.usedBytes) }} / {{ formatBytes(disk.totalBytes) }}</div>
          </div>
          <div v-if="(host?.disks ?? []).length === 0" class="empty">暂无磁盘数据</div>
          <div v-if="budget" class="budget-line">
            <el-tag :type="diskLevelMeta(budget.level).type" effect="plain">{{ diskLevelMeta(budget.level).label }}</el-tag>
            <span class="muted small">数据目录 {{ budget.path }} · 已用 {{ formatPercent(budget.percent) }}</span>
          </div>
        </div>
      </div>
    </div>

    <div class="grid grid-2">
      <div class="panel">
        <div class="panel-title">
          最近部署
          <router-link :to="{ name: 'deployments' }" class="small">全部记录 →</router-link>
        </div>
        <el-table :data="deployments" size="small" :show-header="true" empty-text="暂无部署">
          <el-table-column label="应用" min-width="120">
            <template #default="{ row }">
              <router-link :to="{ name: 'app-detail', params: { id: row.appId } }">{{ row.appName }}</router-link>
            </template>
          </el-table-column>
          <el-table-column label="状态" width="110">
            <template #default="{ row }">
              <el-tag size="small" :type="deployStateMeta(row.state).type" effect="light">{{ deployStateMeta(row.state).label }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="提交" width="100">
            <template #default="{ row }"><span class="mono">{{ shortSha(row.commit) }}</span></template>
          </el-table-column>
          <el-table-column label="时间" width="120">
            <template #default="{ row }"><span class="muted">{{ relativeTime(row.finishedAt ?? row.startedAt) }}</span></template>
          </el-table-column>
        </el-table>
      </div>

      <div class="panel">
        <div class="panel-title">
          告警摘要
          <router-link :to="{ name: 'alerts' }" class="small">告警中心 →</router-link>
        </div>
        <div v-if="alertEvents.length === 0" class="empty">当前没有告警事件</div>
        <div v-for="event in alertEvents" :key="event.id" class="alert-row">
          <div class="alert-main">
            <el-tag size="small" :type="severityMeta(event.severity).type" effect="dark">{{ severityMeta(event.severity).label }}</el-tag>
            <span class="alert-title">{{ event.ruleName }}</span>
            <el-tag size="small" :type="alertStatusMeta(event.status).type" effect="plain">{{ alertStatusMeta(event.status).label }}</el-tag>
          </div>
          <div class="alert-detail muted small">{{ event.message }}</div>
          <div class="alert-time muted small">{{ relativeTime(event.firedAt) }}</div>
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">
        应用运行状态
        <router-link :to="{ name: 'apps' }" class="small">应用管理 →</router-link>
      </div>
      <div v-if="apps.length === 0" class="empty">还没有应用，前往“应用”页面创建第一个部署</div>
      <div v-else class="grid grid-3">
        <router-link v-for="app in apps" :key="app.id" :to="{ name: 'app-detail', params: { id: app.id } }" class="app-card">
          <div class="app-card-head">
            <strong>{{ app.name }}</strong>
            <el-tag v-if="app.runtime?.lastState" size="small" :type="deployStateMeta(app.runtime.lastState).type" effect="plain">
              {{ deployStateMeta(app.runtime.lastState).label }}
            </el-tag>
            <el-tag v-else size="small" type="info" effect="plain">未部署</el-tag>
          </div>
          <div class="muted small mono">{{ app.imageRepo }}</div>
          <div class="app-card-foot">
            <span class="muted small">{{ app.environment }} · {{ app.branch }}</span>
            <span class="muted small">{{ relativeTime(app.runtime?.lastDeployedAt) }}</span>
          </div>
        </router-link>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Boxes, Cpu, HardDrive, MemoryStick, RefreshCw } from 'lucide-vue-next';
import type { EChartsOption } from 'echarts';
import type {
  AlertEvent,
  AppListItem,
  ContainerStats,
  ContainerSummary,
  Deployment,
  DiskStatus,
  HostMetrics,
  MetricSeries,
} from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { WsClient } from '@/api/ws';
import EChart from '@/components/EChart.vue';
import { formatBytes, formatPercent, relativeTime, shortSha } from '@/utils/format';
import { alertStatusMeta, deployStateMeta, diskLevelMeta, severityMeta } from '@/utils/status';

const loading = ref(false);
const info = ref<{ version: string; dockerMode: string; caddyMode: string }>();
const host = ref<HostMetrics>();
const containers = ref<ContainerSummary[]>([]);
const containerStats = ref<ContainerStats[]>([]);
const deployments = ref<Deployment[]>([]);
const alertEvents = ref<AlertEvent[]>([]);
const apps = ref<AppListItem[]>([]);
const budget = ref<DiskStatus['budget']>();
const series = ref<MetricSeries[]>([]);
let ws: WsClient | undefined;
let wsTimer: number | undefined;

const runningCount = computed(() => containers.value.filter((item) => item.state === 'running').length);
const worstDisk = computed(() => {
  const disks = host.value?.disks ?? [];
  return [...disks].sort((a, b) => b.percent - a.percent)[0];
});

const trendOption = computed<EChartsOption | undefined>(() => {
  if (series.value.length === 0) return undefined;
  const colors: Record<string, string> = { cpu: '#1f6feb', memory: '#16a34a', disk: '#d97706' };
  return {
    color: ['#1f6feb', '#16a34a', '#d97706', '#7c3aed', '#0891b2'],
    tooltip: { trigger: 'axis', valueFormatter: (value) => `${Number(value).toFixed(1)}%` },
    legend: { top: 0, right: 0, itemWidth: 10, itemHeight: 10, textStyle: { fontSize: 11 } },
    grid: { left: 42, right: 16, top: 34, bottom: 26 },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: series.value[0]?.points.map((point) => new Date(point.ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })) ?? [],
      axisLabel: { fontSize: 11, color: '#909399' },
      axisLine: { lineStyle: { color: '#e4e7ed' } },
    },
    yAxis: { type: 'value', max: 100, axisLabel: { fontSize: 11, color: '#909399', formatter: '{value}%' }, splitLine: { lineStyle: { color: '#f1f5f9' } } },
    series: series.value
      .filter((item) => item.metric === 'cpu' || item.metric === 'memory' || item.metric === 'disk')
      .map((item) => ({
        name: item.metric === 'cpu' ? 'CPU' : item.metric === 'memory' ? '内存' : '磁盘',
        type: 'line' as const,
        smooth: true,
        showSymbol: false,
        lineStyle: { width: 2, color: colors[item.metric] },
        areaStyle: { opacity: 0.06, color: colors[item.metric] },
        data: item.points.map((point) => Number(point.value.toFixed(1))),
      })),
  };
});

async function loadAll(): Promise<void> {
  loading.value = true;
  try {
    const [infoRes, latest, deployRes, alertRes, appRes, diskRes, seriesRes] = await Promise.all([
      api.get<{ version: string; dockerMode: string; caddyMode: string }>('/system/info'),
      api.get<{ host?: HostMetrics; containers: ContainerStats[] }>('/metrics/latest'),
      api.get<{ items: Deployment[] }>('/deployments', { limit: 6 }),
      api.get<{ items: AlertEvent[] }>('/alerts/events', { limit: 5 }),
      api.get<{ items: AppListItem[] }>('/apps'),
      api.get<DiskStatus>('/disk/status').catch(() => undefined),
      api.get<{ series: MetricSeries[] }>('/metrics/series', { range: '1h' }).catch(() => ({ series: [] })),
    ]);
    info.value = infoRes;
    host.value = latest.host;
    containerStats.value = latest.containers;
    deployments.value = deployRes.items;
    alertEvents.value = alertRes.items;
    apps.value = appRes.items;
    budget.value = diskRes?.budget;
    series.value = seriesRes.series;
    const containersRes = await api.get<{ items: ContainerSummary[] }>('/containers', { all: true });
    containers.value = containersRes.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadAll();
  // Live host metrics via WS (fallback: reload periodically if the socket is down).
  ws = new WsClient('/ws/metrics');
  ws.on('metrics', (data: { host?: HostMetrics; containers?: ContainerStats[] }) => {
    if (data.host) host.value = data.host;
    if (data.containers) containerStats.value = data.containers;
  });
  ws.connect();
  wsTimer = window.setInterval(() => void loadAll(), 30_000);
});

onBeforeUnmount(() => {
  ws?.close();
  if (wsTimer) window.clearInterval(wsTimer);
});
</script>

<style scoped>
.stat-card .value.danger {
  color: var(--pd-danger);
}

.env-grid {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.env-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.env-label {
  font-size: 12.5px;
  font-weight: 500;
}

.env-sub {
  font-size: 12px;
}

.budget-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 4px;
  border-top: 1px dashed var(--pd-border);
}

.alert-row {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 2px 10px;
  padding: 8px 0;
  border-bottom: 1px solid #f1f5f9;
}

.alert-row:last-child {
  border-bottom: 0;
}

.alert-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.alert-title {
  font-weight: 500;
}

.alert-detail {
  grid-column: 1 / -1;
}

.alert-time {
  grid-row: 1;
  grid-column: 2;
  white-space: nowrap;
}

.app-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--pd-border);
  border-radius: 10px;
  background: #fcfdff;
  color: inherit;
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
}

.app-card:hover {
  border-color: #93c5fd;
  box-shadow: 0 2px 10px rgba(31, 111, 235, 0.08);
}

.app-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.app-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
</style>
