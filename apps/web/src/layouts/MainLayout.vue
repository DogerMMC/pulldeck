<template>
  <div class="shell">
    <aside class="sidebar" :class="{ collapsed }">
      <div class="brand">
        <div class="brand-mark">
          <svg viewBox="0 0 32 32" width="22" height="22" aria-hidden="true">
            <rect width="32" height="32" rx="7" fill="#1f6feb" />
            <path d="M16 6v14m0 0-5-5m5 5 5-5M8 25h16" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </div>
        <div v-if="!collapsed" class="brand-text">
          <strong>PullDeck</strong>
          <span>daemon console</span>
        </div>
      </div>

      <nav class="nav">
        <template v-for="group in navGroups" :key="group.title">
          <div v-if="!collapsed" class="nav-title">{{ group.title }}</div>
          <router-link
            v-for="item in group.items"
            :key="item.name"
            :to="{ name: item.name }"
            class="nav-item"
            :class="{ active: isActive(item.name) }"
            :title="item.title"
          >
            <el-icon :size="16"><component :is="iconOf(item.icon)" /></el-icon>
            <span v-if="!collapsed">{{ item.title }}</span>
            <el-badge v-if="item.name === 'alerts' && firingCount > 0 && !collapsed" :value="firingCount" type="danger" />
          </router-link>
        </template>
      </nav>

      <div class="sidebar-foot">
        <button class="collapse-btn" type="button" @click="collapsed = !collapsed">
          <el-icon :size="15"><component :is="collapsed ? Expand : PanelLeftClose" /></el-icon>
          <span v-if="!collapsed">收起</span>
        </button>
      </div>
    </aside>

    <div class="main">
      <header class="topbar">
        <div class="crumbs">
          <el-breadcrumb separator="/">
            <el-breadcrumb-item :to="{ name: 'dashboard' }">PullDeck</el-breadcrumb-item>
            <el-breadcrumb-item v-for="crumb in crumbs" :key="crumb">{{ crumb }}</el-breadcrumb-item>
          </el-breadcrumb>
        </div>
        <div class="topbar-right">
          <el-tooltip :content="wsLabel" placement="bottom">
            <span class="ws-pill" :class="wsStatus">
              <span class="dot" :class="wsStatus === 'open' ? 'ok' : wsStatus === 'connecting' ? 'warn pulse' : 'danger'" />
              {{ wsStatus === 'open' ? '实时连接' : wsStatus === 'connecting' ? '连接中' : '已断开' }}
            </span>
          </el-tooltip>
          <el-dropdown trigger="click" @command="onCommand">
            <span class="user-chip">
              <el-avatar :size="26" :style="{ background: '#1f6feb' }">{{ (auth.user?.username ?? '?').slice(0, 1).toUpperCase() }}</el-avatar>
              <span class="user-name">{{ auth.user?.username }}</span>
              <el-tag size="small" effect="plain">{{ roleLabel }}</el-tag>
            </span>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="profile" disabled>
                  <el-icon><User /></el-icon> {{ auth.user?.displayName ?? auth.user?.username }}
                </el-dropdown-item>
                <el-dropdown-item divided command="logout">
                  <el-icon><LogOut /></el-icon> 退出登录
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </header>

      <main class="content">
        <router-view v-slot="{ Component }">
          <transition name="fade" mode="out-in">
            <component :is="Component" />
          </transition>
        </router-view>
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Activity,
  Archive,
  BellRing,
  Boxes,
  DatabaseBackup,
  Expand,
  FileSearch,
  PanelLeftClose,
  Globe,
  HardDrive,
  History,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Rocket,
  ScrollText,
  Server,
  Settings,
  Timer,
  User,
  Users,
} from 'lucide-vue-next';
import type { AlertEvent } from '@pulldeck/shared';
import { api } from '@/api/client';
import { WsClient, type WsStatus } from '@/api/ws';
import { useAuthStore } from '@/stores/auth';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();

const collapsed = ref(false);
const wsStatus = ref<WsStatus>('connecting');
const firingCount = ref(0);
let eventsWs: WsClient | undefined;

const icons: Record<string, unknown> = {
  LayoutDashboard, Boxes, HardDrive, Rocket, History, Activity, BellRing, FileSearch,
  Globe, KeyRound, Archive, Timer, DatabaseBackup, ScrollText, Server, Users, Settings,
};
const iconOf = (name: string) => icons[name] ?? LayoutDashboard;

const navGroups = [
  {
    title: '总览',
    items: [
      { name: 'dashboard', title: '概览', icon: 'LayoutDashboard' },
      { name: 'deployments', title: '部署记录', icon: 'History' },
      { name: 'monitoring', title: '监控', icon: 'Activity' },
      { name: 'alerts', title: '告警', icon: 'BellRing' },
    ],
  },
  {
    title: '资源',
    items: [
      { name: 'containers', title: '容器', icon: 'Boxes' },
      { name: 'images', title: '镜像', icon: 'HardDrive' },
      { name: 'apps', title: '应用', icon: 'Rocket' },
      { name: 'routes', title: '域名/路由', icon: 'Globe' },
      { name: 'logs', title: '日志搜索', icon: 'FileSearch' },
    ],
  },
  {
    title: '配置与数据',
    items: [
      { name: 'config', title: '配置与密钥', icon: 'KeyRound' },
      { name: 'backups', title: '备份', icon: 'Archive' },
      { name: 'jobs', title: '定时任务', icon: 'Timer' },
      { name: 'disk', title: '磁盘治理', icon: 'DatabaseBackup' },
    ],
  },
  {
    title: '系统',
    items: [
      { name: 'machines', title: '机器分组', icon: 'Server' },
      { name: 'users', title: '用户与权限', icon: 'Users' },
      { name: 'audit', title: '审计日志', icon: 'ScrollText' },
      { name: 'settings', title: '系统设置', icon: 'Settings' },
    ],
  },
];

