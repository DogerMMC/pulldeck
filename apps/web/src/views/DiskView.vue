<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>磁盘治理</h1>
        <p>镜像按版本保留、悬空镜像清理、构建缓存上限、四档调度器与磁盘预算（80% 警告 / 90% 紧急降级链）</p>
      </div>
      <div class="toolbar">
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
      </div>
    </div>

    <div class="grid grid-4" v-if="status">
      <div class="stat-card">
        <div class="label">磁盘使用率</div>
        <div class="value" :class="{ danger: status.budget.percent >= 90 }">{{ formatPercent(status.budget.percent) }}</div>
        <div class="sub">{{ formatBytes(status.budget.usedBytes) }} / {{ formatBytes(status.budget.totalBytes) }}</div>
      </div>
      <div class="stat-card">
        <div class="label">预算级别</div>
        <div class="value" style="font-size: 18px">{{ diskLevelMeta(status.budget.level).label }}</div>
        <div class="sub">警告 {{ status.budget.warnPercent }}% · 严重 {{ status.budget.criticalPercent }}%</div>
      </div>
      <div class="stat-card">
        <div class="label">最近清理回收</div>
        <div class="value" style="font-size: 20px">{{ formatBytes(status.lastCleanupReclaimedBytes) }}</div>
        <div class="sub">{{ relativeTime(status.lastCleanupAt) }}</div>
      </div>
      <div class="stat-card">
        <div class="label">调度任务</div>
        <div class="value">{{ tasks.length }}</div>
        <div class="sub">5min / 1h / 每天 / 部署后</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">
        手动清理
        <span class="hint">按需执行一次清理（记录到运行历史）</span>
      </div>
      <div class="toolbar">
        <el-checkbox-group v-model="manualKinds">
          <el-checkbox v-for="(label, value) in CLEANUP_KIND_LABELS" :key="value" :value="value">{{ label }}</el-checkbox>
        </el-checkbox-group>
        <el-button v-if="auth.canWrite" type="primary" :icon="BrushCleaning" :loading="cleaning" @click="runCleanup">立即清理</el-button>
      </div>
    </div>

    <div class="panel">
      <el-tabs v-model="tab">
        <el-tab-pane label="清理任务" name="tasks">
          <div class="toolbar" style="margin-bottom: 10px">
            <el-button v-if="auth.canWrite" type="primary" :icon="Plus" @click="openTask()">新建任务</el-button>
            <span class="muted small">cron 5 段表达式；任务到点自动执行并更新下次执行时间</span>
          </div>
          <el-table :data="tasks" size="small" empty-text="还没有清理任务">
            <el-table-column prop="name" label="名称" min-width="200" />
            <el-table-column prop="cron" label="cron" width="130" />
            <el-table-column label="清理项" min-width="220">
              <template #default="{ row }">
                <el-tag v-for="kind in row.kinds" :key="kind" size="small" effect="plain" style="margin-right: 4px">{{ CLEANUP_KIND_LABELS[kind] ?? kind }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="启用" width="80">
              <template #default="{ row }">
                <el-switch :model-value="row.enabled" :disabled="!auth.canWrite" @change="(value: boolean) => toggleTask(row, value)" />
              </template>
            </el-table-column>
            <el-table-column label="上次执行" width="150">
              <template #default="{ row }">
                <span class="muted small">{{ relativeTime(row.lastRunAt) }}</span>
                <el-tag v-if="row.lastStatus" size="small" :type="row.lastStatus === 'success' ? 'success' : row.lastStatus === 'failed' ? 'danger' : 'warning'" effect="plain" style="margin-left: 4px">{{ row.lastStatus }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="下次执行" width="140">
              <template #default="{ row }"><span class="muted small">{{ formatTime(row.nextRunAt, true) }}</span></template>
            </el-table-column>
            <el-table-column label="操作" width="150" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" plain :disabled="!auth.canWrite" @click="openTask(row)">编辑</el-button>
                  <el-popconfirm title="删除该任务？" @confirm="removeTask(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.canWrite">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane label="运行历史" name="runs">
          <el-table :data="runs" size="small" empty-text="暂无清理记录">
            <el-table-column label="时间" width="150"><template #default="{ row }"><span class="muted small">{{ formatTime(row.startedAt, true) }}</span></template></el-table-column>
            <el-table-column label="触发" width="100"><template #default="{ row }">{{ ({ schedule: '定时', manual: '手动', post_deploy: '部署后', emergency: '紧急' } as Record<string, string>)[row.trigger] ?? row.trigger }}</template></el-table-column>
            <el-table-column label="状态" width="90">
              <template #default="{ row }"><el-tag size="small" :type="row.status === 'success' ? 'success' : row.status === 'failed' ? 'danger' : 'warning'">{{ row.status }}</el-tag></template>
            </el-table-column>
            <el-table-column label="回收" width="100"><template #default="{ row }">{{ formatBytes(row.reclaimedBytes) }}</template></el-table-column>
            <el-table-column label="详情" min-width="280">
              <template #default="{ row }">
                <span class="muted small">{{ truncate(row.actions.map((action: { detail: string }) => action.detail).join('；'), 90) || row.error || '—' }}</span>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>

    <el-dialog v-model="dialog" :title="editingId ? '编辑清理任务' : '新建清理任务'" width="560px">
      <el-form label-width="90px" label-position="left">
        <el-form-item label="名称" required><el-input v-model="form.name" /></el-form-item>
        <el-form-item label="cron" required>
          <el-input v-model="form.cron" placeholder="*/5 * * * *" />
        </el-form-item>
        <el-form-item label="清理项" required>
          <el-select v-model="form.kinds" multiple style="width: 100%">
            <el-option v-for="(label, value) in CLEANUP_KIND_LABELS" :key="value" :label="label" :value="value" />
          </el-select>
        </el-form-item>
        <el-form-item label="保留版本">
          <el-input-number v-model="form.keepVersions" :min="1" :max="50" />
          <span class="muted small" style="margin-left: 8px">留空使用系统设置</span>
        </el-form-item>
        <el-form-item label="启用"><el-switch v-model="form.enabled" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { BrushCleaning, Plus, RefreshCw } from 'lucide-vue-next';
import type { DiskCleanupRun, DiskCleanupTask, DiskStatus } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { formatBytes, formatPercent, formatTime, relativeTime, truncate } from '@/utils/format';
import { CLEANUP_KIND_LABELS, diskLevelMeta } from '@/utils/status';

const auth = useAuthStore();
const loading = ref(false);
const cleaning = ref(false);
const saving = ref(false);
const tab = ref('tasks');
const status = ref<DiskStatus>();
const tasks = ref<DiskCleanupTask[]>([]);
const runs = ref<DiskCleanupRun[]>([]);
const manualKinds = ref<string[]>(['dangling_images', 'build_cache']);

const dialog = ref(false);
const editingId = ref<string>();
const form = reactive<{ name: string; cron: string; kinds: string[]; keepVersions?: number; enabled: boolean }>({
  name: '',
  cron: '*/5 * * * *',
  kinds: ['dangling_images'],
  enabled: true,
});

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [statusRes, taskRes, runRes] = await Promise.all([
      api.get<DiskStatus>('/disk/status'),
      api.get<{ items: DiskCleanupTask[] }>('/disk/tasks'),
      api.get<{ items: DiskCleanupRun[] }>('/disk/runs', { limit: 50 }),
    ]);
    status.value = statusRes;
    tasks.value = taskRes.items;
    runs.value = runRes.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

async function runCleanup(): Promise<void> {
  if (manualKinds.value.length === 0) {
    ElMessage.warning('请选择至少一个清理项');
    return;
  }
  cleaning.value = true;
  try {
    const run = await api.post<DiskCleanupRun>('/disk/run', { kinds: manualKinds.value });
    ElMessage.success(`清理完成，回收 ${formatBytes(run.reclaimedBytes)}`);
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    cleaning.value = false;
  }
}

function openTask(task?: DiskCleanupTask): void {
  editingId.value = task?.id;
  form.name = task?.name ?? '';
  form.cron = task?.cron ?? '*/5 * * * *';
  form.kinds = task?.kinds ? [...task.kinds] : ['dangling_images'];
  form.keepVersions = task?.keepVersions;
  form.enabled = task?.enabled ?? true;
  dialog.value = true;
}

async function save(): Promise<void> {
  if (!form.name.trim()) {
    ElMessage.warning('请输入任务名称');
    return;
  }
  saving.value = true;
  try {
    const body = {
      name: form.name.trim(),
      cron: form.cron.trim(),
      kinds: form.kinds,
      ...(form.keepVersions ? { keepVersions: form.keepVersions } : {}),
      enabled: form.enabled,
    };
    if (editingId.value) await api.put(`/disk/tasks/${editingId.value}`, body);
    else await api.post('/disk/tasks', body);
    ElMessage.success('已保存');
    dialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function toggleTask(task: DiskCleanupTask, enabled: boolean): Promise<void> {
  try {
    await api.put(`/disk/tasks/${task.id}`, { ...task, enabled });
    task.enabled = enabled;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function removeTask(task: DiskCleanupTask): Promise<void> {
  try {
    await api.delete(`/disk/tasks/${task.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

void load();
</script>

<style scoped>
.stat-card .value.danger {
  color: var(--pd-danger);
}
</style>
