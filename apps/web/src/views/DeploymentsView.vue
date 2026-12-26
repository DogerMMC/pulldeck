<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>部署记录</h1>
        <p>时间线、状态、日志与回滚入口（实时推送）</p>
      </div>
      <div class="toolbar">
        <el-select v-model="appFilter" placeholder="全部应用" clearable style="width: 180px" @change="load">
          <el-option v-for="app in apps" :key="app.id" :label="app.name" :value="app.id" />
        </el-select>
        <el-select v-model="stateFilter" placeholder="全部状态" clearable style="width: 140px" @change="load">
          <el-option v-for="state in states" :key="state" :label="deployStateMeta(state).label" :value="state" />
        </el-select>
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
      </div>
    </div>

    <div class="panel">
      <el-table :data="deployments" size="small" v-loading="loading" empty-text="暂无部署记录" @row-click="openDetail" class="clickable">
        <el-table-column label="部署" min-width="190">
          <template #default="{ row }">
            <div class="toolbar" style="gap: 6px">
              <span class="dot" :class="dotClass(row.state)" />
              <strong>{{ row.appName }}</strong>
              <span class="muted small">{{ row.environment }}</span>
            </div>
            <div class="muted small mono">{{ shortId(row.id) }} · {{ triggerLabel(row.trigger) }} · {{ row.triggeredBy }}</div>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="110">
          <template #default="{ row }">
            <el-tag size="small" :type="deployStateMeta(row.state).type" effect="light">{{ deployStateMeta(row.state).label }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="镜像 / 提交" min-width="220">
          <template #default="{ row }">
            <div class="mono small">{{ truncate(row.imageRef, 44) }}</div>
            <div class="muted small"><span class="mono">{{ shortSha(row.commit) }}</span> {{ truncate(row.commitMessage, 50) }}</div>
          </template>
        </el-table-column>
        <el-table-column label="耗时" width="90">
          <template #default="{ row }"><span class="muted small">{{ formatDuration(row.durationMs) }}</span></template>
        </el-table-column>
        <el-table-column label="开始时间" width="140">
          <template #default="{ row }"><span class="muted small">{{ formatTime(row.startedAt, true) }}</span></template>
        </el-table-column>
        <el-table-column label="操作" width="150" fixed="right">
          <template #default="{ row }">
            <div class="toolbar" @click.stop>
              <el-button size="small" plain @click="openDetail(row)">日志</el-button>
              <el-button
                v-if="row.state === 'success' && auth.canWrite"
                size="small"
                plain
                type="warning"
                @click="rollback(row)"
              >回滚</el-button>
            </div>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-drawer v-model="drawer" :title="`部署日志 · ${active?.appName ?? ''} · ${shortId(active?.id)}`" size="58%" destroy-on-close>
      <div v-if="active" class="detail">
        <div class="toolbar">
          <el-tag :type="deployStateMeta(active.state).type">{{ deployStateMeta(active.state).label }}</el-tag>
          <span class="muted small">触发 {{ triggerLabel(active.trigger) }} · {{ active.triggeredBy }}</span>
          <span class="muted small" v-if="active.digest">digest <span class="mono">{{ shortSha(active.digest, 19) }}</span></span>
          <span class="muted small" v-if="active.hostPort">端口 {{ active.hostPort }}</span>
        </div>
        <el-alert v-if="active.message && active.state === 'failed'" type="error" :title="active.message" :closable="false" show-icon />
        <div ref="logBox" class="terminal" style="min-height: 420px">
          <div v-for="(line, index) in logs" :key="index" class="log-line" :class="line.level">
            <span class="ts">{{ formatTime(line.ts, true) }}</span>
            <span>{{ line.message }}</span>
          </div>
          <div v-if="logs.length === 0" class="muted">暂无日志</div>
        </div>
      </div>
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { RefreshCw } from 'lucide-vue-next';
import type { AppListItem, Deployment, DeploymentLogEntry } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { WsClient } from '@/api/ws';
import { useAuthStore } from '@/stores/auth';
import { formatDuration, formatTime, shortId, shortSha, truncate } from '@/utils/format';
import { deployStateMeta } from '@/utils/status';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();

const loading = ref(false);
const deployments = ref<Deployment[]>([]);
const apps = ref<AppListItem[]>([]);
const appFilter = ref<string>(typeof route.query.appId === 'string' ? route.query.appId : '');
const stateFilter = ref<string>('');
const states = ['pending', 'pulling', 'building', 'starting', 'healthchecking', 'success', 'failed', 'rolling_back', 'rolled_back', 'interrupted', 'cancelled'];

const drawer = ref(false);
const active = ref<Deployment>();
const logs = ref<DeploymentLogEntry[]>([]);
const logBox = ref<HTMLDivElement>();
let ws: WsClient | undefined;

function triggerLabel(trigger: string): string {
  return ({ manual: '手动', poll: '轮询', webhook: 'Webhook', cron: '定时', rollback: '回滚', recovery: '恢复' } as Record<string, string>)[trigger] ?? trigger;
}

function dotClass(state: string): string {
  if (state === 'success') return 'ok';
  if (state === 'failed') return 'danger';
  if (['pulling', 'building', 'starting', 'healthchecking', 'pending', 'rolling_back'].includes(state)) return 'warn pulse';
  return '';
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [deployRes, appRes] = await Promise.all([
      api.get<{ items: Deployment[] }>('/deployments', {
        limit: 100,
        ...(appFilter.value ? { appId: appFilter.value } : {}),
        ...(stateFilter.value ? { state: stateFilter.value } : {}),
      }),
      api.get<{ items: AppListItem[] }>('/apps'),
    ]);
    deployments.value = deployRes.items;
    apps.value = appRes.items;
    const focused = typeof route.query.deploymentId === 'string' ? deployRes.items.find((item) => item.id === route.query.deploymentId) : undefined;
    if (focused && !drawer.value) void openDetail(focused);
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

async function openDetail(deployment: Deployment): Promise<void> {
  drawer.value = true;
  active.value = deployment;
  logs.value = [];
  const detail = await api.get<{ logs: DeploymentLogEntry[] }>(`/deployments/${deployment.id}`).catch(() => undefined);
  if (detail) logs.value = detail.logs;
  ws?.close();
  ws = new WsClient(`/ws/deploy/${deployment.id}`);
  ws.on('deploy', (data: { state?: string; log?: DeploymentLogEntry; deployment?: Deployment; message?: string }) => {
    if (data.log) logs.value.push(data.log);
    if (data.deployment) {
      active.value = data.deployment;
      const index = deployments.value.findIndex((item) => item.id === data.deployment!.id);
      if (index >= 0) deployments.value[index] = data.deployment;
    } else if (data.state && active.value) {
      active.value = { ...active.value, state: data.state as Deployment['state'], ...(data.message ? { message: data.message } : {}) };
    }
    void nextTick(() => {
      if (logBox.value) logBox.value.scrollTop = logBox.value.scrollHeight;
    });
  });
  ws.connect();
}

async function rollback(deployment: Deployment): Promise<void> {
  try {
    await ElMessageBox.confirm(`将「${deployment.appName}」回滚到部署 ${shortId(deployment.id)}（${shortSha(deployment.commit)}）？`, '回滚确认', { type: 'warning' });
    const accepted = await api.post<{ deploymentId: string }>(`/apps/${deployment.appId}/rollback`, { deploymentId: deployment.id });
    ElMessage.success('回滚已开始');
    await router.replace({ name: 'deployments', query: { deploymentId: accepted.deploymentId } });
    await load();
  } catch (error) {
    if (error !== 'cancel') ElMessage.error(errorMessage(error));
  }
}

onMounted(() => void load());
onBeforeUnmount(() => ws?.close());
</script>

<style scoped>
.detail {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.clickable :deep(.el-table__row) {
  cursor: pointer;
}
</style>
