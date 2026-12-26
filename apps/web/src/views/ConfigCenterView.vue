<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>配置与密钥</h1>
        <p>Variable（明文）/ Secret（AES-256-GCM 加密、脱敏返回）/ Group（变量组，打包引用）· 作用域 global → environment → app</p>
      </div>
      <div class="toolbar">
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
      </div>
    </div>

    <div class="panel">
      <el-tabs v-model="tab">
        <el-tab-pane label="变量 Variable" name="variables">
          <div class="toolbar" style="margin-bottom: 10px">
            <el-button v-if="auth.canWrite" type="primary" :icon="Plus" @click="openVariable()">新建变量</el-button>
            <span class="muted small">在应用环境变量里用 <code>${var:KEY}</code> 引用</span>
          </div>
          <el-table :data="variables" size="small" empty-text="还没有变量">
            <el-table-column prop="key" label="Key" width="180" />
            <el-table-column label="Value" min-width="200"><template #default="{ row }"><span class="mono small">{{ row.value }}</span></template></el-table-column>
            <el-table-column label="作用域" width="150"><template #default="{ row }"><el-tag size="small" effect="plain">{{ scopeLabel(row.scope) }}</el-tag></template></el-table-column>
            <el-table-column label="引用" width="90">
              <template #default="{ row }">
                <el-button size="small" text type="primary" @click="showRefs({ key: row.key })">查看</el-button>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="150" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" plain :disabled="!auth.canWrite" @click="openVariable(row)">编辑</el-button>
                  <el-popconfirm title="删除该变量？" @confirm="removeVariable(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.canWrite">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane label="密钥 Secret" name="secrets">
          <div class="toolbar" style="margin-bottom: 10px">
            <el-button v-if="auth.canWrite" type="primary" :icon="Plus" @click="openSecret()">新建密钥</el-button>
            <span class="muted small">密文 + nonce 落 SQLite；API 只返回脱敏值（如 <code>sk********</code>）；在应用里用 <code>${secret:KEY}</code> 引用</span>
          </div>
          <el-table :data="secrets" size="small" empty-text="还没有密钥">
            <el-table-column prop="key" label="Key" width="180" />
            <el-table-column label="脱敏值" width="140"><template #default="{ row }"><span class="mono small">{{ row.maskedValue }}</span></template></el-table-column>
            <el-table-column label="版本" width="70"><template #default="{ row }">v{{ row.version }}</template></el-table-column>
            <el-table-column label="作用域" width="150"><template #default="{ row }"><el-tag size="small" effect="plain">{{ scopeLabel(row.scope) }}</el-tag></template></el-table-column>
            <el-table-column label="最近更新" width="150"><template #default="{ row }"><span class="muted small">{{ relativeTime(row.updatedAt) }} · {{ row.updatedBy ?? '—' }}</span></template></el-table-column>
            <el-table-column label="操作" width="270" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" plain :disabled="!auth.canWrite" @click="openSecret(row)">更新</el-button>
                  <el-button size="small" plain @click="openVersions(row)">版本</el-button>
                  <el-button size="small" text type="primary" @click="showRefs({ key: row.key })">引用</el-button>
                  <el-popconfirm title="删除该密钥？" @confirm="removeSecret(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.canWrite">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane label="变量组 Group" name="groups">
          <div class="toolbar" style="margin-bottom: 10px">
            <el-button v-if="auth.canWrite" type="primary" :icon="Plus" @click="openGroup()">新建变量组</el-button>
            <span class="muted small">把连接信息打包成组，在应用里用 <code>${group:NAME}</code>（必须占满整个值）引用，部署时展开为多个环境变量</span>
          </div>
          <el-table :data="groups" size="small" empty-text="还没有变量组">
            <el-table-column prop="name" label="名称" width="160" />
            <el-table-column label="明文变量" min-width="200">
              <template #default="{ row }">
                <span class="mono small muted">{{ Object.keys(row.entries.variables).join(', ') || '—' }}</span>
              </template>
            </el-table-column>
            <el-table-column label="密钥" min-width="180">
              <template #default="{ row }">
                <el-tag v-for="(entry, key) in row.entries.secrets" :key="key" size="small" effect="plain" style="margin-right: 4px">
                  {{ key }} = {{ entry.maskedValue }}
                </el-tag>
                <span v-if="Object.keys(row.entries.secrets).length === 0" class="muted">—</span>
              </template>
            </el-table-column>
            <el-table-column label="作用域" width="150"><template #default="{ row }"><el-tag size="small" effect="plain">{{ scopeLabel(row.scope) }}</el-tag></template></el-table-column>
            <el-table-column label="操作" width="230" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" plain :disabled="!auth.canWrite" @click="openGroup(row)">编辑</el-button>
                  <el-button size="small" text type="primary" @click="showRefs({ group: row.name })">引用</el-button>
                  <el-popconfirm title="删除该变量组？" @confirm="removeGroup(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.canWrite">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>

    <!-- reference impact dialog -->
    <el-dialog v-model="refsDialog" title="引用影响面" width="620px">
      <div v-if="refs">
        <el-alert v-if="refs.requiresRedeploy.length > 0" type="warning" :closable="false" show-icon style="margin-bottom: 12px"
          :title="`修改后需重新部署生效：${refs.requiresRedeploy.map((item) => item.appName).join('、')}`" />
        <el-table :data="refs.usages" size="small" empty-text="没有任何应用引用它">
          <el-table-column prop="appName" label="应用" width="150" />
          <el-table-column prop="environment" label="环境" width="90" />
          <el-table-column prop="refKind" label="类型" width="80" />
          <el-table-column prop="key" label="Key" width="150" />
          <el-table-column prop="where" label="引用位置" />
        </el-table>
      </div>
    </el-dialog>

    <!-- variable dialog -->
    <el-dialog v-model="variableDialog" :title="editingVariableId ? '编辑变量' : '新建变量'" width="560px" destroy-on-close>
      <el-form label-width="90px" label-position="left">
        <el-form-item label="Key" required><el-input v-model="variableForm.key" :disabled="Boolean(editingVariableId)" /></el-form-item>
        <el-form-item label="Value" required><el-input v-model="variableForm.value" type="textarea" :rows="2" /></el-form-item>
        <el-form-item label="作用域">
          <el-select v-model="variableForm.scope.level" style="width: 140px">
            <el-option label="全局" value="global" />
            <el-option label="环境" value="environment" />
            <el-option label="应用" value="app" />
          </el-select>
          <el-input v-if="variableForm.scope.level === 'environment'" v-model="variableForm.scope.environment" placeholder="prod" style="width: 120px; margin-left: 8px" />
          <el-select v-if="variableForm.scope.level === 'app'" v-model="variableForm.scope.appId" placeholder="选择应用" style="width: 200px; margin-left: 8px">
            <el-option v-for="app in apps" :key="app.id" :label="app.name" :value="app.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="描述"><el-input v-model="variableForm.description" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="variableDialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="saveVariable">保存</el-button>
      </template>
    </el-dialog>

    <!-- secret dialog -->
    <el-dialog v-model="secretDialog" :title="editingSecretId ? '更新密钥（生成新版本）' : '新建密钥'" width="560px" destroy-on-close>
      <el-form label-width="90px" label-position="left">
        <el-form-item label="Key" required><el-input v-model="secretForm.key" :disabled="Boolean(editingSecretId)" /></el-form-item>
        <el-form-item label="Value" required>
          <el-input v-model="secretForm.value" type="password" show-password :placeholder="editingSecretId ? '输入新的密钥值' : '密钥明文（保存后不可再读取）'" />
        </el-form-item>
        <el-form-item v-if="!editingSecretId" label="作用域">
          <el-select v-model="secretForm.scope.level" style="width: 140px">
            <el-option label="全局" value="global" />
            <el-option label="环境" value="environment" />
            <el-option label="应用" value="app" />
          </el-select>
          <el-input v-if="secretForm.scope.level === 'environment'" v-model="secretForm.scope.environment" placeholder="prod" style="width: 120px; margin-left: 8px" />
          <el-select v-if="secretForm.scope.level === 'app'" v-model="secretForm.scope.appId" placeholder="选择应用" style="width: 200px; margin-left: 8px">
            <el-option v-for="app in apps" :key="app.id" :label="app.name" :value="app.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="描述"><el-input v-model="secretForm.description" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="secretDialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="saveSecret">保存</el-button>
      </template>
    </el-dialog>

    <!-- secret versions drawer -->
    <el-drawer v-model="versionsDrawer" :title="`版本历史 · ${activeSecret?.key ?? ''}`" size="46%">
      <el-table :data="versions" size="small" empty-text="暂无版本">
        <el-table-column label="版本" width="70"><template #default="{ row }">v{{ row.version }}</template></el-table-column>
        <el-table-column prop="maskedValue" label="脱敏值" width="130" />
        <el-table-column label="创建" min-width="150"><template #default="{ row }"><span class="muted small">{{ formatTime(row.createdAt, true) }} · {{ row.updatedBy ?? '—' }}</span></template></el-table-column>
        <el-table-column label="操作" width="100">
          <template #default="{ row }">
            <el-button v-if="row.version !== activeSecret?.version" size="small" plain :disabled="!auth.canWrite" @click="rollbackSecret(row.version)">回滚</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-drawer>

    <!-- group dialog -->
    <el-dialog v-model="groupDialog" :title="editingGroupId ? '编辑变量组' : '新建变量组'" width="680px" destroy-on-close>
      <el-form label-width="90px" label-position="left">
        <el-form-item label="名称" required><el-input v-model="groupForm.name" placeholder="postgres" :disabled="Boolean(editingGroupId)" /></el-form-item>
        <el-form-item v-if="!editingGroupId" label="作用域">
          <el-select v-model="groupForm.scope.level" style="width: 140px">
            <el-option label="全局" value="global" />
            <el-option label="环境" value="environment" />
            <el-option label="应用" value="app" />
          </el-select>
          <el-input v-if="groupForm.scope.level === 'environment'" v-model="groupForm.scope.environment" placeholder="prod" style="width: 120px; margin-left: 8px" />
          <el-select v-if="groupForm.scope.level === 'app'" v-model="groupForm.scope.appId" placeholder="选择应用" style="width: 200px; margin-left: 8px">
            <el-option v-for="app in apps" :key="app.id" :label="app.name" :value="app.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="描述"><el-input v-model="groupForm.description" /></el-form-item>
        <el-form-item label="明文变量">
          <div class="env-list">
            <div v-for="(row, index) in groupVarRows" :key="index" class="env-row">
              <el-input v-model="row.key" placeholder="DB_HOST" style="width: 200px" />
              <el-input v-model="row.value" placeholder="db.internal" />
              <el-button :icon="Trash2" text @click="groupVarRows.splice(index, 1)" />
            </div>
            <el-button size="small" :icon="Plus" @click="groupVarRows.push({ key: '', value: '' })">添加变量</el-button>
          </div>
        </el-form-item>
        <el-form-item label="密钥">
          <div class="env-list">
            <div v-for="(row, index) in groupSecretRows" :key="index" class="env-row">
              <el-input v-model="row.key" placeholder="DB_PASSWORD" style="width: 200px" :disabled="row.existing" />
              <el-input v-model="row.value" type="password" show-password :placeholder="row.existing ? `留空保持不变（${row.hint}）` : '密钥明文'" />
              <el-button :icon="Trash2" text @click="groupSecretRows.splice(index, 1)" />
            </div>
            <el-button size="small" :icon="Plus" @click="groupSecretRows.push({ key: '', value: '', existing: false })">添加密钥</el-button>
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="groupDialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="saveGroup">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Plus, RefreshCw, Trash2 } from 'lucide-vue-next';
import type {
  AppConfigToken,
  AppListItem,
  ConfigGroup,
  ConfigReferencesResult,
  ConfigScope,
  ConfigSecret,
  ConfigSecretVersion,
  ConfigVariable,
} from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { formatTime, relativeTime } from '@/utils/format';

