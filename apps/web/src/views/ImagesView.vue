<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>镜像</h1>
        <p>镜像列表、拉取、删除与磁盘占用</p>
      </div>
      <div class="toolbar">
        <el-input v-model="pullRef" placeholder="ghcr.io/acme/api:1.2.3" style="width: 280px" clearable @keyup.enter="pull" />
        <el-button v-if="auth.canWrite" type="primary" :icon="Download" :loading="pulling" @click="pull">拉取镜像</el-button>
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
      </div>
    </div>

    <div class="grid grid-3">
      <div class="stat-card">
        <div class="label">镜像总数</div>
        <div class="value">{{ images.length }}</div>
        <div class="sub">悬空 {{ danglingCount }} 个</div>
      </div>
      <div class="stat-card">
        <div class="label">镜像总占用</div>
        <div class="value">{{ formatBytes(totalSize) }}</div>
        <div class="sub">去重前体积合计</div>
      </div>
      <div class="stat-card">
        <div class="label">磁盘预算</div>
        <div class="value" :class="{ danger: (budget?.percent ?? 0) >= 90 }">{{ formatPercent(budget?.percent) }}</div>
        <div class="sub">{{ budget ? diskLevelMeta(budget.level).label : '—' }}</div>
      </div>
    </div>

    <div class="panel">
      <el-table :data="images" size="small" v-loading="loading" empty-text="没有镜像">
        <el-table-column label="仓库 / Tag" min-width="260">
          <template #default="{ row }">
            <template v-if="row.repoTags.length > 0">
              <div v-for="tag in row.repoTags" :key="tag" class="mono small">{{ tag }}</div>
            </template>
            <el-tag v-else size="small" type="warning">悬空镜像</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="Digest" min-width="220">
          <template #default="{ row }">
            <span class="mono small muted">{{ row.repoDigests[0] ?? row.id }}</span>
          </template>
        </el-table-column>
        <el-table-column label="大小" width="100">
          <template #default="{ row }">{{ formatBytes(row.sizeBytes) }}</template>
        </el-table-column>
        <el-table-column label="创建时间" width="140">
          <template #default="{ row }"><span class="muted small">{{ formatTime(row.createdAt, true) }}</span></template>
        </el-table-column>
        <el-table-column label="操作" width="100" fixed="right">
          <template #default="{ row }">
            <el-popconfirm title="确认删除该镜像？" @confirm="remove(row)">
              <template #reference>
                <el-button size="small" type="danger" plain :disabled="!auth.canWrite" :icon="Trash2">删除</el-button>
              </template>
            </el-popconfirm>
          </template>
        </el-table-column>
      </el-table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Download, RefreshCw, Trash2 } from 'lucide-vue-next';
import type { DiskStatus, ImageSummary } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { formatBytes, formatPercent, formatTime } from '@/utils/format';
import { diskLevelMeta } from '@/utils/status';

const auth = useAuthStore();
const loading = ref(false);
const pulling = ref(false);
const images = ref<ImageSummary[]>([]);
const pullRef = ref('');
const budget = ref<DiskStatus['budget']>();

const totalSize = computed(() => images.value.reduce((sum, image) => sum + image.sizeBytes, 0));
const danglingCount = computed(() => images.value.filter((image) => image.dangling).length);

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [imageRes, diskRes] = await Promise.all([
      api.get<{ items: ImageSummary[] }>('/images'),
      api.get<DiskStatus>('/disk/status').catch(() => undefined),
    ]);
    images.value = imageRes.items;
    budget.value = diskRes?.budget;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

async function pull(): Promise<void> {
  const reference = pullRef.value.trim();
  if (!reference) {
    ElMessage.warning('请输入镜像地址');
    return;
  }
  pulling.value = true;
  try {
    await api.post('/images/pull', { reference });
    ElMessage.success('拉取完成');
    pullRef.value = '';
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    pulling.value = false;
  }
}

async function remove(image: ImageSummary): Promise<void> {
  try {
    await api.delete(`/images/${encodeURIComponent(image.id)}`);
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
