/** Shared status → Element Plus tag type / Chinese label mappings. */

export function deployStateMeta(state: string | undefined): { label: string; type: 'success' | 'info' | 'warning' | 'danger' | 'primary' } {
  switch (state) {
    case 'success':
      return { label: '成功', type: 'success' };
    case 'failed':
      return { label: '失败', type: 'danger' };
    case 'pending':
      return { label: '排队中', type: 'info' };
    case 'pulling':
      return { label: '拉取镜像', type: 'primary' };
    case 'building':
      return { label: '构建中', type: 'primary' };
    case 'starting':
      return { label: '启动中', type: 'warning' };
    case 'healthchecking':
      return { label: '健康检查', type: 'warning' };
    case 'rolling_back':
      return { label: '回滚中', type: 'warning' };
    case 'rolled_back':
      return { label: '已回滚', type: 'info' };
    case 'interrupted':
      return { label: '已中断', type: 'warning' };
    case 'cancelled':
      return { label: '已取消', type: 'info' };
    default:
      return { label: state ?? '未知', type: 'info' };
  }
}

export function containerStateMeta(state: string | undefined): { label: string; type: 'success' | 'info' | 'warning' | 'danger' } {
  switch (state) {
    case 'running':
      return { label: '运行中', type: 'success' };
    case 'exited':
      return { label: '已停止', type: 'info' };
    case 'paused':
      return { label: '已暂停', type: 'warning' };
    case 'restarting':
      return { label: '重启中', type: 'warning' };
    case 'dead':
      return { label: '异常', type: 'danger' };
    case 'created':
      return { label: '已创建', type: 'info' };
    default:
      return { label: state ?? '未知', type: 'info' };
  }
}

export function severityMeta(severity: string | undefined): { label: string; type: 'success' | 'info' | 'warning' | 'danger' } {
  switch (severity) {
    case 'critical':
      return { label: '严重', type: 'danger' };
    case 'warning':
      return { label: '警告', type: 'warning' };
    case 'info':
      return { label: '提示', type: 'info' };
    default:
      return { label: severity ?? '—', type: 'info' };
  }
}

export function alertStatusMeta(status: string | undefined): { label: string; type: 'success' | 'info' | 'warning' | 'danger' } {
  switch (status) {
    case 'firing':
      return { label: '告警中', type: 'danger' };
    case 'resolved':
      return { label: '已恢复', type: 'success' };
    case 'silenced':
      return { label: '已静默', type: 'info' };
    default:
      return { label: status ?? '—', type: 'info' };
  }
}

export function diskLevelMeta(level: string | undefined): { label: string; type: 'success' | 'warning' | 'danger' } {
  switch (level) {
    case 'critical':
      return { label: '严重（≥90%）', type: 'danger' };
    case 'warning':
      return { label: '警告（≥80%）', type: 'warning' };
    default:
      return { label: '正常', type: 'success' };
  }
}

export const METRIC_LABELS: Record<string, string> = {
  cpu: '主机 CPU',
  memory: '主机内存',
  disk: '磁盘',
  swap: 'Swap',
  container_cpu: '容器 CPU',
  container_memory: '容器内存',
  container_down: '容器宕机',
  healthcheck_failed: '健康检查失败',
  deploy_failed: '部署失败',
};

export const METRIC_UNITS: Record<string, string> = {
  cpu: '%',
  memory: '%',
  disk: '%',
  swap: '%',
  container_cpu: '%',
  container_memory: '%',
  container_down: '个',
  healthcheck_failed: '次',
  deploy_failed: '次',
};

export const COMPARATOR_LABELS: Record<string, string> = {
  gt: '大于',
  gte: '大于等于',
  lt: '小于',
  lte: '小于等于',
  eq: '等于',
};

export const CHANNEL_TYPE_LABELS: Record<string, string> = {
  webhook: 'Webhook',
  feishu: '飞书',
  dingtalk: '钉钉',
  wecom: '企业微信',
  email: '邮件',
};

export const CLEANUP_KIND_LABELS: Record<string, string> = {
  app_images: '应用镜像（保留 N 版）',
  dangling_images: '悬空镜像',
  build_cache: '构建缓存',
  container_logs: '容器日志历史',
  backups: '过期备份',
  vacuum: 'SQLite 维护',
  all: '全部',
};
