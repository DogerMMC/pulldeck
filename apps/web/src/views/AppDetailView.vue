<template>
  <div class="page" v-if="app">
    <div class="page-head">
      <div>
        <div class="toolbar" style="gap: 10px">
          <el-button text :icon="ArrowLeft" @click="router.push({ name: 'apps' })" />
          <h1>{{ app.name }}</h1>
          <el-tag size="small" effect="plain">{{ app.environment }}</el-tag>
          <el-tag v-if="app.runtime?.lastState" size="small" :type="deployStateMeta(app.runtime.lastState).type" effect="light">
            {{ deployStateMeta(app.runtime.lastState).label }}
          </el-tag>
        </div>
        <p>
          <span class="mono">{{ app.imageRepo }}</span> · 分支 {{ app.branch }} · 容器端口 {{ app.containerPort }}
          <template v-if="app.runtime?.url"> · <a :href="app.runtime.url" target="_blank" rel="noreferrer">{{ app.runtime.url }}</a></template>
        </p>
      </div>
      <div class="toolbar">
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
        <el-button v-if="auth.canWrite" :icon="Undo2" @click="rollback">回滚上一版</el-button>
        <el-button v-if="auth.canWrite" type="primary" :icon="Rocket" :loading="deploying" @click="deploy">立即部署</el-button>
      </div>
    </div>

    <div class="grid grid-4">
      <div class="stat-card">
        <div class="label">当前镜像</div>
        <div class="value mono" style="font-size: 13px; word-break: break-all">{{ app.runtime?.imageRef ?? '—' }}</div>
        <div class="sub mono">digest {{ shortSha(app.runtime?.digest, 19) }}</div>
      </div>
      <div class="stat-card">
        <div class="label">宿主端口</div>
        <div class="value">{{ app.runtime?.port ?? '—' }}</div>
        <div class="sub">{{ app.portMode === 'fixed' ? '固定端口' : '自动分配' }}</div>
      </div>
      <div class="stat-card">
        <div class="label">保留镜像版本</div>
        <div class="value">{{ app.keepImageVersions }}</div>
        <div class="sub">超出后由磁盘治理清理</div>
      </div>
      <div class="stat-card">
        <div class="label">健康检查</div>
        <div class="value" style="font-size: 18px">{{ app.healthCheck.type === 'none' ? '关闭' : app.healthCheck.type.toUpperCase() }}</div>
        <div class="sub">{{ app.healthCheck.type === 'http' ? app.healthCheck.path : app.healthCheck.type === 'command' ? truncate(app.healthCheck.command, 30) : `重试 ${app.healthCheck.retries} 次` }}</div>
      </div>
    </div>

    <div class="panel">
      <el-tabs v-model="tab">
        <el-tab-pane label="部署" name="deploy">
          <div class="deploy-form">
            <el-input v-model="commit" placeholder="指定 commit（可选，留空则用分支最新）" style="width: 360px" clearable />
            <el-checkbox v-model="rebuild">强制重新构建</el-checkbox>
            <el-button type="primary" :loading="deploying" :disabled="!auth.canWrite" :icon="Rocket" @click="deploy">开始部署</el-button>
          </div>
          <div class="muted small" style="margin: 6px 0 14px">
            状态机：pending → pull/build → start → healthcheck → success/failed → rollback。健康检查通过后才切换流量。
          </div>
          <el-table :data="deployments" size="small" empty-text="还没有部署记录">
            <el-table-column label="部署 ID" width="150">
              <template #default="{ row }"><span class="mono small">{{ shortId(row.id) }}</span></template>
            </el-table-column>
            <el-table-column label="状态" width="110">
              <template #default="{ row }">
                <el-tag size="small" :type="deployStateMeta(row.state).type">{{ deployStateMeta(row.state).label }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="触发" width="90">
              <template #default="{ row }"><span class="muted small">{{ triggerLabel(row.trigger) }}</span></template>
            </el-table-column>
            <el-table-column label="提交" width="100">
              <template #default="{ row }"><span class="mono small">{{ shortSha(row.commit) }}</span></template>
            </el-table-column>
            <el-table-column label="耗时" width="90">
              <template #default="{ row }"><span class="muted small">{{ formatDuration(row.durationMs) }}</span></template>
            </el-table-column>
            <el-table-column label="时间" width="130">
              <template #default="{ row }"><span class="muted small">{{ formatTime(row.startedAt, true) }}</span></template>
            </el-table-column>
            <el-table-column label="操作" width="160" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" plain @click="openDeploy(row)">日志</el-button>
                  <el-button v-if="row.state === 'success' && auth.canWrite" size="small" plain @click="rollbackTo(row)">回滚到此</el-button>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane label="配置" name="config">
          <div class="grid grid-2">
            <div>
              <div class="panel-title">环境变量 <span class="hint">${var:…} / ${secret:…} / ${group:…} 在部署时解析注入</span></div>
              <el-table :data="envRows" size="small" empty-text="未配置环境变量">
                <el-table-column prop="key" label="Key" width="180" />
                <el-table-column label="Value" min-width="200">
                  <template #default="{ row }">
                    <span class="mono small">{{ row.value }}</span>
                    <el-tag v-if="row.ref?.includes('secret')" size="small" type="warning" effect="plain" style="margin-left: 6px">密钥引用</el-tag>
                  </template>
                </el-table-column>
              </el-table>
              <el-alert v-if="configCheck && !configCheck.ok" type="error" :closable="false" show-icon style="margin-top: 12px"
                :title="`配置引用缺失：${configCheck.missing.join('、')}`" description="部署前会校验引用，缺失将阻止部署。请到“配置与密钥”中补全。" />
              <el-alert v-else-if="configCheck?.ok" type="success" :closable="false" show-icon style="margin-top: 12px" title="配置引用校验通过" />
            </div>
            <div>
              <div class="panel-title">域名</div>
              <el-table :data="app.domains" size="small" empty-text="未绑定域名">
                <el-table-column prop="host" label="域名" />
                <el-table-column prop="path" label="路径" width="90" />
                <el-table-column label="HTTPS" width="80">
                  <template #default="{ row }"><el-tag size="small" :type="row.tls ? 'success' : 'info'">{{ row.tls ? '自动' : '关闭' }}</el-tag></template>
                </el-table-column>
              </el-table>
              <div class="panel-title" style="margin-top: 16px">卷挂载</div>
              <el-table :data="app.volumes" size="small" empty-text="未挂载卷">
                <el-table-column prop="source" label="源" min-width="140" />
                <el-table-column prop="target" label="目标" min-width="120" />
                <el-table-column label="只读" width="70">
                  <template #default="{ row }">{{ row.readOnly ? '是' : '否' }}</template>
                </el-table-column>
              </el-table>
            </div>
          </div>
        </el-tab-pane>

        <el-tab-pane label="运行时 Token" name="tokens">
          <div class="muted small" style="margin-bottom: 10px">
            App 可用专属 token 调用 <code>POST /api/v1/config/resolve</code> 拉取自身作用域的配置（支持热更新），token 只能解析自身配置，可随时吊销。
          </div>
          <div class="toolbar" style="margin-bottom: 10px">
            <el-input v-model="tokenName" placeholder="token 名称" style="width: 200px" />
            <el-button type="primary" :disabled="!auth.canWrite" :loading="creatingToken" @click="createToken">创建 Token</el-button>
          </div>
          <el-alert v-if="newToken" type="success" :closable="false" show-icon style="margin-bottom: 10px"
            :title="`新 Token（只显示一次）：${newToken}`" />
          <el-table :data="tokens" size="small" empty-text="还没有运行时 token">
            <el-table-column prop="name" label="名称" width="160" />
            <el-table-column label="前缀" width="150"><template #default="{ row }"><span class="mono small">{{ row.prefix }}…</span></template></el-table-column>
            <el-table-column label="创建" width="130"><template #default="{ row }"><span class="muted small">{{ formatTime(row.createdAt, true) }}</span></template></el-table-column>
            <el-table-column label="最近使用" width="130"><template #default="{ row }"><span class="muted small">{{ relativeTime(row.lastUsedAt) }}</span></template></el-table-column>
            <el-table-column label="状态" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="row.revokedAt ? 'info' : 'success'">{{ row.revokedAt ? '已吊销' : '有效' }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="100">
              <template #default="{ row }">
                <el-button v-if="!row.revokedAt && auth.canWrite" size="small" type="danger" plain @click="revokeToken(row.id)">吊销</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>

    <!-- deployment log drawer -->
    <el-drawer v-model="deployDrawer" :title="`部署日志 · ${shortId(activeDeployment?.id)}`" size="56%" destroy-on-close>
      <div v-if="activeDeployment" class="deploy-detail">
        <div class="toolbar">
          <el-tag :type="deployStateMeta(activeDeployment.state).type">{{ deployStateMeta(activeDeployment.state).label }}</el-tag>
          <span class="muted small">触发者 {{ activeDeployment.triggeredBy }}</span>
          <span class="muted small" v-if="activeDeployment.durationMs">耗时 {{ formatDuration(activeDeployment.durationMs) }}</span>
        </div>
        <div ref="logBox" class="terminal" style="min-height: 360px">
          <div v-for="(line, index) in activeLogs" :key="index" class="log-line" :class="line.level">
            <span class="ts">{{ formatTime(line.ts, true) }}</span>
            <span>{{ line.message }}</span>
          </div>
          <div v-if="activeLogs.length === 0" class="muted">等待日志…</div>
        </div>
      </div>
    </el-drawer>
  </div>
  <div v-else class="panel empty" v-loading="loading">加载中…</div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { ArrowLeft, RefreshCw, Rocket, Undo2 } from 'lucide-vue-next';
import type { AppConfigToken, AppListItem, Deployment, DeploymentLogEntry } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { WsClient } from '@/api/ws';
import { useAuthStore } from '@/stores/auth';
import { formatDuration, formatTime, relativeTime, shortId, shortSha, truncate } from '@/utils/format';
import { deployStateMeta } from '@/utils/status';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();

const appId = computed(() => String(route.params.id));
const app = ref<AppListItem>();
const loading = ref(false);
const deploying = ref(false);
const tab = ref('deploy');
const deployments = ref<Deployment[]>([]);
const configCheck = ref<{ ok: boolean; missing: string[] }>();

const commit = ref('');
const rebuild = ref(false);

const tokens = ref<AppConfigToken[]>([]);
const tokenName = ref('runtime');
const newToken = ref('');
const creatingToken = ref(false);

const deployDrawer = ref(false);
const activeDeployment = ref<Deployment>();
const activeLogs = ref<DeploymentLogEntry[]>([]);
const logBox = ref<HTMLDivElement>();
let deployWs: WsClient | undefined;

const envRows = computed(() =>
  app.value ? Object.entries(app.value.env).map(([key, value]) => ({ key, value, ref: value })) : [],
);

function triggerLabel(trigger: string): string {
  return ({ manual: '手动', poll: '轮询', webhook: 'Webhook', cron: '定时', rollback: '回滚', recovery: '恢复' } as Record<string, string>)[trigger] ?? trigger;
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [appRes, deployRes, tokenRes, checkRes] = await Promise.all([
      api.get<AppListItem>(`/apps/${appId.value}`),
      api.get<{ items: Deployment[] }>('/deployments', { appId: appId.value, limit: 50 }),
      api.get<{ items: AppConfigToken[] }>(`/apps/${appId.value}/config-tokens`),
      api.get<{ ok: boolean; missing: string[] }>(`/apps/${appId.value}/config-check`).catch(() => undefined),
    ]);
    app.value = appRes;
    deployments.value = deployRes.items;
    tokens.value = tokenRes.items;
    configCheck.value = checkRes;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

async function deploy(): Promise<void> {
  deploying.value = true;
  try {
    const accepted = await api.post<{ deploymentId: string }>(`/apps/${appId.value}/deploy`, {
      ...(commit.value.trim() ? { commit: commit.value.trim() } : {}),
      rebuild: rebuild.value,
      skipHealthcheck: false,
    });
    ElMessage.success('部署已开始');
    commit.value = '';
    await load();
    const created = deployments.value.find((item) => item.id === accepted.deploymentId);
    if (created) openDeploy(created);
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    deploying.value = false;
  }
}

async function rollback(): Promise<void> {
  try {
    await ElMessageBox.confirm('回滚到上一个成功部署？', '回滚确认', { type: 'warning' });
    const accepted = await api.post<{ deploymentId: string }>(`/apps/${appId.value}/rollback`, {});
    ElMessage.success('回滚已开始');
    await load();
    const created = deployments.value.find((item) => item.id === accepted.deploymentId);
    if (created) openDeploy(created);
  } catch (error) {
    if (error !== 'cancel') ElMessage.error(errorMessage(error));
  }
}

async function rollbackTo(target: Deployment): Promise<void> {
  try {
    await ElMessageBox.confirm(`回滚到部署 ${shortId(target.id)}（${shortSha(target.commit)}）？`, '回滚确认', { type: 'warning' });
    const accepted = await api.post<{ deploymentId: string }>(`/apps/${appId.value}/rollback`, { deploymentId: target.id });
    ElMessage.success('回滚已开始');
    await load();
    const created = deployments.value.find((item) => item.id === accepted.deploymentId);
    if (created) openDeploy(created);
  } catch (error) {
    if (error !== 'cancel') ElMessage.error(errorMessage(error));
  }
}

async function openDeploy(deployment: Deployment): Promise<void> {
  deployDrawer.value = true;
  activeDeployment.value = deployment;
  activeLogs.value = [];
  const detail = await api.get<{ logs: DeploymentLogEntry[] }>(`/deployments/${deployment.id}`).catch(() => undefined);
  if (detail) activeLogs.value = detail.logs;
  deployWs?.close();
  deployWs = new WsClient(`/ws/deploy/${deployment.id}`);
  deployWs.on('deploy', (data: { state?: string; log?: DeploymentLogEntry; deployment?: Deployment }) => {
    if (data.log) activeLogs.value.push(data.log);
    if (data.state && activeDeployment.value) activeDeployment.value = { ...activeDeployment.value, state: data.state as Deployment['state'] };
    if (data.deployment) activeDeployment.value = data.deployment;
    void nextTick(() => {
      if (logBox.value) logBox.value.scrollTop = logBox.value.scrollHeight;
    });
  });
  deployWs.connect();
}

async function createToken(): Promise<void> {
  creatingToken.value = true;
  try {
    const created = await api.post<{ token: string; record: AppConfigToken }>(`/apps/${appId.value}/config-tokens`, { name: tokenName.value || 'runtime' });
    newToken.value = created.token;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    creatingToken.value = false;
  }
}

async function revokeToken(id: string): Promise<void> {
  try {
    await api.post(`/config-tokens/${id}/revoke`);
    ElMessage.success('已吊销');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

watch(
  () => route.params.id,
  () => {
    void load();
  },
);

void load();
onBeforeUnmount(() => deployWs?.close());
</script>

<style scoped>
.deploy-form {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.deploy-detail {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
</style>
