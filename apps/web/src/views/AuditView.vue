<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>审计日志</h1>
        <p>所有变更操作留痕：谁在什么时候改了什么</p>
      </div>
      <div class="toolbar">
        <el-input v-model="filter.actor" placeholder="操作者" clearable style="width: 150px" @change="load" />
        <el-input v-model="filter.action" placeholder="动作前缀（如 app. / config.secret）" clearable style="width: 230px" @change="load" />
        <el-date-picker v-model="range" type="datetimerange" range-separator="至" start-placeholder="开始" end-placeholder="结束" style="width: 330px" @change="load" />
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
      </div>
    </div>

    <div class="panel">
      <el-table :data="entries" size="small" v-loading="loading" empty-text="暂无审计记录">
        <el-table-column label="时间" width="150">
          <template #default="{ row }"><span class="muted small">{{ formatTime(row.ts, true) }}</span></template>
        </el-table-column>
        <el-table-column label="操作者" width="140">
          <template #default="{ row }">
            <span>{{ row.actor }}</span>
            <el-tag size="small" effect="plain" style="margin-left: 4px">{{ actorTypeLabel(row.actorType) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="action" label="动作" width="190">
          <template #default="{ row }"><span class="mono small">{{ row.action }}</span></template>
        </el-table-column>
        <el-table-column label="目标" min-width="150">
          <template #default="{ row }"><span class="mono small muted">{{ row.target ?? '—' }}</span></template>
        </el-table-column>
        <el-table-column label="请求" min-width="240">
          <template #default="{ row }">
            <span class="mono small">{{ row.method }} {{ row.path }}</span>
            <el-tag v-if="row.statusCode" size="small" :type="row.statusCode < 400 ? 'success' : 'danger'" effect="plain" style="margin-left: 4px">{{ row.statusCode }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="详情" min-width="200">
          <template #default="{ row }">
            <span class="muted small mono">{{ row.details ? truncate(JSON.stringify(row.details), 70) : '—' }}</span>
          </template>
        </el-table-column>
      </el-table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { RefreshCw } from 'lucide-vue-next';
import type { AuditEntry } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { formatTime, truncate } from '@/utils/format';

const loading = ref(false);
const entries = ref<AuditEntry[]>([]);
const filter = reactive({ actor: '', action: '' });
const range = ref<[Date, Date] | undefined>(undefined);

function actorTypeLabel(type: string): string {
  return ({ user: '用户', token: 'Token', system: '系统' } as Record<string, string>)[type] ?? type;
}

function toIso(value: Date | undefined): string | undefined {
  return value ? value.toISOString() : undefined;
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const response = await api.get<{ items: AuditEntry[] }>('/audit', {
      actor: filter.actor || undefined,
      action: filter.action || undefined,
      from: toIso(range.value?.[0]),
      to: toIso(range.value?.[1]),
      limit: 500,
    });
    entries.value = response.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

onMounted(() => void load());
</script>
