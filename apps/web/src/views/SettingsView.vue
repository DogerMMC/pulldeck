<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>系统设置</h1>
        <p>鉴权、轮询间隔、磁盘阈值、清理策略、反代、自更新（部分配置热加载，无需重启）</p>
      </div>
      <div class="toolbar">
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
        <el-button v-if="auth.isAdmin" type="primary" :loading="saving" @click="save">保存设置</el-button>
      </div>
    </div>

    <div class="panel" v-if="form">
      <el-tabs v-model="tab">
        <el-tab-pane label="基础与鉴权" name="basic">
          <el-form label-width="180px" label-position="left" style="max-width: 720px">
            <el-form-item label="公开访问地址">
              <el-input v-model="form.publicUrl" placeholder="https://pulldeck.example.com" />
              <div class="muted small">用于生成应用访问地址、Webhook 回调说明</div>
            </el-form-item>
            <el-form-item label="日志级别">
              <el-select v-model="form.logLevel" style="width: 150px">
                <el-option label="debug" value="debug" />
                <el-option label="info" value="info" />
                <el-option label="warn" value="warn" />
                <el-option label="error" value="error" />
              </el-select>
            </el-form-item>
            <el-form-item label="会话有效期（分钟）"><el-input-number v-model="form.sessionTtlMinutes" :min="5" :max="43200" /></el-form-item>
            <el-form-item label="Desktop Token 有效期（天）"><el-input-number v-model="form.desktopTokenTtlDays" :min="1" :max="3650" /></el-form-item>
            <el-form-item label="热加载配置">
              <el-button @click="reload">重新读取配置（等价 SIGHUP）</el-button>
            </el-form-item>
          </el-form>
        </el-tab-pane>

        <el-tab-pane label="部署" name="deploy">
          <el-form label-width="180px" label-position="left" style="max-width: 720px">
            <el-form-item label="默认轮询间隔（秒）"><el-input-number v-model="form.deploy.pollDefaultSeconds" :min="30" :max="3600" /></el-form-item>
            <el-form-item label="默认保留镜像版本"><el-input-number v-model="form.deploy.keepImageVersions" :min="1" :max="10" /></el-form-item>
            <el-form-item label="健康检查重试次数"><el-input-number v-model="form.deploy.healthcheckRetries" :min="1" :max="60" /></el-form-item>
            <el-form-item label="健康检查超时（毫秒）"><el-input-number v-model="form.deploy.healthcheckTimeoutMs" :min="500" :max="120000" :step="500" /></el-form-item>
            <el-form-item label="并发部署数"><el-input-number v-model="form.deploy.concurrentDeployments" :min="1" :max="10" /></el-form-item>
            <el-form-item label="容器日志驱动">
              <el-select v-model="form.deploy.containerLog.driver" style="width: 150px">
                <el-option label="local（推荐）" value="local" />
                <el-option label="json-file" value="json-file" />
              </el-select>
            </el-form-item>
            <el-form-item label="日志单文件上限"><el-input v-model="form.deploy.containerLog.maxSize" placeholder="10m" style="width: 150px" /></el-form-item>
            <el-form-item label="日志保留文件数"><el-input-number v-model="form.deploy.containerLog.maxFiles" :min="1" :max="10" /></el-form-item>
          </el-form>
        </el-tab-pane>

        <el-tab-pane label="磁盘与清理" name="disk">
          <el-form label-width="180px" label-position="left" style="max-width: 720px">
            <el-form-item label="警告阈值（%）"><el-input-number v-model="form.disk.warnPercent" :min="1" :max="99" /></el-form-item>
            <el-form-item label="严重阈值（%）"><el-input-number v-model="form.disk.criticalPercent" :min="1" :max="100" /></el-form-item>
            <el-form-item label="构建缓存上限"><el-input v-model="form.disk.buildCacheLimit" placeholder="2GB" style="width: 150px" /></el-form-item>
            <el-form-item label="紧急时删除最老备份"><el-switch v-model="form.disk.emergencyDeletesOldestBackup" /></el-form-item>
            <el-form-item label="紧急时日志保留天数"><el-input-number v-model="form.disk.shrinkLogRetentionDays" :min="1" :max="30" /></el-form-item>
          </el-form>
        </el-tab-pane>

        <el-tab-pane label="监控" name="monitoring">
          <el-form label-width="180px" label-position="left" style="max-width: 720px">
            <el-form-item label="主机采集间隔（毫秒）"><el-input-number v-model="form.monitoring.hostIntervalMs" :min="1000" :max="60000" :step="1000" /></el-form-item>
            <el-form-item label="容器采集间隔（毫秒）"><el-input-number v-model="form.monitoring.containerIntervalMs" :min="1000" :max="120000" :step="1000" /></el-form-item>
            <el-form-item label="原始数据保留（小时）"><el-input-number v-model="form.monitoring.retention.rawHours" :min="1" :max="168" /></el-form-item>
            <el-form-item label="5min 数据保留（天）"><el-input-number v-model="form.monitoring.retention.fiveMinDays" :min="1" :max="90" /></el-form-item>
            <el-form-item label="1h 数据保留（天）"><el-input-number v-model="form.monitoring.retention.hourlyDays" :min="1" :max="365" /></el-form-item>
            <el-form-item label="告警去重窗口（秒）"><el-input-number v-model="form.monitoring.alertDedupeSeconds" :min="0" :max="86400" /></el-form-item>
          </el-form>
        </el-tab-pane>

        <el-tab-pane label="反代与自更新" name="caddy">
          <el-form label-width="180px" label-position="left" style="max-width: 720px">
            <el-form-item label="启用 Caddy 集成"><el-switch v-model="form.caddy.enabled" /></el-form-item>
            <el-form-item label="Caddy Admin API"><el-input v-model="form.caddy.adminUrl" placeholder="http://127.0.0.1:2019" /></el-form-item>
            <el-form-item label="ACME 邮箱"><el-input v-model="form.caddy.email" placeholder="ops@example.com" /></el-form-item>
            <el-form-item label="默认启用 HTTPS"><el-switch v-model="form.caddy.defaultTls" /></el-form-item>
            <el-divider />
            <el-form-item label="启用自更新"><el-switch v-model="form.selfUpdate.enabled" /></el-form-item>
            <el-form-item label="更新通道">
              <el-select v-model="form.selfUpdate.channel" style="width: 150px">
                <el-option label="stable" value="stable" />
                <el-option label="beta" value="beta" />
              </el-select>
            </el-form-item>
            <el-form-item label="应用更新命令"><el-input v-model="form.selfUpdate.applyCommand" placeholder="systemctl restart pulldeck" /></el-form-item>
            <el-form-item label="检查间隔（分钟）"><el-input-number v-model="form.selfUpdate.checkIntervalMinutes" :min="30" :max="1440" /></el-form-item>
          </el-form>
        </el-tab-pane>
      </el-tabs>
    </div>

    <div class="panel" v-if="updateStatus">
      <div class="panel-title">自更新状态</div>
      <div class="toolbar">
        <el-tag :type="updateStatus.updateAvailable ? 'warning' : 'info'">当前 v{{ updateStatus.currentVersion }}</el-tag>
        <el-tag v-if="updateStatus.remoteVersion" type="info" effect="plain">远端 v{{ updateStatus.remoteVersion }}</el-tag>
        <el-tag v-if="updateStatus.lastCheckedAt" type="info" effect="plain">检查于 {{ relativeTime(updateStatus.lastCheckedAt) }}</el-tag>
        <el-tag v-if="updateStatus.lastError" type="danger" effect="plain">{{ truncate(updateStatus.lastError, 50) }}</el-tag>
        <el-button size="small" :loading="checkingUpdate" @click="checkUpdate">检查更新</el-button>
        <el-button v-if="auth.isAdmin" size="small" type="primary" :disabled="!updateStatus.updateAvailable" @click="applyUpdate">应用更新</el-button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { RefreshCw } from 'lucide-vue-next';
