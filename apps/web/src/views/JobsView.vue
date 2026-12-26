<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>定时任务</h1>
        <p>cron 任务：定时部署 / 备份 / 清理，执行记录可查</p>
      </div>
      <div class="toolbar">
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
        <el-button v-if="auth.canWrite" type="primary" :icon="Plus" @click="openJob()">新建任务</el-button>
      </div>
    </div>

    <div class="panel">
      <el-tabs v-model="tab">
        <el-tab-pane label="任务列表" name="jobs">
          <el-table :data="jobs" size="small" empty-text="还没有定时任务">
            <el-table-column prop="name" label="名称" min-width="150" />
            <el-table-column label="类型" width="90">
              <template #default="{ row }">{{ ({ deploy: '部署', backup: '备份', cleanup: '清理', custom: '自定义' } as Record<string, string>)[row.kind] ?? row.kind }}</template>
            </el-table-column>
            <el-table-column prop="cron" label="cron" width="130" />
            <el-table-column label="参数" min-width="200">
              <template #default="{ row }"><span class="mono small muted">{{ truncate(JSON.stringify(row.payload), 60) }}</span></template>
            </el-table-column>
            <el-table-column label="启用" width="80">
              <template #default="{ row }">
                <el-switch :model-value="row.enabled" :disabled="!auth.canWrite" @change="(value: boolean) => toggleJob(row, value)" />
              </template>
            </el-table-column>
            <el-table-column label="上次执行" width="150">
              <template #default="{ row }">
                <span class="muted small">{{ relativeTime(row.lastRunAt) }}</span>
                <el-tag v-if="row.lastStatus" size="small" :type="row.lastStatus === 'success' ? 'success' : 'danger'" effect="plain" style="margin-left: 4px">{{ row.lastStatus }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="下次执行" width="140">
              <template #default="{ row }"><span class="muted small">{{ formatTime(row.nextRunAt, true) }}</span></template>
            </el-table-column>
            <el-table-column label="操作" width="220" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" type="primary" plain :disabled="!auth.canWrite" :loading="runningId === row.id" @click="runJob(row)">立即执行</el-button>
                  <el-button size="small" plain :disabled="!auth.canWrite" @click="openJob(row)">编辑</el-button>
                  <el-popconfirm title="删除该任务？" @confirm="removeJob(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.canWrite">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane label="执行记录" name="runs">
          <el-table :data="runs" size="small" empty-text="暂无执行记录">
            <el-table-column label="任务" width="180">
              <template #default="{ row }">{{ jobName(row.jobId) }}</template>
            </el-table-column>
            <el-table-column label="状态" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="row.status === 'success' ? 'success' : row.status === 'failed' ? 'danger' : 'warning'">{{ row.status }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="开始" width="150"><template #default="{ row }"><span class="muted small">{{ formatTime(row.startedAt, true) }}</span></template></el-table-column>
            <el-table-column label="结束" width="150"><template #default="{ row }"><span class="muted small">{{ formatTime(row.finishedAt, true) }}</span></template></el-table-column>
            <el-table-column label="输出" min-width="260"><template #default="{ row }"><span class="mono small muted">{{ truncate(row.output, 80) }}</span></template></el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>

    <el-dialog v-model="dialog" :title="editingId ? '编辑任务' : '新建任务'" width="600px">
      <el-form label-width="90px" label-position="left">
        <el-form-item label="名称" required><el-input v-model="form.name" /></el-form-item>
        <el-form-item label="类型" required>
          <el-select v-model="form.kind" style="width: 160px">
            <el-option label="部署" value="deploy" />
            <el-option label="备份" value="backup" />
            <el-option label="清理" value="cleanup" />
            <el-option label="自定义" value="custom" />
          </el-select>
        </el-form-item>
        <el-form-item label="cron" required>
          <el-input v-model="form.cron" placeholder="0 3 * * *" />
          <div class="muted small">分 时 日 月 周，例如 <code>*/30 * * * *</code>、<code>0 2 * * *</code></div>
        </el-form-item>
        <template v-if="form.kind === 'deploy'">
          <el-form-item label="应用" required>
            <el-select v-model="form.appId" placeholder="选择要部署的应用" style="width: 240px">
              <el-option v-for="app in apps" :key="app.id" :label="app.name" :value="app.id" />
            </el-select>
          </el-form-item>
        </template>
        <template v-else-if="form.kind === 'backup'">
          <el-form-item label="卷" required><el-input v-model="form.volume" placeholder="app_data 或 /srv/app/data" /></el-form-item>
          <el-form-item label="保留份数"><el-input-number v-model="form.keep" :min="1" :max="30" /></el-form-item>
        </template>
        <template v-else-if="form.kind === 'cleanup'">
          <el-form-item label="清理项">
            <el-select v-model="form.kinds" multiple style="width: 100%">
              <el-option v-for="(label, value) in CLEANUP_KIND_LABELS" :key="value" :label="label" :value="value" />
            </el-select>
          </el-form-item>
        </template>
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
import { Plus, RefreshCw } from 'lucide-vue-next';
import type { AppListItem, JobRun, ScheduledJob } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { formatTime, relativeTime, truncate } from '@/utils/format';
import { CLEANUP_KIND_LABELS } from '@/utils/status';

const auth = useAuthStore();
const loading = ref(false);
const saving = ref(false);
const runningId = ref<string>();
const tab = ref('jobs');
const jobs = ref<ScheduledJob[]>([]);
const runs = ref<JobRun[]>([]);
const apps = ref<AppListItem[]>([]);

const dialog = ref(false);
const editingId = ref<string>();
const form = reactive<{ name: string; kind: ScheduledJob['kind']; cron: string; enabled: boolean; appId: string; volume: string; keep: number; kinds: string[] }>({
  name: '',
  kind: 'deploy',
  cron: '0 3 * * *',
  enabled: true,
  appId: '',
  volume: '',
  keep: 3,
  kinds: ['dangling_images'],
});

function jobName(id: string): string {
  return jobs.value.find((job) => job.id === id)?.name ?? id;
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [jobRes, runRes, appRes] = await Promise.all([
      api.get<{ items: ScheduledJob[] }>('/jobs'),
      api.get<{ items: JobRun[] }>('/jobs/runs'),
      api.get<{ items: AppListItem[] }>('/apps'),
    ]);
    jobs.value = jobRes.items;
    runs.value = runRes.items;
    apps.value = appRes.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

function openJob(job?: ScheduledJob): void {
  editingId.value = job?.id;
  form.name = job?.name ?? '';
  form.kind = job?.kind ?? 'deploy';
  form.cron = job?.cron ?? '0 3 * * *';
  form.enabled = job?.enabled ?? true;
  form.appId = typeof job?.payload.appId === 'string' ? job.payload.appId : '';
  form.volume = typeof job?.payload.volume === 'string' ? job.payload.volume : '';
  form.keep = typeof job?.payload.keep === 'number' ? job.payload.keep : 3;
  form.kinds = Array.isArray(job?.payload.kinds) ? (job.payload.kinds as string[]) : ['dangling_images'];
  dialog.value = true;
}

function payload(): Record<string, unknown> {
  if (form.kind === 'deploy') return { appId: form.appId };
  if (form.kind === 'backup') return { volume: form.volume, keep: form.keep };
  if (form.kind === 'cleanup') return { kinds: form.kinds };
  return {};
}

async function save(): Promise<void> {
  if (!form.name.trim()) {
    ElMessage.warning('请输入任务名称');
    return;
  }
  saving.value = true;
  try {
    const body = { name: form.name.trim(), kind: form.kind, cron: form.cron.trim(), enabled: form.enabled, payload: payload() };
    if (editingId.value) await api.put(`/jobs/${editingId.value}`, body);
    else await api.post('/jobs', body);
    ElMessage.success('已保存');
    dialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function toggleJob(job: ScheduledJob, enabled: boolean): Promise<void> {
  try {
    await api.put(`/jobs/${job.id}`, { ...job, enabled });
    job.enabled = enabled;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function runJob(job: ScheduledJob): Promise<void> {
  runningId.value = job.id;
  try {
    const run = await api.post<JobRun>(`/jobs/${job.id}/run`);
    if (run.status === 'success') ElMessage.success('执行成功');
    else ElMessage.error(run.output ?? '执行失败');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    runningId.value = undefined;
  }
}

async function removeJob(job: ScheduledJob): Promise<void> {
  try {
    await api.delete(`/jobs/${job.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

void load();
</script>
