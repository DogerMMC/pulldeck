<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>机器分组</h1>
        <p>机器 CRUD、地址、Token（只写，加密存储）、标签、在线状态与健康检查；标签/分组供 Desktop 批量部署使用</p>
      </div>
      <div class="toolbar">
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
        <el-button v-if="auth.canWrite" :icon="HeartPulse" :loading="checking" @click="checkAll">全部健康检查</el-button>
        <el-button v-if="auth.canWrite" type="primary" :icon="Plus" @click="openMachine()">添加机器</el-button>
      </div>
    </div>

    <div class="panel">
      <el-tabs v-model="tab">
        <el-tab-pane label="机器" name="machines">
          <el-table :data="machines" size="small" empty-text="还没有机器">
            <el-table-column label="名称" min-width="160">
              <template #default="{ row }">
                <div class="toolbar" style="gap: 6px">
                  <span class="dot" :class="row.online ? 'ok' : 'danger'" />
                  <strong>{{ row.name }}</strong>
                </div>
                <div class="muted small">{{ row.address }}</div>
              </template>
            </el-table-column>
            <el-table-column label="环境" width="90">
              <template #default="{ row }"><el-tag size="small" effect="plain">{{ row.environment }}</el-tag></template>
            </el-table-column>
            <el-table-column label="标签" min-width="160">
              <template #default="{ row }">
                <el-tag v-for="tag in row.tags" :key="tag" size="small" effect="plain" style="margin-right: 4px">{{ tag }}</el-tag>
                <span v-if="row.tags.length === 0" class="muted">—</span>
              </template>
            </el-table-column>
            <el-table-column label="分组" min-width="140">
              <template #default="{ row }">
                <el-tag v-for="id in row.groupIds" :key="id" size="small" style="margin-right: 4px">{{ groupName(id) }}</el-tag>
                <span v-if="row.groupIds.length === 0" class="muted">—</span>
              </template>
            </el-table-column>
            <el-table-column label="健康" width="150">
              <template #default="{ row }">
                <template v-if="row.lastHealth">
                  <el-tag size="small" :type="row.lastHealth.status === 'ok' ? 'success' : row.lastHealth.status === 'degraded' ? 'warning' : 'danger'" effect="plain">
                    {{ row.lastHealth.status }} · {{ row.lastHealth.latencyMs ?? '—' }}ms
                  </el-tag>
                  <div class="muted small">{{ relativeTime(row.lastHealth.checkedAt) }}</div>
                </template>
                <span v-else class="muted small">未检查</span>
              </template>
            </el-table-column>
            <el-table-column label="Token" width="100">
              <template #default="{ row }">
                <span v-if="row.hasToken" class="mono small">{{ row.tokenHint ?? '已配置' }}</span>
                <span v-else class="muted small">未配置</span>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="230" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" plain :loading="checkingId === row.id" @click="checkOne(row)">健康检查</el-button>
                  <el-button size="small" plain :disabled="!auth.canWrite" @click="openMachine(row)">编辑</el-button>
                  <el-popconfirm title="删除该机器？" @confirm="removeMachine(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.canWrite">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane label="分组" name="groups">
          <div class="toolbar" style="margin-bottom: 10px">
            <el-button v-if="auth.canWrite" type="primary" :icon="Plus" @click="openGroup()">新建分组</el-button>
            <span class="muted small">分组用于 Desktop 多机批量部署与机器分组操作</span>
          </div>
          <el-table :data="groups" size="small" empty-text="还没有分组">
            <el-table-column prop="name" label="名称" width="180" />
            <el-table-column prop="description" label="描述" min-width="200" />
            <el-table-column label="成员" min-width="220">
              <template #default="{ row }">
                <el-tag v-for="id in row.machineIds" :key="id" size="small" effect="plain" style="margin-right: 4px">{{ machineName(id) }}</el-tag>
                <span v-if="row.machineIds.length === 0" class="muted">—</span>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="160" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" plain :disabled="!auth.canWrite" @click="openGroup(row)">编辑</el-button>
                  <el-popconfirm title="删除该分组？" @confirm="removeGroup(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.canWrite">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>

    <el-dialog v-model="machineDialog" :title="editingMachineId ? '编辑机器' : '添加机器'" width="580px" destroy-on-close>
      <el-form label-width="100px" label-position="left">
        <el-form-item label="名称" required><el-input v-model="machineForm.name" placeholder="node-1" /></el-form-item>
        <el-form-item label="地址" required><el-input v-model="machineForm.address" placeholder="https://node-1.example.com" /></el-form-item>
        <el-form-item label="环境">
          <el-select v-model="machineForm.environment" style="width: 150px">
            <el-option label="prod" value="prod" />
            <el-option label="staging" value="staging" />
            <el-option label="dev" value="dev" />
            <el-option label="other" value="other" />
          </el-select>
        </el-form-item>
        <el-form-item label="标签">
          <el-select v-model="machineForm.tags" multiple filterable allow-create default-first-option placeholder="输入后回车" style="width: 100%">
            <el-option v-for="tag in allTags" :key="tag" :label="tag" :value="tag" />
          </el-select>
        </el-form-item>
        <el-form-item label="分组">
          <el-select v-model="machineForm.groupIds" multiple placeholder="选择分组" style="width: 100%">
            <el-option v-for="group in groups" :key="group.id" :label="group.name" :value="group.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="Token">
          <el-input v-model="machineForm.token" type="password" show-password :placeholder="editingMachineId ? '留空保持不变' : 'Daemon Desktop Token（pdk_...）'" />
          <el-checkbox v-if="editingMachineId" v-model="machineForm.clearToken" style="margin-top: 6px">清除已保存的 Token</el-checkbox>
        </el-form-item>
        <el-form-item label="健康路径"><el-input v-model="machineForm.healthPath" placeholder="/api/v1/health" /></el-form-item>
        <el-form-item label="描述"><el-input v-model="machineForm.description" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="machineDialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="saveMachine">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="groupDialog" :title="editingGroupId ? '编辑分组' : '新建分组'" width="560px" destroy-on-close>
      <el-form label-width="90px" label-position="left">
        <el-form-item label="名称" required><el-input v-model="groupForm.name" /></el-form-item>
        <el-form-item label="描述"><el-input v-model="groupForm.description" /></el-form-item>
        <el-form-item label="成员">
          <el-select v-model="groupForm.machineIds" multiple placeholder="选择机器" style="width: 100%">
            <el-option v-for="machine in machines" :key="machine.id" :label="machine.name" :value="machine.id" />
          </el-select>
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
import { computed, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { HeartPulse, Plus, RefreshCw } from 'lucide-vue-next';
import type { Machine, MachineGroup } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { relativeTime } from '@/utils/format';

const auth = useAuthStore();
const loading = ref(false);
const checking = ref(false);
const checkingId = ref<string>();
const saving = ref(false);
const tab = ref('machines');
const machines = ref<Machine[]>([]);
const groups = ref<MachineGroup[]>([]);

const allTags = computed(() => [...new Set(machines.value.flatMap((machine) => machine.tags))]);

function groupName(id: string): string {
  return groups.value.find((group) => group.id === id)?.name ?? id;
}
function machineName(id: string): string {
  return machines.value.find((machine) => machine.id === id)?.name ?? id;
}

const machineDialog = ref(false);
const editingMachineId = ref<string>();
const machineForm = reactive<{ name: string; address: string; environment: string; tags: string[]; groupIds: string[]; token: string; clearToken: boolean; healthPath: string; description: string }>({
  name: '',
  address: '',
  environment: 'prod',
  tags: [],
  groupIds: [],
  token: '',
  clearToken: false,
  healthPath: '',
  description: '',
});

const groupDialog = ref(false);
const editingGroupId = ref<string>();
const groupForm = reactive<{ name: string; description: string; machineIds: string[] }>({ name: '', description: '', machineIds: [] });

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [machineRes, groupRes] = await Promise.all([
      api.get<{ items: Machine[] }>('/machines'),
      api.get<{ items: MachineGroup[] }>('/machine-groups'),
    ]);
    machines.value = machineRes.items;
    groups.value = groupRes.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

function openMachine(machine?: Machine): void {
  editingMachineId.value = machine?.id;
  machineForm.name = machine?.name ?? '';
  machineForm.address = machine?.address ?? '';
  machineForm.environment = machine?.environment ?? 'prod';
  machineForm.tags = machine?.tags ? [...machine.tags] : [];
  machineForm.groupIds = machine?.groupIds ? [...machine.groupIds] : [];
  machineForm.token = '';
  machineForm.clearToken = false;
  machineForm.healthPath = machine?.healthPath ?? '';
  machineForm.description = machine?.description ?? '';
  machineDialog.value = true;
}

async function saveMachine(): Promise<void> {
  if (!machineForm.name.trim() || !machineForm.address.trim()) {
    ElMessage.warning('请输入名称和地址');
    return;
  }
  saving.value = true;
  try {
    const payload = {
      name: machineForm.name.trim(),
      address: machineForm.address.trim(),
      environment: machineForm.environment,
      tags: machineForm.tags,
      groupIds: machineForm.groupIds,
      ...(machineForm.token ? { token: machineForm.token } : {}),
      ...(machineForm.clearToken ? { clearToken: true } : {}),
      ...(machineForm.healthPath.trim() ? { healthPath: machineForm.healthPath.trim() } : {}),
      ...(machineForm.description.trim() ? { description: machineForm.description.trim() } : {}),
    };
    if (editingMachineId.value) await api.put(`/machines/${editingMachineId.value}`, payload);
    else await api.post('/machines', payload);
    ElMessage.success('已保存');
    machineDialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function removeMachine(machine: Machine): Promise<void> {
  try {
    await api.delete(`/machines/${machine.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function checkOne(machine: Machine): Promise<void> {
  checkingId.value = machine.id;
  try {
    await api.get(`/machines/${machine.id}/health`);
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    checkingId.value = undefined;
  }
}

async function checkAll(): Promise<void> {
  checking.value = true;
  try {
    await api.post('/machines/healthcheck');
    ElMessage.success('健康检查完成');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    checking.value = false;
  }
}

function openGroup(group?: MachineGroup): void {
  editingGroupId.value = group?.id;
  groupForm.name = group?.name ?? '';
  groupForm.description = group?.description ?? '';
  groupForm.machineIds = group?.machineIds ? [...group.machineIds] : [];
  groupDialog.value = true;
}

async function saveGroup(): Promise<void> {
  if (!groupForm.name.trim()) {
    ElMessage.warning('请输入分组名称');
    return;
  }
  saving.value = true;
  try {
    const payload = { name: groupForm.name.trim(), description: groupForm.description, machineIds: groupForm.machineIds };
    if (editingGroupId.value) await api.put(`/machine-groups/${editingGroupId.value}`, payload);
    else await api.post('/machine-groups', payload);
    ElMessage.success('已保存');
    groupDialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function removeGroup(group: MachineGroup): Promise<void> {
  try {
    await api.delete(`/machine-groups/${group.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

void load();
</script>
