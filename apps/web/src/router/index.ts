import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { getToken } from '@/api/client';

const routes: RouteRecordRaw[] = [
  {
    path: '/login',
    name: 'login',
    component: () => import('@/views/LoginView.vue'),
    meta: { public: true, title: '登录' },
  },
  {
    path: '/',
    component: () => import('@/layouts/MainLayout.vue'),
    children: [
      { path: '', redirect: { name: 'dashboard' } },
      { path: 'dashboard', name: 'dashboard', component: () => import('@/views/DashboardView.vue'), meta: { title: '概览', icon: 'LayoutDashboard' } },
      { path: 'containers', name: 'containers', component: () => import('@/views/ContainersView.vue'), meta: { title: '容器', icon: 'Boxes' } },
      { path: 'images', name: 'images', component: () => import('@/views/ImagesView.vue'), meta: { title: '镜像', icon: 'HardDrive' } },
      { path: 'apps', name: 'apps', component: () => import('@/views/AppsView.vue'), meta: { title: '应用', icon: 'Rocket' } },
      { path: 'apps/:id', name: 'app-detail', component: () => import('@/views/AppDetailView.vue'), meta: { title: '应用详情', hidden: true } },
      { path: 'deployments', name: 'deployments', component: () => import('@/views/DeploymentsView.vue'), meta: { title: '部署记录', icon: 'History' } },
      { path: 'monitoring', name: 'monitoring', component: () => import('@/views/MonitoringView.vue'), meta: { title: '监控', icon: 'Activity' } },
      { path: 'alerts', name: 'alerts', component: () => import('@/views/AlertsView.vue'), meta: { title: '告警', icon: 'BellRing' } },
      { path: 'logs', name: 'logs', component: () => import('@/views/LogsView.vue'), meta: { title: '日志搜索', icon: 'FileSearch' } },
      { path: 'routes', name: 'routes', component: () => import('@/views/RoutesView.vue'), meta: { title: '域名/路由', icon: 'Globe' } },
      { path: 'config', name: 'config', component: () => import('@/views/ConfigCenterView.vue'), meta: { title: '配置与密钥', icon: 'KeyRound' } },
      { path: 'backups', name: 'backups', component: () => import('@/views/BackupsView.vue'), meta: { title: '备份', icon: 'Archive' } },
      { path: 'jobs', name: 'jobs', component: () => import('@/views/JobsView.vue'), meta: { title: '定时任务', icon: 'Timer' } },
      { path: 'disk', name: 'disk', component: () => import('@/views/DiskView.vue'), meta: { title: '磁盘治理', icon: 'DatabaseBackup' } },
      { path: 'audit', name: 'audit', component: () => import('@/views/AuditView.vue'), meta: { title: '审计日志', icon: 'ScrollText' } },
      { path: 'machines', name: 'machines', component: () => import('@/views/MachinesView.vue'), meta: { title: '机器分组', icon: 'Server' } },
      { path: 'users', name: 'users', component: () => import('@/views/UsersView.vue'), meta: { title: '用户与权限', icon: 'Users' } },
      { path: 'settings', name: 'settings', component: () => import('@/views/SettingsView.vue'), meta: { title: '系统设置', icon: 'Settings' } },
    ],
  },
  { path: '/:pathMatch(.*)*', redirect: '/' },
];

export const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior: () => ({ top: 0 }),
});

router.beforeEach(async (to) => {
  const auth = useAuthStore();
  if (to.meta.public) {
    if (getToken() && !auth.user) await auth.refreshMe();
    if (to.name === 'login' && auth.isAuthenticated) return { name: 'dashboard' };
    return true;
  }
  if (!auth.ready) await auth.refreshMe();
  if (!auth.isAuthenticated) {
    return { name: 'login', query: to.fullPath !== '/' ? { redirect: to.fullPath } : {} };
  }
  return true;
});

router.afterEach((to) => {
  const title = to.meta.title as string | undefined;
  document.title = title ? `${title} · PullDeck` : 'PullDeck';
});
