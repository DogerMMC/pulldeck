<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>日志搜索</h1>
        <p>按容器 / 时间 / 关键词查询历史日志（SQLite FTS5，保留 7 天）</p>
      </div>
    </div>

    <div class="panel">
      <div class="toolbar">
        <el-input v-model="q" placeholder="关键词（至少 3 个字符走 FTS，否则 LIKE）" style="width: 320px" clearable :prefix-icon="Search" @keyup.enter="search" />
        <el-select v-model="containerId" placeholder="全部容器" clearable filterable style="width: 220px">
          <el-option v-for="container in containers" :key="container.id" :label="container.name" :value="container.id" />
        </el-select>
        <el-date-picker v-model="range" type="datetimerange" range-separator="至" start-placeholder="开始" end-placeholder="结束" style="width: 340px" />
        <el-button type="primary" :icon="Search" :loading="loading" @click="search">搜索</el-button>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">
        结果 <span class="hint">{{ results.length }} 条</span>
      </div>
      <div v-if="results.length === 0 && searched" class="empty">没有匹配的日志</div>
      <div v-else class="terminal" style="min-height: 320px; max-height: 620px">
        <div v-for="entry in results" :key="entry.id" class="log-line" :class="entry.stream">
          <span class="ts">{{ formatTime(entry.ts, true) }}</span>
          <span class="muted small mono">{{ (entry.containerId ?? "—").slice(0, 10) }}</span>
          <span>{{ entry.message }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Search } from 'lucide-vue-next';
import type { ContainerSummary, LogEntry } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { formatTime } from '@/utils/format';

const q = ref('');
const containerId = ref('');
const range = ref<[Date, Date] | undefined>();
const loading = ref(false);
const searched = ref(false);
const results = ref<Array<LogEntry & { id: number }>>([]);
const containers = ref<ContainerSummary[]>([]);

function toIso(value: Date | string | undefined): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

async function search(): Promise<void> {
  if (!q.value.trim()) {
    ElMessage.warning('请输入关键词');
    return;
  }
  loading.value = true;
  try {
    const response = await api.get<{ items: Array<LogEntry & { id: number }> }>('/logs/search', {
      q: q.value.trim(),
      containerId: containerId.value || undefined,
      from: toIso(range.value?.[0]),
      to: toIso(range.value?.[1]),
      limit: 300,
    });
    results.value = response.items;
    searched.value = true;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

onMounted(async () => {
  try {
    const response = await api.get<{ items: ContainerSummary[] }>('/containers', { all: true });
    containers.value = response.items;
  } catch {
    // optional filter data
  }
});
</script>
