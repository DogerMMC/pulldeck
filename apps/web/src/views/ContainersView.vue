<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>容器</h1>
        <p>容器列表、启停/重启/删除、实时日志、资源曲线与 exec 终端</p>
      </div>
      <div class="toolbar">
        <el-input v-model="search" placeholder="搜索名称 / 镜像" clearable :prefix-icon="Search" style="width: 220px" @change="load" />
        <el-switch v-model="showAll" active-text="显示全部" @change="load" />
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
      </div>
    </div>

    <div class="panel">
      <el-table :data="containers" size="small" v-loading="loading" empty-text="没有容器" @row-click="openDetail">
        <el-table-column label="名称" min-width="180">
          <template #default="{ row }">
            <div class="cell-main">
              <span class="dot" :class="row.state === 'running' ? 'ok' : row.state === 'exited' ? '' : 'warn'" />
              <strong>{{ row.name }}</strong>
            </div>
            <div class="muted small mono">{{ shortId(row.id) }}</div>
          </template>
        </el-table-column>
        <el-table-column label="镜像" min-width="200">
          <template #default="{ row }"><span class="mono small">{{ truncate(row.image, 46) }}</span></template>
        </el-table-column>
        <el-table-column label="状态" width="100">
          <template #default="{ row }">
            <el-tag size="small" :type="containerStateMeta(row.state).type" effect="light">{{ containerStateMeta(row.state).label }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="端口" width="130">
          <template #default="{ row }">
            <span v-if="row.ports.length === 0" class="muted">—</span>
            <span v-for="port in row.ports" :key="`${port.privatePort}/${port.type}`" class="mono small port-chip">
              {{ port.publicPort ? `${port.publicPort}→` : '' }}{{ port.privatePort }}
            </span>
          </template>
        </el-table-column>
        <el-table-column label="创建时间" width="120">
          <template #default="{ row }"><span class="muted small">{{ relativeTime(row.createdAt) }}</span></template>
        </el-table-column>
        <el-table-column label="操作" width="250" fixed="right">
          <template #default="{ row }">
            <div class="toolbar" @click.stop>
              <el-button v-if="row.state !== 'running'" size="small" type="success" plain @click="action(row, 'start')">启动</el-button>
              <el-button v-else size="small" type="warning" plain @click="action(row, 'stop')">停止</el-button>
              <el-button size="small" plain :icon="RotateCw" @click="action(row, 'restart')" />
              <el-popconfirm title="确认删除该容器？" @confirm="remove(row)">
                <template #reference><el-button size="small" type="danger" plain :icon="Trash2" /></template>
              </el-popconfirm>
            </div>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-drawer v-model="drawer" :title="detail?.name ?? '容器详情'" size="62%" destroy-on-close @closed="closeDetail">
      <div v-if="detail" class="detail">
        <div class="detail-meta">
          <div class="meta-item"><span class="muted">ID</span><span class="mono">{{ detail.id.slice(0, 20) }}</span></div>
          <div class="meta-item"><span class="muted">状态</span><el-tag size="small" :type="containerStateMeta(detail.state).type">{{ containerStateMeta(detail.state).label }}</el-tag></div>
          <div class="meta-item"><span class="muted">重启策略</span><span>{{ detail.restartPolicy ?? '—' }}</span></div>
          <div class="meta-item"><span class="muted">日志配额</span><span class="mono small">{{ detail.logConfig ? `${detail.logConfig.maxSize} × ${detail.logConfig.maxFiles}` : '—' }}</span></div>
          <div class="meta-item"><span class="muted">镜像</span><span class="mono small">{{ detail.image }}</span></div>
        </div>

        <el-tabs v-model="tab">
          <el-tab-pane label="实时日志" name="logs">
            <div class="toolbar" style="margin-bottom: 8px">
              <el-switch v-model="follow" active-text="实时跟随" />
              <el-button size="small" :icon="Trash2" @click="logLines = []">清空</el-button>
            </div>
            <div ref="logBox" class="terminal">
              <div v-for="(line, index) in logLines" :key="index" class="log-line" :class="line.stream">
                <span class="ts">{{ formatTime(line.ts, true) }}</span>
                <span>{{ line.message }}</span>
              </div>
              <div v-if="logLines.length === 0" class="muted">暂无日志</div>
            </div>
          </el-tab-pane>

          <el-tab-pane label="资源曲线" name="stats">
            <div class="grid grid-2">
              <div class="panel" style="box-shadow: none">
                <div class="panel-title">CPU %</div>
                <EChart v-if="cpuOption" :option="cpuOption" height="200px" />
              </div>
              <div class="panel" style="box-shadow: none">
                <div class="panel-title">内存 %</div>
                <EChart v-if="memOption" :option="memOption" height="200px" />
              </div>
            </div>
            <el-descriptions :column="3" size="small" border style="margin-top: 12px">
              <el-descriptions-item label="CPU">{{ formatPercent(stats?.cpuPercent) }}</el-descriptions-item>
              <el-descriptions-item label="内存">{{ formatPercent(stats?.memPercent) }}（{{ formatBytes(stats?.memUsageBytes) }} / {{ formatBytes(stats?.memLimitBytes) }}）</el-descriptions-item>
              <el-descriptions-item label="PIDs">{{ stats?.pids ?? '—' }}</el-descriptions-item>
              <el-descriptions-item label="网络 RX">{{ formatBytes(stats?.netRxBytes) }}</el-descriptions-item>
              <el-descriptions-item label="网络 TX">{{ formatBytes(stats?.netTxBytes) }}</el-descriptions-item>
              <el-descriptions-item label="块设备">{{ formatBytes(stats?.blockReadBytes) }} / {{ formatBytes(stats?.blockWriteBytes) }}</el-descriptions-item>
            </el-descriptions>
          </el-tab-pane>

          <el-tab-pane label="exec 终端" name="exec">
            <div class="toolbar" style="margin-bottom: 8px">
              <el-input v-model="execCmd" size="small" style="width: 160px" placeholder="/bin/sh" />
              <el-button size="small" type="primary" :disabled="execConnected" @click="startExec">连接</el-button>
              <el-button size="small" :disabled="!execConnected" @click="closeExec">断开</el-button>
              <span class="muted small">{{ execConnected ? '已连接，输入命令后回车' : '未连接' }}</span>
            </div>
            <div class="terminal" style="min-height: 300px">
              <div v-for="(line, index) in execLines" :key="index">{{ line }}</div>
            </div>
            <el-input
              v-model="execInput"
              :disabled="!execConnected"
              placeholder="输入命令并回车（输入 exit 退出）"
              @keyup.enter="sendExec"
              style="margin-top: 8px"
            >
              <template #prefix><span class="mono muted">$</span></template>
            </el-input>
          </el-tab-pane>

          <el-tab-pane label="环境变量 / 挂载" name="env">
            <div class="panel" style="box-shadow: none">
              <div class="panel-title">挂载</div>
              <el-table :data="detail.mounts" size="small" empty-text="无挂载">
                <el-table-column prop="type" label="类型" width="80" />
                <el-table-column prop="source" label="源" min-width="180" />
                <el-table-column prop="destination" label="目标" min-width="180" />
                <el-table-column label="只读" width="70">
                  <template #default="{ row }">{{ row.readOnly ? '是' : '否' }}</template>
                </el-table-column>
              </el-table>
            </div>
            <div class="panel" style="box-shadow: none; margin-top: 12px">
              <div class="panel-title">环境变量 <span class="hint">敏感值由 daemon 注入，面板不额外脱敏</span></div>
              <div class="mono-block">{{ detail.env.join('\n') || '（无）' }}</div>
            </div>
          </el-tab-pane>
        </el-tabs>
      </div>
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { RefreshCw, RotateCw, Search, Trash2 } from 'lucide-vue-next';
import type { EChartsOption } from 'echarts';
import type { ContainerDetail, ContainerStats, ContainerSummary, LogEntry, MetricSeries } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { WsClient } from '@/api/ws';
import EChart from '@/components/EChart.vue';
import { formatBytes, formatPercent, formatTime, relativeTime, shortId, truncate } from '@/utils/format';
import { containerStateMeta } from '@/utils/status';

const loading = ref(false);
const search = ref('');
const showAll = ref(true);
const containers = ref<ContainerSummary[]>([]);

const drawer = ref(false);
const detail = ref<ContainerDetail>();
const tab = ref('logs');
const logLines = ref<LogEntry[]>([]);
const logBox = ref<HTMLDivElement>();
const follow = ref(true);
const stats = ref<ContainerStats>();
const statsSeries = ref<{ cpu: Array<[string, number]>; mem: Array<[string, number]> }>({ cpu: [], mem: [] });
const execCmd = ref('/bin/sh');
const execConnected = ref(false);
const execLines = ref<string[]>([]);
const execInput = ref('');

let logsWs: WsClient | undefined;
let execWs: WsClient | undefined;
let statsTimer: number | undefined;

async function load(): Promise<void> {
  loading.value = true;
  try {
    const response = await api.get<{ items: ContainerSummary[] }>('/containers', { all: showAll.value, search: search.value || undefined });
    containers.value = response.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

async function action(row: ContainerSummary, verb: 'start' | 'stop' | 'restart'): Promise<void> {
  try {
    await api.post(`/containers/${row.id}/${verb}`);
    ElMessage.success('操作成功');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function remove(row: ContainerSummary): Promise<void> {
  try {
    await api.delete(`/containers/${row.id}?force=true`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function openDetail(row: ContainerSummary): Promise<void> {
  drawer.value = true;
  tab.value = 'logs';
  logLines.value = [];
  stats.value = undefined;
  statsSeries.value = { cpu: [], mem: [] };
  execLines.value = [];
  try {
    detail.value = await api.get<ContainerDetail>(`/containers/${row.id}`);
    await loadStats(row.id);
    startLogStream(row.id);
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

function startLogStream(containerId: string): void {
  logsWs?.close();
  logsWs = new WsClient(`/ws/logs?containerId=${encodeURIComponent(containerId)}`);
  logsWs.on('log', (entry: LogEntry) => {
    if (!follow.value) return;
    logLines.value.push(entry);
    if (logLines.value.length > 1500) logLines.value.splice(0, logLines.value.length - 1500);
    void nextTick(() => {
      if (logBox.value) logBox.value.scrollTop = logBox.value.scrollHeight;
    });
  });
  logsWs.connect();
}

async function loadStats(containerId: string): Promise<void> {
  try {
    stats.value = await api.get<ContainerStats>(`/containers/${containerId}/stats`);
    const now = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    statsSeries.value.cpu.push([now, stats.value.cpuPercent]);
    statsSeries.value.mem.push([now, stats.value.memPercent]);
    if (statsSeries.value.cpu.length > 120) {
      statsSeries.value.cpu.shift();
      statsSeries.value.mem.shift();
    }
  } catch {
    // stats may be unavailable for stopped containers
  }
}

watch(tab, async (value) => {
  if (value === 'stats' && detail.value) {
    statsTimer = window.setInterval(() => void loadStats(detail.value!.id), 5000);
    await loadStats(detail.value.id);
  } else if (statsTimer) {
    window.clearInterval(statsTimer);
    statsTimer = undefined;
  }
});

function closeDetail(): void {
  logsWs?.close();
  logsWs = undefined;
  closeExec();
  if (statsTimer) {
    window.clearInterval(statsTimer);
    statsTimer = undefined;
  }
  detail.value = undefined;
}

function lineOption(points: Array<[string, number]>, color: string, name: string): EChartsOption {
  return {
    color: [color],
    tooltip: { trigger: 'axis' },
    grid: { left: 40, right: 12, top: 16, bottom: 24 },
    xAxis: { type: 'category', data: points.map((point) => point[0]), axisLabel: { fontSize: 10, color: '#909399' } },
    yAxis: { type: 'value', max: 100, axisLabel: { fontSize: 10, color: '#909399', formatter: '{value}%' }, splitLine: { lineStyle: { color: '#f1f5f9' } } },
    series: [{ name, type: 'line', smooth: true, showSymbol: false, areaStyle: { opacity: 0.08 }, data: points.map((point) => point[1]) }],
  };
}
const cpuOption = computed(() => (statsSeries.value.cpu.length > 0 ? lineOption(statsSeries.value.cpu, '#1f6feb', 'CPU') : undefined));
const memOption = computed(() => (statsSeries.value.mem.length > 0 ? lineOption(statsSeries.value.mem, '#16a34a', '内存') : undefined));

// ---------------- exec ----------------

function startExec(): void {
  if (!detail.value) return;
  execWs?.close();
  execLines.value = [];
  const cols = 120;
  const rows = 30;
  execWs = new WsClient(`/ws/exec?containerId=${encodeURIComponent(detail.value.id)}&cmd=${encodeURIComponent(execCmd.value)}&cols=${cols}&rows=${rows}`);
  execWs.on('exec:data', (data: { data: string }) => {
    for (const chunk of data.data.split(/\r?\n/)) {
      if (chunk.length > 0) execLines.value.push(chunk);
    }
    if (execLines.value.length > 2000) execLines.value.splice(0, execLines.value.length - 2000);
  });
  execWs.on('exec:exit', () => {
    execConnected.value = false;
    execLines.value.push('[进程已退出]');
  });
  execWs.on('error', (data: { error: string }) => {
    ElMessage.error(data.error);
    execConnected.value = false;
  });
  execWs.on('hello', () => {
    execConnected.value = true;
  });
  execWs.connect();
}

function closeExec(): void {
  if (execWs) {
    execWs.send('close');
    execWs.close();
  }
  execWs = undefined;
  execConnected.value = false;
}

function sendExec(): void {
  const command = execInput.value;
  if (!command.trim() || !execConnected.value) return;
  execWs?.send('input', { data: `${command}\n` });
  execInput.value = '';
}

onMounted(() => void load());
onBeforeUnmount(closeDetail);
</script>

<style scoped>
.cell-main {
  display: flex;
  align-items: center;
  gap: 2px;
}

.cell-main .dot {
  margin-right: 6px;
}

.port-chip {
  display: inline-block;
  margin-right: 6px;
  padding: 0 5px;
  border-radius: 4px;
  background: #f1f5f9;
  color: #475569;
}

.detail {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.detail-meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 18px;
  padding: 12px 14px;
  border: 1px solid var(--pd-border);
  border-radius: 10px;
  background: #fafbfc;
}

.meta-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12.5px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.meta-item .muted {
  font-size: 11.5px;
}
</style>