import type { DaemonSettings, SelfUpdateStatus } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { relativeTime, truncate } from '@/utils/format';

const auth = useAuthStore();
const loading = ref(false);
const saving = ref(false);
const checkingUpdate = ref(false);
const tab = ref('basic');
const form = ref<DaemonSettings>();
const updateStatus = ref<SelfUpdateStatus>();

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [settings, status] = await Promise.all([
      api.get<DaemonSettings>('/settings'),
      api.get<SelfUpdateStatus>('/self-update').catch(() => undefined),
    ]);
    form.value = reactive(settings) as DaemonSettings;
    updateStatus.value = status;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

async function save(): Promise<void> {
  if (!form.value) return;
  saving.value = true;
  try {
    const { updatedAt: _updatedAt, ...payload } = form.value;
    const saved = await api.put<DaemonSettings>('/settings', payload);
    form.value = reactive(saved) as DaemonSettings;
    ElMessage.success('设置已保存（部分配置已热加载）');
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function reload(): Promise<void> {
  try {
    await api.post('/settings/reload');
    ElMessage.success('配置已重新读取');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function checkUpdate(): Promise<void> {
  checkingUpdate.value = true;
  try {
    updateStatus.value = await api.post<SelfUpdateStatus>('/self-update/check');
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    checkingUpdate.value = false;
  }
}

async function applyUpdate(): Promise<void> {
  try {
    const result = await api.post<{ ok: boolean; message: string }>('/self-update/apply');
    if (result.ok) ElMessage.success(result.message);
    else ElMessage.error(result.message);
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

void load();
</script>