const roleLabel = computed(() => ({ admin: '管理员', operator: '操作员', viewer: '只读' })[auth.user?.role ?? 'viewer'] ?? '未知');
const wsLabel = computed(() => (wsStatus.value === 'open' ? '实时事件通道已连接' : wsStatus.value === 'connecting' ? '正在连接实时事件通道…' : '实时事件通道已断开，正在重连'));

const crumbs = computed(() => {
  const title = route.meta.title as string | undefined;
  return title ? [title] : [];
});

function isActive(name: string): boolean {
  if (route.name === name) return true;
  if (name === 'apps' && route.name === 'app-detail') return true;
  return false;
}

async function loadFiring(): Promise<void> {
  try {
    const response = await api.get<{ items: AlertEvent[] }>('/alerts/events', { status: 'firing', limit: 50 });
    firingCount.value = response.items.length;
  } catch {
    // non-critical badge
  }
}

function onCommand(command: string): void {
  if (command === 'logout') {
    void auth.logout().then(() => router.push({ name: 'login' }));
  }
}

onMounted(() => {
  void loadFiring();
  eventsWs = new WsClient('/ws/events');
  eventsWs.onStatus((status) => {
    wsStatus.value = status;
  });
  eventsWs.on('alert', () => void loadFiring());
  eventsWs.on('alert.resolved', () => void loadFiring());
  eventsWs.connect();
});

onBeforeUnmount(() => {
  eventsWs?.close();
});
</script>

<style scoped>
.shell {
  display: flex;
  height: 100%;
  min-height: 0;
}

.sidebar {
  width: var(--pd-sidebar-w);
  flex: none;
  display: flex;
  flex-direction: column;
  background: #0f172a;
  color: #cbd5e1;
  transition: width 0.18s ease;
  overflow: hidden;
}

.sidebar.collapsed {
  width: 60px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  height: var(--pd-header-h);
  padding: 0 14px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.14);
  flex: none;
}

.brand-mark {
  display: grid;
  place-items: center;
  flex: none;
}

.brand-text {
  display: flex;
  flex-direction: column;
  line-height: 1.15;
  white-space: nowrap;
}

.brand-text strong {
  color: #f8fafc;
  font-size: 15px;
  letter-spacing: 0.01em;
}

.brand-text span {
  color: #64748b;
  font-size: 11px;
}

.nav {
  flex: 1;
  overflow-y: auto;
  padding: 10px 8px 16px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.nav-title {
  padding: 12px 10px 4px;
  font-size: 11px;
  letter-spacing: 0.08em;
  color: #64748b;
  text-transform: uppercase;
}

.nav-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  color: #cbd5e1;
  font-size: 13.5px;
  transition: background 0.12s ease, color 0.12s ease;
  white-space: nowrap;
}

.nav-item:hover {
  background: rgba(148, 163, 184, 0.12);
  color: #f1f5f9;
}

.nav-item.active {
  background: rgba(31, 111, 235, 0.22);
  color: #ffffff;
  box-shadow: inset 2px 0 0 #3b82f6;
}

.nav-item .el-badge {
  margin-left: auto;
}

.sidebar-foot {
  flex: none;
  padding: 8px;
  border-top: 1px solid rgba(148, 163, 184, 0.14);
}

.collapse-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: #94a3b8;
  font-size: 12.5px;
  cursor: pointer;
}

.collapse-btn:hover {
  background: rgba(148, 163, 184, 0.12);
  color: #f1f5f9;
}

.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.topbar {
  height: var(--pd-header-h);
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 0 20px;
  background: rgba(255, 255, 255, 0.86);
  backdrop-filter: saturate(180%) blur(8px);
  border-bottom: 1px solid var(--pd-border);
  position: sticky;
  top: 0;
  z-index: 20;
}

.topbar-right {
  display: flex;
  align-items: center;
  gap: 14px;
}

.ws-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  background: #f1f5f9;
  color: #475569;
  white-space: nowrap;
}

.ws-pill.open {
  background: #ecfdf3;
  color: #15803d;
}

.ws-pill.closed {
  background: #fef2f2;
  color: #b91c1c;
}

.ws-pill .dot {
  margin-right: 0;
}

.user-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  padding: 4px 8px 4px 4px;
  border-radius: 999px;
  transition: background 0.12s ease;
}

.user-chip:hover {
  background: #f1f5f9;
}

.user-name {
  font-weight: 500;
  font-size: 13px;
}

.content {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 20px;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.12s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
