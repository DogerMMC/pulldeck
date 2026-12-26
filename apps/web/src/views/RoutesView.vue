<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>域名 / 路由</h1>
        <p>反代路由列表与证书状态（Caddy Admin API 原子切路由，零停机）</p>
      </div>
      <div class="toolbar">
        <el-tag v-if="caddy" :type="caddy.mode === 'managed' ? 'success' : 'info'" effect="plain">
          Caddy：{{ caddy.mode === 'managed' ? '托管中' : 'dry-run' }}
        </el-tag>
        <el-tag v-if="caddy?.lastSyncError" type="danger" effect="plain">同步错误：{{ truncate(caddy.lastSyncError, 40) }}</el-tag>
        <el-button v-if="auth.canWrite" :icon="RefreshCw" :loading="syncing" @click="sync">重新同步</el-button>
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
      </div>
    </div>

    <div class="panel" v-if="caddy">
      <div class="grid grid-4">
        <div class="stat-card" style="box-shadow: none">
          <div class="label">模式</div>
          <div class="value" style="font-size: 18px">{{ caddy.mode === 'managed' ? '托管' : 'dry-run' }}</div>
          <div class="sub">{{ caddy.adminUrl }}</div>
        </div>
        <div class="stat-card" style="box-shadow: none">
          <div class="label">路由数</div>
          <div class="value">{{ caddy.routeCount }}</div>
          <div class="sub">来自应用域名配置</div>
        </div>
        <div class="stat-card" style="box-shadow: none">
          <div class="label">最近同步</div>
          <div class="value" style="font-size: 18px">{{ relativeTime(caddy.lastSyncAt) }}</div>
          <div class="sub">{{ formatTime(caddy.lastSyncAt, true) }}</div>
        </div>
        <div class="stat-card" style="box-shadow: none">
          <div class="label">自动 HTTPS</div>
          <div class="value" style="font-size: 18px">Let's Encrypt</div>
          <div class="sub">Caddy 自动申请 / 续期</div>
        </div>
      </div>
      <el-alert v-if="caddy.mode !== 'managed'" type="info" :closable="false" show-icon style="margin-top: 12px"
        title="Caddy Admin API 不可达：路由仍会记录在数据库中，并在 dataDir/caddy/ 下生成 Caddyfile 与 caddy.json，供手动 apply。" />
    </div>

    <div class="panel">
      <el-table :data="routes" size="small" v-loading="loading" empty-text="还没有反代路由，请在应用里配置域名">
        <el-table-column label="域名" min-width="180">
          <template #default="{ row }">
            <strong>{{ row.host }}</strong>
            <div class="muted small">{{ row.path }}</div>
          </template>
        </el-table-column>
        <el-table-column label="上游" min-width="160">
          <template #default="{ row }"><span class="mono small">{{ row.upstream }}</span></template>
        </el-table-column>
        <el-table-column label="应用" min-width="130">
          <template #default="{ row }">
            <router-link v-if="row.appId" :to="{ name: 'app-detail', params: { id: row.appId } }">{{ appName(row.appId) }}</router-link>
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="100">
          <template #default="{ row }">
            <el-tag size="small" :type="row.status === 'active' ? 'success' : row.status === 'error' ? 'danger' : 'info'">{{ row.status }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="证书" min-width="220">
          <template #default="{ row }">
            <template v-if="row.certificate">
              <el-tag size="small" :type="row.certificate.status === 'valid' ? 'success' : row.certificate.status === 'expiring' ? 'warning' : row.certificate.status === 'invalid' ? 'danger' : 'info'">
                {{ ({ valid: '有效', expiring: '即将过期', invalid: '已过期', unknown: '未知' } as Record<string, string>)[row.certificate.status] ?? row.certificate.status }}
              </el-tag>
              <span class="muted small" style="margin-left: 6px">
                {{ row.certificate.issuer ?? '—' }} · 剩余 {{ row.certificate.daysRemaining ?? '—' }} 天
              </span>
            </template>
            <span v-else class="muted small">{{ row.tls ? '尚未探测' : '未启用 HTTPS' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="最近同步" width="130">
          <template #default="{ row }"><span class="muted small">{{ relativeTime(row.lastSyncedAt) }}</span></template>
        </el-table-column>
      </el-table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { ElMessage } from 'element-plus';
import { RefreshCw } from 'lucide-vue-next';
import type { AppListItem, CaddyStatus, ProxyRoute } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { formatTime, relativeTime, truncate } from '@/utils/format';

const auth = useAuthStore();
const loading = ref(false);
const syncing = ref(false);
const routes = ref<ProxyRoute[]>([]);
const caddy = ref<CaddyStatus>();
const apps = ref<AppListItem[]>([]);

function appName(id: string): string {
  return apps.value.find((app) => app.id === id)?.name ?? id;
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [routeRes, caddyRes, appRes] = await Promise.all([
      api.get<{ items: ProxyRoute[] }>('/routes'),
      api.get<CaddyStatus>('/caddy/status').catch(() => undefined),
      api.get<{ items: AppListItem[] }>('/apps'),
    ]);
    routes.value = routeRes.items;
    caddy.value = caddyRes;
    apps.value = appRes.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

async function sync(): Promise<void> {
  syncing.value = true;
  try {
    await api.post('/caddy/sync');
    ElMessage.success('已同步 Caddy 配置');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    syncing.value = false;
  }
}

void load();
</script>
