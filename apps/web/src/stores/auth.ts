import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { LoginResult, MeResponse, User } from '@pulldeck/shared';
import { api, getToken, setToken } from '@/api/client';

export const useAuthStore = defineStore('auth', () => {
  const user = ref<User | undefined>();
  const scopes = ref<string[]>([]);
  const authType = ref<MeResponse['authType'] | undefined>();
  const ready = ref(false);
  const loading = ref(false);

  const isAuthenticated = computed(() => Boolean(user.value) && Boolean(getToken()));
  const isAdmin = computed(() => user.value?.role === 'admin');
  const canWrite = computed(() => user.value?.role === 'admin' || user.value?.role === 'operator');

  async function login(username: string, password: string): Promise<void> {
    loading.value = true;
    try {
      const result = await api.post<LoginResult>('/auth/login', { username, password }, { anonymous: true });
      setToken(result.token);
      user.value = result.user;
      authType.value = 'session';
      await refreshMe();
    } finally {
      loading.value = false;
    }
  }

  async function refreshMe(): Promise<boolean> {
    if (!getToken()) {
      ready.value = true;
      return false;
    }
    try {
      const me = await api.get<MeResponse>('/auth/me');
      user.value = me.user;
      scopes.value = me.scopes;
      authType.value = me.authType;
      return true;
    } catch {
      user.value = undefined;
      setToken(undefined);
      return false;
    } finally {
      ready.value = true;
    }
  }

  async function logout(): Promise<void> {
    try {
      await api.post('/auth/logout');
    } catch {
      // token may already be invalid
    }
    setToken(undefined);
    user.value = undefined;
    scopes.value = [];
  }

  function handleUnauthorized(): void {
    user.value = undefined;
    setToken(undefined);
  }

  return { user, scopes, authType, ready, loading, isAuthenticated, isAdmin, canWrite, login, refreshMe, logout, handleUnauthorized };
});
