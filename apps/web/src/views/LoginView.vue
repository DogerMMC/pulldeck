<template>
  <div class="login-page">
    <div class="login-card">
      <div class="login-brand">
        <svg viewBox="0 0 32 32" width="34" height="34" aria-hidden="true">
          <rect width="32" height="32" rx="8" fill="#1f6feb" />
          <path d="M16 6v14m0 0-5-5m5 5 5-5M8 25h16" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <div>
          <h1>PullDeck</h1>
          <p>轻量部署与运维控制台</p>
        </div>
      </div>

      <el-form ref="formRef" :model="form" :rules="rules" label-position="top" @submit.prevent="submit">
        <el-form-item label="用户名" prop="username">
          <el-input v-model="form.username" size="large" placeholder="admin" autocomplete="username" :prefix-icon="User" />
        </el-form-item>
        <el-form-item label="密码" prop="password">
          <el-input
            v-model="form.password"
            size="large"
            type="password"
            show-password
            placeholder="请输入密码"
            autocomplete="current-password"
            :prefix-icon="Lock"
            @keyup.enter="submit"
          />
        </el-form-item>
        <el-alert v-if="error" :title="error" type="error" show-icon :closable="false" class="login-error" />
        <el-button type="primary" size="large" class="login-btn" :loading="auth.loading" @click="submit">登录</el-button>
      </el-form>

      <p class="login-foot">首次启动请使用 daemon 环境变量 PULLDECK_ADMIN_USERNAME / PULLDECK_ADMIN_PASSWORD 中的管理员账号。</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { FormInstance, FormRules } from 'element-plus';
import { Lock, User } from 'lucide-vue-next';
import { errorMessage } from '@/api/client';
import { useAuthStore } from '@/stores/auth';

const auth = useAuthStore();
const route = useRoute();
const router = useRouter();

const formRef = ref<FormInstance>();
const form = reactive({ username: '', password: '' });
const error = ref('');
const rules: FormRules = {
  username: [{ required: true, message: '请输入用户名', trigger: 'blur' }],
  password: [{ required: true, message: '请输入密码', trigger: 'blur' }],
};

async function submit(): Promise<void> {
  error.value = '';
  const valid = await formRef.value?.validate().catch(() => false);
  if (!valid) return;
  try {
    await auth.login(form.username, form.password);
    const redirect = typeof route.query.redirect === 'string' ? route.query.redirect : '/';
    await router.replace(redirect.startsWith('/') ? redirect : '/');
  } catch (err) {
    error.value = errorMessage(err);
  }
}
</script>

<style scoped>
.login-page {
  min-height: 100%;
  display: grid;
  place-items: center;
  padding: 24px;
  background:
    radial-gradient(1200px 600px at 15% -10%, rgba(31, 111, 235, 0.16), transparent 60%),
    radial-gradient(900px 500px at 110% 110%, rgba(16, 185, 129, 0.12), transparent 55%),
    #f5f7fa;
}

.login-card {
  width: 100%;
  max-width: 400px;
  background: #fff;
  border: 1px solid var(--pd-border);
  border-radius: 16px;
  box-shadow: 0 12px 40px rgba(15, 23, 42, 0.08);
  padding: 30px 28px 24px;
}

.login-brand {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 22px;
}

.login-brand h1 {
  margin: 0;
  font-size: 21px;
  letter-spacing: -0.01em;
}

.login-brand p {
  margin: 2px 0 0;
  color: var(--pd-text-3);
  font-size: 13px;
}

.login-btn {
  width: 100%;
  margin-top: 4px;
}

.login-error {
  margin-bottom: 12px;
}

.login-foot {
  margin: 18px 0 0;
  color: var(--pd-text-3);
  font-size: 12px;
  line-height: 1.6;
}
</style>
