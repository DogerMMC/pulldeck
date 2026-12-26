<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>用户与权限</h1>
        <p>多用户 + 角色（admin / operator / viewer）与 Desktop Bearer Token</p>
      </div>
      <div class="toolbar">
        <el-button :icon="RefreshCw" :loading="loading" @click="load">刷新</el-button>
        <el-button v-if="auth.isAdmin" type="primary" :icon="Plus" @click="openUser()">新建用户</el-button>
      </div>
    </div>

    <div class="panel">
      <el-tabs v-model="tab">
        <el-tab-pane label="用户" name="users">
          <el-table :data="users" size="small" empty-text="暂无用户">
            <el-table-column prop="username" label="用户名" width="160" />
            <el-table-column prop="displayName" label="显示名" width="160" />
            <el-table-column label="角色" width="120">
              <template #default="{ row }">
                <el-tag size="small" :type="row.role === 'admin' ? 'danger' : row.role === 'operator' ? 'warning' : 'info'" effect="plain">{{ roleLabel(row.role) }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="状态" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="row.disabled ? 'info' : 'success'">{{ row.disabled ? '已禁用' : '正常' }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="最近登录" width="150"><template #default="{ row }"><span class="muted small">{{ relativeTime(row.lastLoginAt) }}</span></template></el-table-column>
            <el-table-column label="创建时间" width="150"><template #default="{ row }"><span class="muted small">{{ formatTime(row.createdAt, true) }}</span></template></el-table-column>
            <el-table-column label="操作" width="210" fixed="right">
              <template #default="{ row }">
                <div class="toolbar">
                  <el-button size="small" plain :disabled="!auth.isAdmin" @click="openUser(row)">编辑</el-button>
                  <el-button size="small" plain :disabled="!auth.isAdmin" @click="toggleUser(row)">{{ row.disabled ? '启用' : '禁用' }}</el-button>
                  <el-popconfirm title="删除该用户？" @confirm="removeUser(row)">
                    <template #reference><el-button size="small" type="danger" plain :disabled="!auth.isAdmin">删除</el-button></template>
                  </el-popconfirm>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane label="Desktop Token" name="tokens">
          <div class="toolbar" style="margin-bottom: 10px">
            <el-input v-model="tokenName" placeholder="Token 名称（如 laptop-mac）" style="width: 240px" />
            <el-button type="primary" :icon="Plus" :disabled="!auth.isAdmin" :loading="creatingToken" @click="createToken">生成 Token</el-button>
            <span class="muted small">Desktop 用 Bearer Token 调用 Daemon；每台机器独立，可吊销</span>
          </div>
          <el-alert v-if="newToken" type="success" :closable="false" show-icon style="margin-bottom: 10px" :title="`新 Token（只显示一次，请立即保存）：${newToken}`" />
          <el-table :data="tokens" size="small" empty-text="还没有 Token">
            <el-table-column prop="name" label="名称" width="180" />
            <el-table-column label="类型" width="90"><template #default="{ row }">{{ row.kind === 'desktop' ? 'Desktop' : '会话' }}</template></el-table-column>
            <el-table-column label="前缀" width="150"><template #default="{ row }"><span class="mono small">{{ row.prefix }}…</span></template></el-table-column>
            <el-table-column label="权限范围" min-width="180">
              <template #default="{ row }">
                <el-tag v-for="scope in row.scopes" :key="scope" size="small" effect="plain" style="margin-right: 4px">{{ scope }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="最近使用" width="140"><template #default="{ row }"><span class="muted small">{{ relativeTime(row.lastUsedAt) }}</span></template></el-table-column>
            <el-table-column label="过期时间" width="140"><template #default="{ row }"><span class="muted small">{{ formatTime(row.expiresAt, true) }}</span></template></el-table-column>
            <el-table-column label="状态" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="row.revokedAt ? 'info' : 'success'">{{ row.revokedAt ? '已吊销' : '有效' }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="100" fixed="right">
              <template #default="{ row }">
                <el-button v-if="!row.revokedAt" size="small" type="danger" plain :disabled="!auth.isAdmin" @click="revokeToken(row)">吊销</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>

    <el-dialog v-model="userDialog" :title="editingUserId ? '编辑用户' : '新建用户'" width="500px" destroy-on-close>
      <el-form label-width="90px" label-position="left">
        <el-form-item label="用户名" required><el-input v-model="userForm.username" :disabled="Boolean(editingUserId)" /></el-form-item>
        <el-form-item :label="editingUserId ? '新密码' : '密码'" :required="!editingUserId">
          <el-input v-model="userForm.password" type="password" show-password :placeholder="editingUserId ? '留空保持不变' : '至少 8 位'" />
        </el-form-item>
        <el-form-item label="角色" required>
          <el-select v-model="userForm.role" style="width: 160px">
            <el-option label="admin（管理员）" value="admin" />
            <el-option label="operator（操作员）" value="operator" />
            <el-option label="viewer（只读）" value="viewer" />
          </el-select>
        </el-form-item>
        <el-form-item label="显示名"><el-input v-model="userForm.displayName" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="userDialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="saveUser">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Plus, RefreshCw } from 'lucide-vue-next';
import type { ApiToken, Role, User } from '@pulldeck/shared';
import { api, errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { formatTime, relativeTime } from '@/utils/format';

const auth = useAuthStore();
const loading = ref(false);
const saving = ref(false);
const creatingToken = ref(false);
const tab = ref('users');
const users = ref<User[]>([]);
const tokens = ref<ApiToken[]>([]);
const tokenName = ref('');
const newToken = ref('');

const userDialog = ref(false);
const editingUserId = ref<string>();
const userForm = reactive<{ username: string; password: string; role: Role; displayName: string }>({ username: '', password: '', role: 'viewer', displayName: '' });

function roleLabel(role: string): string {
  return ({ admin: '管理员', operator: '操作员', viewer: '只读' } as Record<string, string>)[role] ?? role;
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [userRes, tokenRes] = await Promise.all([
      api.get<{ items: User[] }>('/users').catch(() => ({ items: [] })),
      api.get<{ items: ApiToken[] }>('/tokens').catch(() => ({ items: [] })),
    ]);
    users.value = userRes.items;
    tokens.value = tokenRes.items;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
}

function openUser(user?: User): void {
  editingUserId.value = user?.id;
  userForm.username = user?.username ?? '';
  userForm.password = '';
  userForm.role = user?.role ?? 'viewer';
  userForm.displayName = user?.displayName ?? '';
  userDialog.value = true;
}

async function saveUser(): Promise<void> {
  if (!userForm.username.trim()) {
    ElMessage.warning('请输入用户名');
    return;
  }
  if (!editingUserId.value && userForm.password.length < 8) {
    ElMessage.warning('密码至少 8 位');
    return;
  }
  saving.value = true;
  try {
    if (editingUserId.value) {
      await api.put(`/users/${editingUserId.value}`, {
        ...(userForm.password ? { password: userForm.password } : {}),
        role: userForm.role,
        displayName: userForm.displayName,
      });
    } else {
      await api.post('/users', { username: userForm.username.trim(), password: userForm.password, role: userForm.role, displayName: userForm.displayName });
    }
    ElMessage.success('已保存');
    userDialog.value = false;
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    saving.value = false;
  }
}

async function toggleUser(user: User): Promise<void> {
  try {
    await api.put(`/users/${user.id}`, { disabled: !user.disabled });
    ElMessage.success(user.disabled ? '已启用' : '已禁用');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function removeUser(user: User): Promise<void> {
  try {
    await api.delete(`/users/${user.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

async function createToken(): Promise<void> {
  if (!tokenName.value.trim()) {
    ElMessage.warning('请输入 Token 名称');
    return;
  }
  creatingToken.value = true;
  try {
    const created = await api.post<{ token: string }>('/tokens', { name: tokenName.value.trim(), kind: 'desktop' });
    newToken.value = created.token;
    tokenName.value = '';
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    creatingToken.value = false;
  }
}

async function revokeToken(token: ApiToken): Promise<void> {
  try {
    await api.post(`/tokens/${token.id}/revoke`);
    ElMessage.success('已吊销');
    await load();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

void load();
</script>
