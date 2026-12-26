<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>监控</h1>
        <p>CPU / 内存 / 磁盘 / 网络曲线（ECharts）与降采样数据</p>
      </div>
      <div class="toolbar">
        <el-radio-group v-model="range" size="small" @change="loadSeries">
          <el-radio-button value="1h">1 小时</el-radio-button>
          <el-radio-button value="6h">6 小时</el-radio-button>
          <el-radio-button value="24h">24 小时</el-radio-button>
          <el-radio-button value="7d">7 天</el-radio-button>
          <el-radio-button value="30d">30 天</el-radio-button>
        </el-radio-group>
        <el-button :icon="RefreshCw" :loading="loading" @click="refresh">刷新</el-button>
      </div>
    </div>

    <div class="grid grid-4">
      <div class="stat-card">
        <div class="label">CPU</div>
        <div class="value">{{ formatPercent(host?.cpuPercent) }}</div>
        <div class="sub">{{ host?.cpuCores ?? '—' }} 核</div>
      </div>
      <div class="stat-card">
        <div class="label">内存</div>
        <div class="value">{{ formatPercent(host?.memPercent) }}</div>
        <div class="sub">{{ formatBytes(host?.memUsedBytes) }} / {{ formatBytes(host?.memTotalBytes) }}</div>
      </div>
      <div class="stat-card">
        <div class="label">磁盘</div>
        <div class="value">{{ formatPercent(worstDisk?.percent) }}</div>
        <div class="sub">{{ worstDisk?.mount ?? '—' }}</div>
      </div>
      <div class="stat-card">
        <div class="label">网络</div>
        <div class="value" style="font-size: 18px">↓ {{ formatBytes(host?.netRxBytesPerSec) }}/s</div>
        <div class="sub">↑ {{ formatBytes(host?.netTxBytesPerSec) }}/s</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">主机资源 <span class="hint">{{ rangeLabel }} · 原始 24h → 5min 7d → 1h 30d 降采样</span></div>
      <EChart v-if="hostOption" :option="hostOption" height="320px" />
      <div v-else class="empty">暂无数据，等待首个采集周期</div>
    </div>

    <div class="grid grid-2">
      <div class="panel">
        <div class="panel-title">网络吞吐</div>
        <EChart v-if="netOption" :option="netOption" height="240px" />
        <div v-else class="empty">暂无数据</div>
      </div>
      <div class="panel">
        <div class="panel-title">磁盘使用</div>
        <EChart v-if="diskOption" :option="diskOption" height="240px" />
        <div v-else class="empty">暂无数据</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">容器资源（最近一次采集）</div>
      <el-table :data="containers" size="small" empty-text="没有运行中的容器">
        <el-table-column prop="name" label="容器" min-width="160" />
        <el-table-column label="CPU" width="140">
          <template #default="{ row }">
            <el-progress :percentage="Math.min(100, row.cpuPercent)" :stroke-width="8" :show-text="false" />
            <span class="muted small">{{ formatPercent(row.cpuPercent) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="内存" width="180">
          <template #default="{ row }">
            <el-progress :percentage="Math.min(100, row.memPercent)" :stroke-width="8" :show-text="false" :color="row.memPercent > 80 ? '#dc2626' : '#16a34a'" />
            <span class="muted small">{{ formatPercent(row.memPercent) }} · {{ formatBytes(row.memUsageBytes) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="网络" width="180">
          <template #default="{ row }"><span class="muted small">↓ {{ formatBytes(row.netRxBytes) }} ↑ {{ formatBytes(row.netTxBytes) }}</span></template>
        </el-table-column>
      </el-table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { RefreshCw } from 'lucide-vue-next';
import type { EChartsOption } from 'echarts';
import type { ContainerStats, HostMetrics, MetricSeries, MetricsRange } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { WsClient } from '@/api/ws';
import EChart from '@/components/EChart.vue';
import { formatBytes, formatPercent } from '@/utils/format';

const loading = ref(false);
const range = ref<MetricsRange>('1h');
const host = ref<HostMetrics>();
const containers = ref<ContainerStats[]>([]);
const series = ref<MetricSeries[]>([]);
let ws: WsClient | undefined;
let timer: number | undefined;

const rangeLabel = computed(() => ({ '1h': '最近 1 小时', '6h': '最近 6 小时', '24h': '最近 24 小时', '7d': '最近 7 天', '30d': '最近 30 天' })[range.value]);
const worstDisk = computed(() => [...(host.value?.disks ?? [])].sort((a, b) => b.percent - a.percent)[0]);

function seriesOf(metric: string): MetricSeries | undefined {
  return series.value.find((item) => item.metric === metric);
}

function timeLabels(): string[] {
  const first = series.value.find((item) => item.points.length > 0);
  return first?.points.map((point) => new Date(point.ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })) ?? [];
}

const hostOption = computed<EChartsOption | undefined>(() => {
  if (series.value.length === 0) return undefined;
  const labels = timeLabels();
  return {
    tooltip: { trigger: 'axis' },
    legend: { top: 0, right: 0, itemWidth: 10, itemHeight: 10, textStyle: { fontSize: 11 } },
    grid: { left: 46, right: 16, top: 34, bottom: 30 },
    xAxis: { type: 'category', boundaryGap: false, data: labels, axisLabel: { fontSize: 11, color: '#909399' }, axisLine: { lineStyle: { color: '#e4e7ed' } } },
    yAxis: { type: 'value', max: 100, axisLabel: { formatter: '{value}%', fontSize: 11, color: '#909399' }, splitLine: { lineStyle: { color: '#f1f5f9' } } },
    series: [
      { name: 'CPU', type: 'line', smooth: true, showSymbol: false, color: '#1f6feb', lineStyle: { width: 2 }, data: seriesOf('cpu')?.points.map((point) => point.value) ?? [] },
      { name: '内存', type: 'line', smooth: true, showSymbol: false, color: '#16a34a', lineStyle: { width: 2 }, data: seriesOf('memory')?.points.map((point) => point.value) ?? [] },
      { name: '磁盘', type: 'line', smooth: true, showSymbol: false, color: '#d97706', lineStyle: { width: 2 }, data: seriesOf('disk')?.points.map((point) => point.value) ?? [] },
    ],
  };
});

const netOption = computed<EChartsOption | undefined>(() => {
  if (series.value.length === 0) return undefined;
  return {
    tooltip: { trigger: 'axis', valueFormatter: (value) => `${formatBytes(Number(value))}/s` },
    legend: { top: 0, right: 0, itemWidth: 10, itemHeight: 10, textStyle: { fontSize: 11 } },
    grid: { left: 60, right: 16, top: 34, bottom: 30 },
    xAxis: { type: 'category', boundaryGap: false, data: timeLabels(), axisLabel: { fontSize: 10, color: '#909399' } },
    yAxis: { type: 'value', axisLabel: { formatter: (value: number) => formatBytes(value), fontSize: 10, color: '#909399' }, splitLine: { lineStyle: { color: '#f1f5f9' } } },
    series: [
      { name: '下行', type: 'line', smooth: true, showSymbol: false, color: '#0891b2', areaStyle: { opacity: 0.08 }, data: seriesOf('net_rx')?.points.map((point) => point.value) ?? [] },
      { name: '上行', type: 'line', smooth: true, showSymbol: false, color: '#7c3aed', areaStyle: { opacity: 0.08 }, data: seriesOf('net_tx')?.points.map((point) => point.value) ?? [] },
    ],
  };
});

const diskOption = computed<EChartsOption | undefined>(() => {
  const disks = host.value?.disks ?? [];
  if (disks.length === 0) return undefined;
  return {
    tooltip: { trigger: 'axis', valueFormatter: (value) => `${Number(value).toFixed(1)}%` },
    grid: { left: 46, right: 16, top: 20, bottom: 28 },
    xAxis: { type: 'category', data: disks.map((disk) => disk.mount), axisLabel: { fontSize: 11, color: '#606266' } },
    yAxis: { type: 'value', max: 100, axisLabel: { formatter: '{value}%', fontSize: 10, color: '#909399' }, splitLine: { lineStyle: { color: '#f1f5f9' } } },
    series: [
      {
        type: 'bar',
        barWidth: 26,
        data: disks.map((disk) => ({ value: Number(disk.percent.toFixed(1)), itemStyle: { color: disk.percent >= 90 ? '#dc2626' : disk.percent >= 80 ? '#d97706' : '#1f6feb', borderRadius: [5, 5, 0, 0] } })),
        label: { show: true, position: 'top', formatter: '{c}%', fontSize: 11 },
      },
    ],
  };
});

async function loadSeries(): Promise<void> {
  try {
    const response = await api.get<{ series: MetricSeries[] }>('/metrics/series', { range: range.value });
    series.value = response.series;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function refresh(): Promise<void> {
  loading.value = true;
  try {
    const latest = await api.get<{ host?: HostMetrics; containers: ContainerStats[] }>('/metrics/latest');
    host.value = latest.host;
    containers.value = latest.containers;
    await loadSeries();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void refresh();
  ws = new WsClient('/ws/metrics');
  ws.on('metrics', (data: { host?: HostMetrics; containers?: ContainerStats[] }) => {
    if (data.host) host.value = data.host;
    if (data.containers) containers.value = data.containers;
  });
  ws.connect();
  timer = window.setInterval(() => void loadSeries(), 30_000);
});

onBeforeUnmount(() => {
  ws?.close();
  if (timer) window.clearInterval(timer);
});
</script>