const auth = useAuthStore();
const loading = ref(false);
const saving = ref(false);
const tab = ref('variables');
const variables = ref<ConfigVariable[]>([]);
const secrets = ref<ConfigSecret[]>([]);
const groups = ref<ConfigGroup[]>([]);
const apps = ref<AppListItem[]>([]);

function scopeLabel(scope: ConfigScope): string {
  if (scope.level === 'environment') return `环境：${scope.environment}`;
  if (scope.level === 'app') return `应用：${apps.value.find((app) => app.id === scope.appId)?.name ?? scope.appId}`;
  return '全局';
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [varRes, secretRes, groupRes, appRes] = await Promise.all([
      api.get<{ items: ConfigVariable[] }>('/config/variables'),
      api.get<{ items: ConfigSecret[] }>('/config/secrets'),
      api.get<{ items: ConfigGroup[] }>('/config/groups'),
      api.get<{ items: AppListItem[] }>('/apps'),
    ]);
    variables.value = varRes.items;
    secrets.value = secretRes.items;
    groups.value = groupRes.items;
    apps.value = appRes.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

// ---------------- references ----------------

const refsDialog = ref(false);
const refs = ref<ConfigReferencesResult>();

async function showRefs(query: { key?: string; group?: string }): Promise<void> {
  try {
    refs.value = await api.get<ConfigReferencesResult>('/config/references', query);
    refsDialog.value = true;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

// ---------------- variables ----------------

const variableDialog = ref(false);
const editingVariableId = ref<string>();
const variableForm = reactive<{ key: string; value: string; description: string; scope: ConfigScope }>({
  key: '',
  value: '',
  description: '',
  scope: { level: 'global' },
});

function openVariable(variable?: ConfigVariable): void {
  editingVariableId.value = variable?.id;
  variableForm.key = variable?.key ?? '';
  variableForm.value = variable?.value ?? '';
  variableForm.description = variable?.description ?? '';
  variableForm.scope = variable?.scope ? { ...variable.scope } : { level: 'global' };
  variableDialog.value = true;
}

function scopePayload(scope: ConfigScope): ConfigScope {
  if (scope.level === 'environment') return { level: 'environment', environment: scope.environment };
  if (scope.level === 'app') return { level: 'app', appId: scope.appId };
  return { level: 'global' };
}

async function saveVariable(): Promise<void> {
  if (!variableForm.key.trim()) {
    ElMessage.warning('请输入 Key');
    return;
  }
  saving.value = true;
  try {
    await api.put('/config/variables', {
      key: variableForm.key.trim(),
      value: variableForm.value,
      scope: scopePayload(variableForm.scope),
      ...(variableForm.description ? { description: variableForm.description } : {}),
    });
    ElMessage.success('已保存');
    variableDialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function removeVariable(variable: ConfigVariable): Promise<void> {
  try {
    await api.delete(`/config/variables/${variable.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

// ---------------- secrets ----------------

const secretDialog = ref(false);
const editingSecretId = ref<string>();
const secretForm = reactive<{ key: string; value: string; description: string; scope: ConfigScope }>({
  key: '',
  value: '',
  description: '',
  scope: { level: 'global' },
});

function openSecret(secret?: ConfigSecret): void {
  editingSecretId.value = secret?.id;
  secretForm.key = secret?.key ?? '';
  secretForm.value = '';
  secretForm.description = secret?.description ?? '';
  secretForm.scope = secret?.scope ? { ...secret.scope } : { level: 'global' };
  secretDialog.value = true;
}

async function saveSecret(): Promise<void> {
  if (!secretForm.key.trim() || !secretForm.value) {
    ElMessage.warning('请输入 Key 和密钥值');
    return;
  }
  saving.value = true;
  try {
    await api.put('/config/secrets', {
      key: secretForm.key.trim(),
      value: secretForm.value,
      scope: scopePayload(secretForm.scope),
      ...(secretForm.description ? { description: secretForm.description } : {}),
    });
    ElMessage.success('已保存（密钥明文不会再次显示）');
    secretDialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function removeSecret(secret: ConfigSecret): Promise<void> {
  try {
    await api.delete(`/config/secrets/${secret.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

const versionsDrawer = ref(false);
const activeSecret = ref<ConfigSecret>();
const versions = ref<ConfigSecretVersion[]>([]);

async function openVersions(secret: ConfigSecret): Promise<void> {
  activeSecret.value = secret;
  versionsDrawer.value = true;
  try {
    const response = await api.get<{ items: ConfigSecretVersion[] }>(`/config/secrets/${secret.id}/versions`);
    versions.value = response.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function rollbackSecret(version: number): Promise<void> {
  if (!activeSecret.value) return;
  try {
    await api.post(`/config/secrets/${activeSecret.value.id}/rollback`, { version });
    ElMessage.success(`已回滚到 v${version}（生成新版本）`);
    await load();
    await openVersions(secrets.value.find((item) => item.id === activeSecret.value?.id) ?? activeSecret.value);
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

// ---------------- groups ----------------

const groupDialog = ref(false);
const editingGroupId = ref<string>();
const groupForm = reactive<{ name: string; description: string; scope: ConfigScope }>({ name: '', description: '', scope: { level: 'global' } });
const groupVarRows = ref<Array<{ key: string; value: string }>>([]);
const groupSecretRows = ref<Array<{ key: string; value: string; existing: boolean; hint?: string }>>([]);

function openGroup(group?: ConfigGroup): void {
  editingGroupId.value = group?.id;
  groupForm.name = group?.name ?? '';
  groupForm.description = group?.description ?? '';
  groupForm.scope = group?.scope ? { ...group.scope } : { level: 'global' };
  groupVarRows.value = group ? Object.entries(group.entries.variables).map(([key, value]) => ({ key, value })) : [];
  groupSecretRows.value = group
    ? Object.entries(group.entries.secrets).map(([key, entry]) => ({ key, value: '', existing: true, hint: entry.maskedValue }))
    : [];
  groupDialog.value = true;
}

async function saveGroup(): Promise<void> {
  if (!groupForm.name.trim()) {
    ElMessage.warning('请输入变量组名称');
    return;
  }
  saving.value = true;
  try {
    const variables: Record<string, string> = {};
    for (const row of groupVarRows.value) if (row.key.trim()) variables[row.key.trim()] = row.value;
    const secrets: Record<string, string> = {};
    for (const row of groupSecretRows.value) if (row.key.trim()) secrets[row.key.trim()] = row.value;
    const payload = {
      name: groupForm.name.trim(),
      scope: scopePayload(groupForm.scope),
      description: groupForm.description,
      variables,
      secrets,
    };
    if (editingGroupId.value) await api.put(`/config/groups/${editingGroupId.value}`, payload);
    else await api.post('/config/groups', payload);
    ElMessage.success('已保存');
    groupDialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function removeGroup(group: ConfigGroup): Promise<void> {
  try {
    await api.delete(`/config/groups/${group.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

void load();
void (null as unknown as AppConfigToken);
</script>

<style scoped>
.env-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}

.env-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
</style>
