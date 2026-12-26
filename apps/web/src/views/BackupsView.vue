<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>备份</h1>
        <p>卷备份（硬链接增量，默认保留 3 份）、手动备份 / 恢复与定时策略</p>
      </div>
      <div class="toolbar">
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">立即备份 <span class="hint">卷名或宿主机绝对路径；命名卷通过一次性容器导出</span></div>
      <div class="toolbar">
        <el-input v-model="backupForm.volume" placeholder="例如 app_data 或 /srv/app/data" style="width: 320px" />
        <el-select v-model="backupForm.appId" placeholder="关联应用（可选）" clearable style="width: 200px">
          <el-option v-for="app in apps" :key="app.id" :label="app.name" :value="app.id" />
        </el-select>
        <el-input-number v-model="backupForm.keep" :min="1" :max="30" style="width: 110px" />
        <span class="muted small">保留份数</span>
        <el-button v-if="auth.canWrite" type="primary" :icon="Archive" :loading="backingUp" @click="runBackup">开始备份</el-button>
      </div>
    </div>

    <div class="panel">
      <el-tabs v-model="tab">
        <el-tab-pane label="备份列表" name="backups">
          <el-table :data="backups" size="small" empty-text="还没有备份">
            <el-table-column label="卷" min-width="180">
              <template #default="{ row }">
                <strong class="mono small">{{ row.volume }}</strong>
                <div class="muted small">{{ row.appName ?? '未关联应用' }}</div>
              </template>
            </el-table-column>
            <el-table-column label="状态" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="row.status === 'success' ? 'success' : row.status === 'failed' ? 'danger' : 'warning'">{{ row.status }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="大小" width="100"><template #default="{ row }">{{ formatBytes(row.sizeBytes) }}</template></el-table-column>
            <el-table-column label="方式" width="140"><template #default="{ row }"><span class="muted small">{{ row.strategy === 'hardlink_incremental' ? '硬链接增量' : '全量' }}</span></template></el-table-column>
            <el-table-column label="时间" width="150"><template #default="{ row }"><span class="muted small">{{ formatTime(row.createdAt, true) }}</span></template></el-table-column>
            <el-table-column label="路径" min-width="200"><template #default="{ row }"><span class="mono small muted">{{ truncate(row.path, 48) }}</span></template></el-table-column>
            <el-table-column label="操作" width="170" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button v-if="row.status === 'success'" size="small" plain :disabled="!auth.canWrite" @click="openRestore(row)">恢复</el-button>
                  <el-popconfirm title="删除该备份？" @confirm="removeBackup(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.canWrite">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane label="备份策略" name="policies">
          <div class="toolbar" style="margin-bottom: 10px">
            <el-button v-if="auth.canWrite" type="primary" :icon="Plus" @click="openPolicy()">新建策略</el-button>
            <span class="muted small">cron 5 段表达式，例如 <code>0 2 * * *</code> 每天凌晨 2 点</span>
          </div>
          <el-table :data="policies" size="small" empty-text="还没有备份策略">
            <el-table-column prop="volume" label="卷" min-width="180" />
            <el-table-column prop="cron" label="cron" width="130" />
            <el-table-column label="保留" width="70"><template #default="{ row }">{{ row.keep }} 份</template></el-table-column>
            <el-table-column label="启用" width="80">
              <template #default="{ row }"><el-switch :model-value="row.enabled" :disabled="!auth.canWrite" @change="(value: boolean) => togglePolicy(row, value)" /></template>
            </el-table-column>
            <el-table-column label="上次执行" width="150"><template #default="{ row }"><span class="muted small">{{ relativeTime(row.lastRunAt) }}</span></template></el-table-column>
            <el-table-column label="下次执行" width="150"><template #default="{ row }"><span class="muted small">{{ formatTime(row.nextRunAt, true) }}</span></template></el-table-column>
            <el-table-column label="操作" width="150" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" plain :disabled="!auth.canWrite" @click="openPolicy(row)">编辑</el-button>
                  <el-popconfirm title="删除该策略？" @confirm="removePolicy(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.canWrite">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>

    <el-dialog v-model="restoreDialog" title="恢复备份" width="520px">
      <el-form label-width="100px" label-position="left">
        <el-form-item label="备份"><span class="mono small">{{ restoreTarget?.volume }} · {{ formatTime(restoreTarget?.createdAt, true) }}</span></el-form-item>
        <el-form-item label="恢复到">
          <el-input v-model="restoreVolume" placeholder="留空恢复到原卷；可填新的卷名或宿主机路径" />
        </el-form-item>
        <el-alert type="warning" :closable="false" show-icon title="恢复会覆盖目标目录中同名文件，请确认目标卷没有正在写入的关键数据。" />
      </el-form>
      <template #footer>
        <el-button @click="restoreDialog = false">取消</el-button>
        <el-button type="primary" :loading="restoring" @click="restore">确认恢复</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="policyDialog" :title="editingPolicyId ? '编辑备份策略' : '新建备份策略'" width="540px">
      <el-form label-width="90px" label-position="left">
        <el-form-item label="卷" required><el-input v-model="policyForm.volume" placeholder="app_data 或 /srv/app/data" /></el-form-item>
        <el-form-item label="关联应用">
          <el-select v-model="policyForm.appId" clearable placeholder="可选" style="width: 220px">
            <el-option v-for="app in apps" :key="app.id" :label="app.name" :value="app.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="cron" required><el-input v-model="policyForm.cron" placeholder="0 2 * * *" /></el-form-item>
        <el-form-item label="保留份数"><el-input-number v-model="policyForm.keep" :min="1" :max="30" /></el-form-item>
        <el-form-item label="启用"><el-switch v-model="policyForm.enabled" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="policyDialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="savePolicy">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Archive, Plus, RefreshCw } from 'lucide-vue-next';
import type { AppListItem, BackupPolicy, VolumeBackup } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { formatBytes, formatTime, relativeTime, truncate } from '@/utils/format';

const auth = useAuthStore();
const loading = ref(false);
const backingUp = ref(false);
const saving = ref(false);
const restoring = ref(false);
const tab = ref('backups');
const backups = ref<VolumeBackup[]>([]);
const policies = ref<BackupPolicy[]>([]);
const apps = ref<AppListItem[]>([]);
const backupForm = reactive({ volume: '', appId: '', keep: 3 });

const restoreDialog = ref(false);
const restoreTarget = ref<VolumeBackup>();
const restoreVolume = ref('');

const policyDialog = ref(false);
const editingPolicyId = ref<string>();
const policyForm = reactive<{ volume: string; appId: string; cron: string; keep: number; enabled: boolean }>({ volume: '', appId: '', cron: '0 2 * * *', keep: 3, enabled: true });

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [backupRes, policyRes, appRes] = await Promise.all([
      api.get<{ items: VolumeBackup[] }>('/backups'),
      api.get<{ items: BackupPolicy[] }>('/backup-policies'),
      api.get<{ items: AppListItem[] }>('/apps'),
    ]);
    backups.value = backupRes.items;
    policies.value = policyRes.items;
    apps.value = appRes.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

async function runBackup(): Promise<void> {
  if (!backupForm.volume.trim()) {
    ElMessage.warning('请输入卷名或路径');
    return;
  }
  backingUp.value = true;
  try {
    await api.post('/backups', { volume: backupForm.volume.trim(), ...(backupForm.appId ? { appId: backupForm.appId } : {}), keep: backupForm.keep });
    ElMessage.success('备份完成');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    backingUp.value = false;
  }
}

function openRestore(backup: VolumeBackup): void {
  restoreTarget.value = backup;
  restoreVolume.value = '';
  restoreDialog.value = true;
}

async function restore(): Promise<void> {
  if (!restoreTarget.value) return;
  restoring.value = true;
  try {
    const result = await api.post<{ restored: number; target: string }>('/backups/restore', {
      backupId: restoreTarget.value.id,
      ...(restoreVolume.value.trim() ? { targetVolume: restoreVolume.value.trim() } : {}),
    });
    ElMessage.success(`已恢复到 ${result.target}（${formatBytes(result.restored)}）`);
    restoreDialog.value = false;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    restoring.value = false;
  }
}

async function removeBackup(backup: VolumeBackup): Promise<void> {
  try {
    await api.delete(`/backups/${backup.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

function openPolicy(policy?: BackupPolicy): void {
  editingPolicyId.value = policy?.id;
  policyForm.volume = policy?.volume ?? '';
  policyForm.appId = policy?.appId ?? '';
  policyForm.cron = policy?.cron ?? '0 2 * * *';
  policyForm.keep = policy?.keep ?? 3;
  policyForm.enabled = policy?.enabled ?? true;
  policyDialog.value = true;
}

async function savePolicy(): Promise<void> {
  if (!policyForm.volume.trim()) {
    ElMessage.warning('请输入卷名');
    return;
  }
  saving.value = true;
  try {
    const payload = {
      volume: policyForm.volume.trim(),
      ...(policyForm.appId ? { appId: policyForm.appId } : {}),
      cron: policyForm.cron.trim(),
      keep: policyForm.keep,
      enabled: policyForm.enabled,
    };
    if (editingPolicyId.value) await api.put(`/backup-policies/${editingPolicyId.value}`, payload);
    else await api.post('/backup-policies', payload);
    ElMessage.success('已保存');
    policyDialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function togglePolicy(policy: BackupPolicy, enabled: boolean): Promise<void> {
  try {
    await api.put(`/backup-policies/${policy.id}`, { ...policy, enabled });
    policy.enabled = enabled;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function removePolicy(policy: BackupPolicy): Promise<void> {
  try {
    await api.delete(`/backup-policies/${policy.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

void load();
</script>
