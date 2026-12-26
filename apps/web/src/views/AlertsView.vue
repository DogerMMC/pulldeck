<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>告警</h1>
        <p>规则引擎、通知渠道与告警历史（Webhook / 飞书 / 钉钉 / 企业微信 / 邮件）</p>
      </div>
      <div class="toolbar">
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
        <el-button v-if="auth.canWrite" :icon="Play" :loading="evaluating" @click="evaluate">立即评估</el-button>
      </div>
    </div>

    <div class="panel">
      <el-tabs v-model="tab">
        <el-tab-pane label="规则" name="rules">
          <div class="toolbar" style="margin-bottom: 10px">
            <el-button v-if="auth.canWrite" type="primary" :icon="Plus" @click="openRule()">新建规则</el-button>
            <span class="muted small">告警去重：同一规则同一目标在静默窗口内只通知一次，恢复后自动标记已解决。</span>
          </div>
          <el-table :data="rules" size="small" empty-text="还没有告警规则">
            <el-table-column prop="name" label="名称" min-width="150" />
            <el-table-column label="指标" width="130">
              <template #default="{ row }">{{ METRIC_LABELS[row.metric] ?? row.metric }}</template>
            </el-table-column>
            <el-table-column label="条件" width="150">
              <template #default="{ row }">
                <span class="mono small">{{ COMPARATOR_LABELS[row.comparator] }} {{ row.threshold }}{{ METRIC_UNITS[row.metric] ?? '' }}</span>
              </template>
            </el-table-column>
            <el-table-column label="级别" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="severityMeta(row.severity).type">{{ severityMeta(row.severity).label }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="持续" width="80">
              <template #default="{ row }"><span class="muted small">{{ row.durationSeconds }}s</span></template>
            </el-table-column>
            <el-table-column label="通知渠道" min-width="140">
              <template #default="{ row }">
                <span v-if="row.channels.length === 0" class="muted small">未配置</span>
                <el-tag v-for="id in row.channels" :key="id" size="small" effect="plain" style="margin-right: 4px">{{ channelName(id) }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="启用" width="80">
              <template #default="{ row }">
                <el-switch :model-value="row.enabled" :disabled="!auth.canWrite" @change="(value: boolean) => toggleRule(row, value)" />
              </template>
            </el-table-column>
            <el-table-column label="操作" width="150" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" plain @click="openRule(row)">编辑</el-button>
                  <el-popconfirm title="删除该规则？" @confirm="removeRule(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.canWrite">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane label="通知渠道" name="channels">
          <div class="toolbar" style="margin-bottom: 10px">
            <el-button v-if="auth.canWrite" type="primary" :icon="Plus" @click="openChannel()">新建渠道</el-button>
          </div>
          <el-table :data="channels" size="small" empty-text="还没有通知渠道">
            <el-table-column prop="name" label="名称" min-width="150" />
            <el-table-column label="类型" width="120">
              <template #default="{ row }">{{ CHANNEL_TYPE_LABELS[row.type] ?? row.type }}</template>
            </el-table-column>
            <el-table-column label="配置" min-width="240">
              <template #default="{ row }">
                <span class="mono small muted">{{ truncate(JSON.stringify(row.config), 70) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="启用" width="80">
              <template #default="{ row }">
                <el-switch :model-value="row.enabled" :disabled="!auth.canWrite" @change="(value: boolean) => toggleChannel(row, value)" />
              </template>
            </el-table-column>
            <el-table-column label="最近测试" width="130">
              <template #default="{ row }">
                <span v-if="row.lastTestStatus" class="muted small">{{ relativeTime(row.lastTestAt) }} · {{ row.lastTestStatus === 'sent' ? '成功' : '失败' }}</span>
                <span v-else class="muted small">未测试</span>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="200" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" plain :loading="testingId === row.id" @click="testChannel(row)">测试</el-button>
                  <el-button size="small" plain :disabled="!auth.canWrite" @click="openChannel(row)">编辑</el-button>
                  <el-popconfirm title="删除该渠道？" @confirm="removeChannel(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.canWrite">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane label="告警历史" name="events">
          <div class="toolbar" style="margin-bottom: 10px">
            <el-radio-group v-model="eventStatus" size="small" @change="loadEvents">
              <el-radio-button value="">全部</el-radio-button>
              <el-radio-button value="firing">告警中</el-radio-button>
              <el-radio-button value="resolved">已恢复</el-radio-button>
            </el-radio-group>
          </div>
          <el-table :data="events" size="small" empty-text="暂无告警事件">
            <el-table-column label="时间" width="140">
              <template #default="{ row }"><span class="muted small">{{ formatTime(row.firedAt, true) }}</span></template>
            </el-table-column>
            <el-table-column prop="ruleName" label="规则" width="160" />
            <el-table-column label="级别" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="severityMeta(row.severity).type">{{ severityMeta(row.severity).label }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="状态" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="alertStatusMeta(row.status).type" effect="plain">{{ alertStatusMeta(row.status).label }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="message" label="消息" min-width="260" show-overflow-tooltip />
            <el-table-column label="通知" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="row.notificationStatus === 'sent' ? 'success' : row.notificationStatus === 'failed' ? 'danger' : 'info'" effect="plain">
                  {{ ({ sent: '已发送', failed: '失败', skipped: '跳过', pending: '待发送' } as Record<string, string>)[row.notificationStatus] ?? row.notificationStatus }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="恢复时间" width="140">
              <template #default="{ row }"><span class="muted small">{{ formatTime(row.resolvedAt, true) }}</span></template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>

    <!-- rule dialog -->
    <el-dialog v-model="ruleDialog" :title="editingRuleId ? '编辑规则' : '新建告警规则'" width="620px" destroy-on-close>
      <el-form label-width="110px" label-position="left">
        <el-form-item label="名称" required><el-input v-model="ruleForm.name" /></el-form-item>
        <el-form-item label="指标" required>
          <el-select v-model="ruleForm.metric" style="width: 220px">
            <el-option v-for="(label, value) in METRIC_LABELS" :key="value" :label="label" :value="value" />
          </el-select>
        </el-form-item>
        <el-form-item label="条件" required>
          <el-select v-model="ruleForm.comparator" style="width: 130px">
            <el-option v-for="(label, value) in COMPARATOR_LABELS" :key="value" :label="label" :value="value" />
          </el-select>
          <el-input-number v-model="ruleForm.threshold" :step="1" style="margin-left: 10px" />
          <span class="muted" style="margin-left: 8px">{{ METRIC_UNITS[ruleForm.metric] ?? '' }}</span>
        </el-form-item>
        <el-form-item label="持续时间">
          <el-input-number v-model="ruleForm.durationSeconds" :min="0" :max="86400" />
          <span class="muted small" style="margin-left: 8px">秒（0 表示立即触发）</span>
        </el-form-item>
        <el-form-item label="级别">
          <el-radio-group v-model="ruleForm.severity">
            <el-radio-button value="info">提示</el-radio-button>
            <el-radio-button value="warning">警告</el-radio-button>
            <el-radio-button value="critical">严重</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="静默窗口">
          <el-input-number v-model="ruleForm.silenceSeconds" :min="0" :max="86400" />
          <span class="muted small" style="margin-left: 8px">秒</span>
        </el-form-item>
        <el-form-item v-if="ruleForm.metric === 'disk'" label="挂载点">
          <el-input v-model="ruleForm.target.mount" placeholder="留空表示任意挂载点取最高使用率" />
        </el-form-item>
        <el-form-item v-if="ruleForm.metric === 'container_cpu' || ruleForm.metric === 'container_memory'" label="目标应用">
          <el-select v-model="ruleForm.target.appId" clearable placeholder="全部应用" style="width: 220px">
            <el-option v-for="app in apps" :key="app.id" :label="app.name" :value="app.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="通知渠道">
          <el-select v-model="ruleForm.channels" multiple placeholder="选择渠道" style="width: 100%">
            <el-option v-for="channel in channels" :key="channel.id" :label="`${channel.name}（${CHANNEL_TYPE_LABELS[channel.type]}）`" :value="channel.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="启用"><el-switch v-model="ruleForm.enabled" /></el-form-item>
        <el-form-item label="备注"><el-input v-model="ruleForm.notes" type="textarea" :rows="2" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="ruleDialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="saveRule">保存</el-button>
      </template>
    </el-dialog>

    <!-- channel dialog -->
    <el-dialog v-model="channelDialog" :title="editingChannelId ? '编辑通知渠道' : '新建通知渠道'" width="600px" destroy-on-close>
      <el-form label-width="110px" label-position="left">
        <el-form-item label="名称" required><el-input v-model="channelForm.name" /></el-form-item>
        <el-form-item label="类型" required>
          <el-select v-model="channelForm.type" style="width: 180px">
            <el-option v-for="(label, value) in CHANNEL_TYPE_LABELS" :key="value" :label="label" :value="value" />
          </el-select>
        </el-form-item>
        <template v-if="channelForm.type === 'webhook'">
          <el-form-item label="URL" required><el-input v-model="channelConfig.url" placeholder="https://hooks.example.com/notify" /></el-form-item>
          <el-form-item label="签名密钥"><el-input v-model="channelConfig.secret" type="password" show-password placeholder="可选，用于 X-PullDeck-Signature" /></el-form-item>
        </template>
        <template v-else-if="channelForm.type === 'feishu' || channelForm.type === 'dingtalk' || channelForm.type === 'wecom'">
          <el-form-item label="Webhook URL" required><el-input v-model="channelConfig.webhookUrl" placeholder="机器人 webhook 地址" /></el-form-item>
          <el-form-item v-if="channelForm.type !== 'wecom'" label="加签密钥"><el-input v-model="channelConfig.secret" type="password" show-password placeholder="可选" /></el-form-item>
        </template>
        <template v-else>
          <el-form-item label="SMTP 主机" required><el-input v-model="channelConfig.smtpHost" placeholder="smtp.example.com" /></el-form-item>
          <el-form-item label="端口"><el-input-number v-model="channelConfig.smtpPort" :min="1" :max="65535" /></el-form-item>
          <el-form-item label="用户名"><el-input v-model="channelConfig.username" /></el-form-item>
          <el-form-item label="密码"><el-input v-model="channelConfig.password" type="password" show-password /></el-form-item>
          <el-form-item label="发件人" required><el-input v-model="channelConfig.from" placeholder="alerts@example.com" /></el-form-item>
          <el-form-item label="收件人" required><el-input v-model="channelConfig.toText" placeholder="a@example.com, b@example.com" /></el-form-item>
        </template>
        <el-form-item label="启用"><el-switch v-model="channelForm.enabled" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="channelDialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="saveChannel">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Play, Plus, RefreshCw } from 'lucide-vue-next';
import type { AlertEvent, AlertRule, AlertRuleInput, AppListItem, NotificationChannel, NotificationChannelInput } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { formatTime, relativeTime, truncate } from '@/utils/format';
import {
  alertStatusMeta,
  CHANNEL_TYPE_LABELS,
  COMPARATOR_LABELS,
  METRIC_LABELS,
  METRIC_UNITS,
  severityMeta,
} from '@/utils/status';

const auth = useAuthStore();
const loading = ref(false);
const evaluating = ref(false);
const saving = ref(false);
const tab = ref('rules');
const rules = ref<AlertRule[]>([]);
const channels = ref<NotificationChannel[]>([]);
const events = ref<AlertEvent[]>([]);
const eventStatus = ref('');
const apps = ref<AppListItem[]>([]);
const testingId = ref<string>();

const ruleDialog = ref(false);
const editingRuleId = ref<string>();
const ruleForm = reactive<AlertRuleInput>({
  name: '',
  metric: 'cpu',
  comparator: 'gt',
  threshold: 80,
  durationSeconds: 0,
  severity: 'warning',
  enabled: true,
  channels: [],
  target: {},
  silenceSeconds: 900,
  notes: '',
});

const channelDialog = ref(false);
const editingChannelId = ref<string>();
const channelForm = reactive<{ name: string; type: NotificationChannelInput['type']; enabled: boolean }>({ name: '', type: 'webhook', enabled: true });
const channelConfig = reactive<Record<string, any>>({});

function channelName(id: string): string {
  return channels.value.find((channel) => channel.id === id)?.name ?? id;
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [ruleRes, channelRes, appRes] = await Promise.all([
      api.get<{ items: AlertRule[] }>('/alerts/rules'),
      api.get<{ items: NotificationChannel[] }>('/alerts/channels'),
      api.get<{ items: AppListItem[] }>('/apps'),
    ]);
    rules.value = ruleRes.items;
    channels.value = channelRes.items;
    apps.value = appRes.items;
    await loadEvents();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

async function loadEvents(): Promise<void> {
  try {
    const response = await api.get<{ items: AlertEvent[] }>('/alerts/events', { limit: 100, status: eventStatus.value || undefined });
    events.value = response.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function evaluate(): Promise<void> {
  evaluating.value = true;
  try {
    const result = await api.post<{ evaluated: number; fired: number; resolved: number }>('/system/alerts/evaluate');
    ElMessage.success(`已评估 ${result.evaluated} 条规则：触发 ${result.fired}，恢复 ${result.resolved}`);
    await loadEvents();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    evaluating.value = false;
  }
}

function openRule(rule?: AlertRule): void {
  editingRuleId.value = rule?.id;
  Object.assign(ruleForm, {
    name: rule?.name ?? '',
    metric: rule?.metric ?? 'cpu',
    comparator: rule?.comparator ?? 'gt',
    threshold: rule?.threshold ?? 80,
    durationSeconds: rule?.durationSeconds ?? 0,
    severity: rule?.severity ?? 'warning',
    enabled: rule?.enabled ?? true,
    channels: rule?.channels ? [...rule.channels] : [],
    target: rule?.target ? { ...rule.target } : {},
    silenceSeconds: rule?.silenceSeconds ?? 900,
    notes: rule?.notes ?? '',
  });
  ruleDialog.value = true;
}

async function saveRule(): Promise<void> {
  if (!ruleForm.name.trim()) {
    ElMessage.warning('请输入规则名称');
    return;
  }
  saving.value = true;
  try {
    const payload = { ...ruleForm, target: { ...ruleForm.target } };
    if (editingRuleId.value) await api.put(`/alerts/rules/${editingRuleId.value}`, payload);
    else await api.post('/alerts/rules', payload);
    ElMessage.success('已保存');
    ruleDialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function toggleRule(rule: AlertRule, enabled: boolean): Promise<void> {
  try {
    await api.put(`/alerts/rules/${rule.id}`, { ...rule, enabled });
    rule.enabled = enabled;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function removeRule(rule: AlertRule): Promise<void> {
  try {
    await api.delete(`/alerts/rules/${rule.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

function openChannel(channel?: NotificationChannel): void {
  editingChannelId.value = channel?.id;
  channelForm.name = channel?.name ?? '';
  channelForm.type = channel?.type ?? 'webhook';
  channelForm.enabled = channel?.enabled ?? true;
  for (const key of Object.keys(channelConfig)) delete channelConfig[key];
  Object.assign(channelConfig, {
    url: '',
    webhookUrl: '',
    secret: '',
    smtpHost: '',
    smtpPort: 587,
    username: '',
    password: '',
    from: '',
    toText: '',
    ...(channel?.config ?? {}),
  });
  if (Array.isArray(channelConfig.to)) channelConfig.toText = (channelConfig.to as string[]).join(', ');
  channelDialog.value = true;
}

function channelPayload(): NotificationChannelInput {
  const config: Record<string, unknown> = {};
  if (channelForm.type === 'webhook') {
    config.url = channelConfig.url;
    if (channelConfig.secret) config.secret = channelConfig.secret;
  } else if (channelForm.type === 'email') {
    config.smtpHost = channelConfig.smtpHost;
    config.smtpPort = Number(channelConfig.smtpPort) || 587;
    config.username = channelConfig.username;
    if (channelConfig.password) config.password = channelConfig.password;
    config.from = channelConfig.from;
    config.to = String(channelConfig.toText ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  } else {
    config.webhookUrl = channelConfig.webhookUrl;
    if (channelConfig.secret) config.secret = channelConfig.secret;
  }
  return { name: channelForm.name.trim(), type: channelForm.type, enabled: channelForm.enabled, config };
}

async function saveChannel(): Promise<void> {
  if (!channelForm.name.trim()) {
    ElMessage.warning('请输入渠道名称');
    return;
  }
  saving.value = true;
  try {
    if (editingChannelId.value) await api.put(`/alerts/channels/${editingChannelId.value}`, channelPayload());
    else await api.post('/alerts/channels', channelPayload());
    ElMessage.success('已保存');
    channelDialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function toggleChannel(channel: NotificationChannel, enabled: boolean): Promise<void> {
  try {
    const payload = { name: channel.name, type: channel.type, enabled, config: channel.config };
    await api.put(`/alerts/channels/${channel.id}`, payload);
    channel.enabled = enabled;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function testChannel(channel: NotificationChannel): Promise<void> {
  testingId.value = channel.id;
  try {
    const result = await api.post<{ ok: boolean; message: string }>(`/alerts/channels/${channel.id}/test`);
    if (result.ok) ElMessage.success(result.message);
    else ElMessage.error(result.message);
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    testingId.value = undefined;
  }
}

async function removeChannel(channel: NotificationChannel): Promise<void> {
  try {
    await api.delete(`/alerts/channels/${channel.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

void load();
</script>
