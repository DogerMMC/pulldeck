<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>应用</h1>
        <p>应用 CRUD、一键部署、回滚、环境变量（密钥脱敏）与域名配置</p>
      </div>
      <div class="toolbar">
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
        <el-button v-if="auth.canWrite" type="primary" :icon="Plus" @click="openCreate">新建应用</el-button>
      </div>
    </div>

    <div class="panel">
      <el-table :data="apps" size="small" v-loading="loading" empty-text="还没有应用">
        <el-table-column label="应用" min-width="170">
          <template #default="{ row }">
            <router-link :to="{ name: 'app-detail', params: { id: row.id } }" class="app-link">{{ row.name }}</router-link>
            <div class="muted small mono">{{ row.slug }} · {{ row.environment }}</div>
          </template>
        </el-table-column>
        <el-table-column label="镜像" min-width="200">
          <template #default="{ row }">
            <span class="mono small">{{ row.imageRepo }}</span>
            <div class="muted small">tag: {{ row.imageTagTemplate }} · {{ row.build.mode === 'build' ? '构建' : '拉取' }}</div>
          </template>
        </el-table-column>
        <el-table-column label="域名" min-width="150">
          <template #default="{ row }">
            <span v-if="row.domains.length === 0" class="muted">—</span>
            <el-tag v-for="domain in row.domains" :key="domain.host" size="small" effect="plain" style="margin-right: 4px">{{ domain.host }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="最近部署" width="130">
          <template #default="{ row }">
            <el-tag v-if="row.runtime?.lastState" size="small" :type="deployStateMeta(row.runtime.lastState).type" effect="light">
              {{ deployStateMeta(row.runtime.lastState).label }}
            </el-tag>
            <span v-else class="muted small">未部署</span>
            <div class="muted small">{{ relativeTime(row.runtime?.lastDeployedAt) }}</div>
          </template>
        </el-table-column>
        <el-table-column label="访问地址" min-width="160">
          <template #default="{ row }">
            <a v-if="row.runtime?.url" :href="row.runtime.url" target="_blank" rel="noreferrer" class="mono small">{{ truncate(row.runtime.url, 34) }}</a>
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="260" fixed="right">
          <template #default="{ row }">
            <div class="toolbar">
              <el-button v-if="auth.canWrite" size="small" type="primary" :icon="Rocket" :loading="deployingId === row.id" @click="deploy(row)">部署</el-button>
              <el-button size="small" plain @click="router.push({ name: 'app-detail', params: { id: row.id } })">详情</el-button>
              <el-dropdown v-if="auth.canWrite" trigger="click" @command="(command: string) => onCommand(command, row)">
                <el-button size="small" plain :icon="MoreHorizontal" />
                <template #dropdown>
                  <el-dropdown-menu>
                    <el-dropdown-item command="edit"><el-icon><Pencil /></el-icon> 编辑</el-dropdown-item>
                    <el-dropdown-item command="rollback"><el-icon><Undo2 /></el-icon> 回滚</el-dropdown-item>
                    <el-dropdown-item command="delete" divided><el-icon><Trash2 /></el-icon> 删除</el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
            </div>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <!-- create / edit dialog -->
    <el-dialog v-model="dialog" :title="editingId ? '编辑应用' : '新建应用'" width="760px" top="6vh" destroy-on-close>
      <el-form ref="formRef" :model="form" label-width="120px" label-position="left">
        <el-tabs v-model="formTab">
          <el-tab-pane label="基础" name="basic">
            <el-form-item label="名称" required>
              <el-input v-model="form.name" placeholder="例如：订单服务" @input="onNameInput" />
            </el-form-item>
            <el-form-item label="Slug" required>
              <el-input v-model="form.slug" placeholder="order-api" />
            </el-form-item>
            <el-form-item label="环境">
              <el-select v-model="form.environment" style="width: 180px">
                <el-option label="prod" value="prod" />
                <el-option label="staging" value="staging" />
                <el-option label="dev" value="dev" />
              </el-select>
            </el-form-item>
            <el-form-item label="仓库地址" required>
              <el-input v-model="form.repoUrl" placeholder="https://github.com/acme/order-api.git" />
            </el-form-item>
            <el-form-item label="分支">
              <el-input v-model="form.branch" placeholder="main" />
            </el-form-item>
            <el-form-item label="镜像仓库" required>
              <el-input v-model="form.imageRepo" placeholder="ghcr.io/acme/order-api" />
            </el-form-item>
            <el-form-item label="Tag 模板">
              <el-input v-model="form.imageTagTemplate" placeholder="{sha8}" />
              <div class="muted small">支持 {sha8}、{sha}、{branch}</div>
            </el-form-item>
            <el-form-item label="容器端口">
              <el-input-number v-model="form.containerPort" :min="1" :max="65535" />
              <el-select v-model="form.portMode" style="width: 130px; margin-left: 10px">
                <el-option label="自动分配" value="auto" />
                <el-option label="固定端口" value="fixed" />
              </el-select>
              <el-input-number v-if="form.portMode === 'fixed'" v-model="form.hostPort" :min="1" :max="65535" style="margin-left: 10px" />
            </el-form-item>
            <el-form-item label="构建方式">
              <el-radio-group v-model="form.build.mode">
                <el-radio-button value="pull">拉取镜像（推荐）</el-radio-button>
                <el-radio-button value="build">Daemon 构建</el-radio-button>
              </el-radio-group>
            </el-form-item>
            <template v-if="form.build.mode === 'build'">
              <el-form-item label="Dockerfile">
                <el-input v-model="form.build.dockerfile" placeholder="Dockerfile" />
              </el-form-item>
              <el-form-item label="目标阶段">
                <el-input v-model="form.build.target" placeholder="可选，多阶段构建的 --target" />
              </el-form-item>
              <el-form-item label="推送镜像到">
                <el-input v-model="form.build.pushTo" placeholder="可选：构建后推送到 registry，例如 ghcr.io/acme/order-api" />
              </el-form-item>
            </template>
            <el-form-item label="重启策略">
              <el-select v-model="form.restartPolicy" style="width: 180px">
                <el-option label="unless-stopped" value="unless-stopped" />
                <el-option label="always" value="always" />
                <el-option label="on-failure" value="on-failure" />
                <el-option label="no" value="no" />
              </el-select>
            </el-form-item>
            <el-form-item label="保留镜像版本">
              <el-input-number v-model="form.keepImageVersions" :min="1" :max="20" />
            </el-form-item>
          </el-tab-pane>

          <el-tab-pane label="环境变量" name="env">
            <div class="muted small" style="margin-bottom: 8px">
              值支持引用：<code>${var:KEY}</code>、<code>${secret:KEY}</code>、<code>${group:NAME}</code>（group 需整值使用）。
            </div>
            <div v-for="(item, index) in envRows" :key="index" class="env-row">
              <el-input v-model="item.key" placeholder="KEY" style="width: 220px" />
              <el-input v-model="item.value" placeholder="value 或 ${var:KEY}" />
              <el-button :icon="Trash2" text @click="envRows.splice(index, 1)" />
            </div>
            <el-button size="small" :icon="Plus" @click="envRows.push({ key: '', value: '' })">添加变量</el-button>
          </el-tab-pane>

          <el-tab-pane label="域名与健康检查" name="net">
            <div class="panel-title">域名绑定 <span class="hint">Caddy 自动签发 HTTPS；填写证书文件路径则使用目标服务器上已有证书（跳过 ACME）</span></div>
            <div v-for="(domain, index) in form.domains" :key="index" class="domain-card">
              <div class="env-row">
                <el-input v-model="domain.host" placeholder="api.example.com" style="width: 260px" />
                <el-input v-model="domain.path" placeholder="/" style="width: 110px" />
                <el-switch v-model="domain.tls" active-text="HTTPS" />
                <el-button :icon="Trash2" text @click="form.domains.splice(index, 1)" />
              </div>
              <div v-if="domain.tls" class="env-row">
                <el-input v-model="domain.certFile" placeholder="已有证书路径（可选），如 /etc/ssl/app.crt" style="width: 300px" />
                <el-input v-model="domain.keyFile" placeholder="私钥路径（可选），如 /etc/ssl/app.key" style="width: 300px" />
              </div>
            </div>
            <el-button size="small" :icon="Plus" @click="form.domains.push({ host: '', path: '/', tls: true, certFile: '', keyFile: '' })">添加域名</el-button>

            <div class="panel-title" style="margin-top: 18px">健康检查门禁</div>
            <el-form-item label="类型">
              <el-select v-model="form.healthCheck.type" style="width: 160px">
                <el-option label="HTTP" value="http" />
                <el-option label="TCP" value="tcp" />
                <el-option label="容器内命令" value="command" />
                <el-option label="不检查" value="none" />
              </el-select>
            </el-form-item>
            <el-form-item v-if="form.healthCheck.type === 'http'" label="路径">
              <el-input v-model="form.healthCheck.path" placeholder="/health" />
            </el-form-item>
            <el-form-item v-if="form.healthCheck.type === 'command'" label="命令">
              <el-input v-model="form.healthCheck.command" placeholder="curl -fsS http://127.0.0.1:8080/health" />
            </el-form-item>
            <el-form-item v-if="form.healthCheck.type !== 'none'" label="重试">
              <el-input-number v-model="form.healthCheck.retries" :min="1" :max="60" />
              <span class="muted small" style="margin-left: 10px">间隔 {{ form.healthCheck.intervalMs }}ms · 超时 {{ form.healthCheck.timeoutMs }}ms</span>
            </el-form-item>
          </el-tab-pane>

          <el-tab-pane label="卷与自动拉取" name="more">
            <div class="panel-title">.env 文件与私有镜像仓库</div>
            <el-form-item label="envFile">
              <el-input v-model="form.envFile" placeholder="服务器上的 .env 路径（可选），如 /srv/app/.env" />
              <div class="muted small">文件中的 KEY=VALUE 作为基础环境变量注入；应用 env 与配置中心同名项优先</div>
            </el-form-item>
            <el-form-item label="镜像仓库凭据">
              <el-input v-model="form.registry.server" placeholder="ghcr.io（Docker Hub 留空）" style="width: 180px" />
              <el-input v-model="form.registry.username" placeholder="用户名" style="width: 150px; margin-left: 8px" />
              <el-input v-model="form.registry.password" type="password" show-password :placeholder="editingId && form.registry.hasPassword ? '已保存，留空保持不变' : '密码 / PAT（只写）'" style="width: 200px; margin-left: 8px" />
              <el-checkbox v-if="editingId && form.registry.hasPassword" v-model="form.registry.clear" style="margin-left: 8px">清除</el-checkbox>
            </el-form-item>
            <el-form-item label="Docker 网络">
              <el-input v-model="form.network" placeholder="共享网络名（可选），如 pulldeck-net" />
              <div class="muted small">加入后容器以 slug 作为网络别名，应用可通过 <code>http://&lt;db-slug&gt;:5432</code> 访问同网络的数据库容器</div>
            </el-form-item>

            <div class="panel-title" style="margin-top: 18px">卷挂载</div>
            <div v-for="(volume, index) in form.volumes" :key="index" class="env-row">
              <el-input v-model="volume.source" placeholder="volume 名或宿主机路径" style="width: 240px" />
              <el-input v-model="volume.target" placeholder="/data" style="width: 200px" />
              <el-switch v-model="volume.readOnly" active-text="只读" />
              <el-button :icon="Trash2" text @click="form.volumes.splice(index, 1)" />
            </div>
            <el-button size="small" :icon="Plus" @click="form.volumes.push({ source: '', target: '', readOnly: false })">添加卷</el-button>

            <div class="panel-title" style="margin-top: 18px">自动拉取</div>
            <el-form-item label="轮询">
              <el-switch v-model="form.autoPull.enabled" />
              <span class="muted small" style="margin-left: 10px">每 {{ form.autoPull.intervalSeconds }} 秒 git ls-remote 比对 SHA</span>
              <el-input-number v-model="form.autoPull.intervalSeconds" :min="30" :max="86400" style="margin-left: 10px" />
            </el-form-item>
            <el-form-item label="Webhook">
              <el-switch v-model="form.autoPull.webhook.enabled" />
              <el-input v-model="form.autoPull.webhook.secret" type="password" show-password placeholder="HMAC 密钥（至少 8 位）" style="width: 260px; margin-left: 10px" />
              <el-input v-model="form.autoPull.webhook.branchFilter" placeholder="分支过滤（可选）" style="width: 180px; margin-left: 10px" />
            </el-form-item>
            <el-form-item label="备注">
              <el-input v-model="form.notes" type="textarea" :rows="2" />
            </el-form-item>
          </el-tab-pane>
        </el-tabs>
      </el-form>
      <template #footer>
        <el-button @click="dialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">{{ editingId ? '保存' : '创建' }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { MoreHorizontal, Pencil, Plus, RefreshCw, Rocket, Trash2, Undo2 } from 'lucide-vue-next';
import type { AppConfig, AppListItem, AppUpdateInput, DeployInput } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { relativeTime, truncate } from '@/utils/format';
import { deployStateMeta } from '@/utils/status';

const router = useRouter();
const auth = useAuthStore();

const loading = ref(false);
const saving = ref(false);
const deployingId = ref<string>();
const apps = ref<AppListItem[]>([]);

const dialog = ref(false);
const formTab = ref('basic');
const editingId = ref<string>();
const envRows = ref<Array<{ key: string; value: string }>>([]);

interface AppForm {
  name: string;
  slug: string;
  environment: string;
  repoUrl: string;
  branch: string;
  imageRepo: string;
  imageTagTemplate: string;
  containerPort: number;
  portMode: 'auto' | 'fixed';
  hostPort: number | undefined;
  containerName: string;
  restartPolicy: string;
  keepImageVersions: number;
  build: { mode: 'pull' | 'build'; dockerfile: string; context: string; target?: string; pushTo?: string; args: Record<string, string> };
  healthCheck: { type: 'http' | 'tcp' | 'command' | 'none'; path: string; port?: number; expectStatusMin: number; expectStatusMax: number; intervalMs: number; timeoutMs: number; retries: number; startPeriodMs: number; command?: string };
  domains: Array<{ host: string; path: string; tls: boolean; certFile?: string; keyFile?: string }>;
  volumes: Array<{ source: string; target: string; readOnly: boolean }>;
  autoPull: { enabled: boolean; intervalSeconds: number; webhook: { enabled: boolean; secret?: string; branchFilter?: string } };
  envFile: string;
  registry: { server: string; username: string; password: string; hasPassword?: boolean; clear?: boolean };
  network: string;
  notes?: string;
}

function blankForm(): AppForm {
  return {
    name: '',
    slug: '',
    environment: 'prod',
    repoUrl: '',
    branch: 'main',
    imageRepo: '',
    imageTagTemplate: '{sha8}',
    containerPort: 80,
    portMode: 'auto',
    hostPort: undefined,
    containerName: '',
    restartPolicy: 'unless-stopped',
    keepImageVersions: 3,
    build: { mode: 'pull', dockerfile: 'Dockerfile', context: '.', args: {} },
    healthCheck: { type: 'http', path: '/', expectStatusMin: 200, expectStatusMax: 399, intervalMs: 2000, timeoutMs: 5000, retries: 10, startPeriodMs: 0 },
    domains: [],
    volumes: [],
    autoPull: { enabled: false, intervalSeconds: 120, webhook: { enabled: false } },
    envFile: '',
    registry: { server: '', username: '', password: '' },
    network: '',
    notes: '',
  };
}

const form = reactive<AppForm>(blankForm());
let slugTouched = false;

function onNameInput(): void {
  if (slugTouched) return;
  form.slug = form.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function openCreate(): void {
  editingId.value = undefined;
  slugTouched = false;
  Object.assign(form, blankForm());
  envRows.value = [];
  formTab.value = 'basic';
  dialog.value = true;
}

function openEdit(app: AppConfig): void {
  editingId.value = app.id;
  slugTouched = true;
  Object.assign(form, blankForm(), {
    name: app.name,
    slug: app.slug,
    environment: app.environment,
    repoUrl: app.repoUrl,
    branch: app.branch,
    imageRepo: app.imageRepo,
    imageTagTemplate: app.imageTagTemplate,
    containerPort: app.containerPort,
    portMode: app.portMode,
    hostPort: app.hostPort,
    containerName: app.containerName ?? '',
    restartPolicy: app.restartPolicy,
    keepImageVersions: app.keepImageVersions,
    build: { ...blankForm().build, ...app.build },
    healthCheck: { ...blankForm().healthCheck, ...app.healthCheck },
    domains: app.domains.map((domain) => ({ ...domain })),
    volumes: app.volumes.map((volume) => ({ ...volume })),
    autoPull: {
      enabled: app.autoPull.enabled,
      intervalSeconds: app.autoPull.intervalSeconds,
      webhook: { enabled: app.autoPull.webhook.enabled, branchFilter: app.autoPull.webhook.branchFilter ?? '' },
    },
    envFile: app.envFile ?? '',
    registry: {
      server: app.registry?.server ?? '',
      username: app.registry?.username ?? '',
      password: '',
      hasPassword: app.registry?.hasPassword ?? false,
    },
    network: app.network ?? '',
    notes: app.notes ?? '',
  });
  envRows.value = Object.entries(app.env).map(([key, value]) => ({ key, value }));
  formTab.value = 'basic';
  dialog.value = true;
}

function buildPayload(): Record<string, unknown> {
  const env: Record<string, string> = {};
  for (const row of envRows.value) {
    if (row.key.trim()) env[row.key.trim()] = row.value;
  }
  const payload: Record<string, unknown> = {
    name: form.name.trim(),
    slug: form.slug.trim(),
    environment: form.environment,
    repoUrl: form.repoUrl.trim(),
    branch: form.branch.trim() || 'main',
    imageRepo: form.imageRepo.trim(),
    imageTagTemplate: form.imageTagTemplate.trim() || '{sha8}',
    containerPort: form.containerPort,
    portMode: form.portMode,
    ...(form.portMode === 'fixed' && form.hostPort ? { hostPort: form.hostPort } : {}),
    ...(form.containerName ? { containerName: form.containerName } : {}),
    restartPolicy: form.restartPolicy,
    keepImageVersions: form.keepImageVersions,
    build: {
      mode: form.build.mode,
      dockerfile: form.build.dockerfile || 'Dockerfile',
      context: form.build.context || '.',
      args: form.build.args ?? {},
      ...(form.build.target ? { target: form.build.target } : {}),
      ...(form.build.pushTo ? { pushTo: form.build.pushTo } : {}),
    },
    healthCheck: {
      ...form.healthCheck,
      ...(form.healthCheck.command ? { command: form.healthCheck.command } : {}),
    },
    domains: form.domains
      .filter((domain) => domain.host.trim())
      .map((domain) => ({
        host: domain.host.trim(),
        path: domain.path || '/',
        tls: domain.tls,
        ...(domain.certFile?.trim() ? { certFile: domain.certFile.trim() } : {}),
        ...(domain.keyFile?.trim() ? { keyFile: domain.keyFile.trim() } : {}),
      })),
    volumes: form.volumes.filter((volume) => volume.source.trim() && volume.target.trim()),
    env,
    ...(form.envFile.trim() ? { envFile: form.envFile.trim() } : {}),
    ...(form.network.trim() ? { network: form.network.trim() } : {}),
    ...(form.registry.username.trim()
      ? {
          registry: {
            ...(form.registry.server.trim() ? { server: form.registry.server.trim() } : {}),
            username: form.registry.username.trim(),
            ...(form.registry.password ? { password: form.registry.password } : {}),
          },
        }
      : {}),
    ...(form.registry.clear ? { clearRegistry: true } : {}),
    autoPull: {
      enabled: form.autoPull.enabled,
      intervalSeconds: form.autoPull.intervalSeconds,
      webhook: {
        enabled: form.autoPull.webhook.enabled,
        ...(form.autoPull.webhook.secret ? { secret: form.autoPull.webhook.secret } : {}),
        ...(form.autoPull.webhook.branchFilter ? { branchFilter: form.autoPull.webhook.branchFilter } : {}),
      },
    },
    ...(form.notes ? { notes: form.notes } : {}),
  };
  return payload;
}

async function save(): Promise<void> {
  if (!form.name.trim() || !form.repoUrl.trim() || !form.imageRepo.trim() || !form.slug.trim()) {
    ElMessage.warning('请填写名称、Slug、仓库地址和镜像仓库');
    return;
  }
  saving.value = true;
  try {
    const payload = buildPayload();
    if (editingId.value) {
      await api.put(`/apps/${editingId.value}`, payload as AppUpdateInput);
      ElMessage.success('已保存');
    } else {
      await api.post('/apps', payload);
      ElMessage.success('已创建');
    }
    dialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function deploy(app: AppListItem): Promise<void> {
  deployingId.value = app.id;
  try {
    const input: DeployInput = { rebuild: false, skipHealthcheck: false };
    const accepted = await api.post<{ deploymentId: string }>(`/apps/${app.id}/deploy`, input);
    ElMessage.success('已开始部署');
    await router.push({ name: 'deployments', query: { deploymentId: accepted.deploymentId } });
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    deployingId.value = undefined;
  }
}

async function onCommand(command: string, app: AppListItem): Promise<void> {
  if (command === 'edit') openEdit(app);
  else if (command === 'rollback') {
    try {
      await ElMessageBox.confirm(`回滚「${app.name}」到上一个成功版本？`, '回滚确认', { type: 'warning' });
      const accepted = await api.post<{ deploymentId: string }>(`/apps/${app.id}/rollback`, {});
      ElMessage.success('已开始回滚');
      await router.push({ name: 'deployments', query: { deploymentId: accepted.deploymentId } });
    } catch (error) {
      if (error !== 'cancel') ElMessage.error(errorMessage(error));
    }
  } else if (command === 'delete') {
    try {
      await ElMessageBox.confirm(`删除应用「${app.name}」？此操作不会删除远端镜像和已运行容器。`, '删除确认', { type: 'warning' });
      await api.delete(`/apps/${app.id}`);
      ElMessage.success('已删除');
      await load();
    } catch (error) {
      if (error !== 'cancel') ElMessage.error(errorMessage(error));
    }
  }
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const response = await api.get<{ items: AppListItem[] }>('/apps');
    apps.value = response.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

void load();
</script>

<style scoped>
.app-link {
  font-weight: 600;
}

.env-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}

.domain-card {
  padding: 10px 12px;
  margin-bottom: 10px;
  border: 1px solid var(--pd-border);
  border-radius: 10px;
  background: #fafbfc;
}
</style>
