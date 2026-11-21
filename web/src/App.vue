<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed } from 'vue';
import { apiFetch } from './api/client';
import { CHANNEL_BRAND } from './utils/clipboard';
import GlobalRouterView from './views/GlobalRouterView.vue';
import ChannelPodView from './views/ChannelPodView.vue';

const channels = ref<any[]>([]);
const activeView = ref<string>('workbuddy-cn');
const toastMsg = ref('');
const authState = ref({ passwordEnabled: false, authenticated: true });
const loginPwd = ref('');
const loginErr = ref('');

function notify(msg: string) {
  toastMsg.value = msg;
  setTimeout(() => {
    if (toastMsg.value === msg) toastMsg.value = '';
  }, 3600);
}

async function checkAuthAndLoad() {
  try {
    const st = await apiFetch('/api/auth/status');
    authState.value = st;
    if (st.authenticated) {
      await loadChannels();
    }
  } catch (err: any) {
    notify(err.message);
  }
}

async function submitAdminLogin() {
  loginErr.value = '';
  try {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password: loginPwd.value }),
    });
    if (res.token) localStorage.setItem('cph_admin_token', res.token);
    authState.value.authenticated = true;
    await loadChannels();
  } catch (err: any) {
    loginErr.value = err.message || '登录失败';
  }
}

async function logoutAdmin() {
  try {
    await apiFetch('/api/auth/logout', { method: 'POST', body: '{}' });
  } catch {
    // ignore
  }
  localStorage.removeItem('cph_admin_token');
  authState.value.authenticated = false;
}

async function loadChannels() {
  const res = await apiFetch('/api/channels');
  channels.value = res.channels || [];
}

const currentHost = typeof window !== 'undefined' ? window.location.host : '';
const currentChannel = computed(
  () => channels.value.find((c) => c.meta.id === activeView.value) || null
);

const totalEnabledAccounts = computed(() =>
  channels.value.reduce((s, c) => s + Number(c.stats?.enabledAccountCount || 0), 0)
);

function brandOf(id: string) {
  return CHANNEL_BRAND[id] || { icon: 'AI', color: '#60a5fa', bg: 'rgba(59,130,246,0.16)', regionTag: '' };
}

function onUnauthorized() {
  authState.value = { passwordEnabled: true, authenticated: false };
}

onMounted(() => {
  window.addEventListener('cph:unauthorized', onUnauthorized);
  void checkAuthAndLoad();
});
onUnmounted(() => {
  window.removeEventListener('cph:unauthorized', onUnauthorized);
});
</script>

<template>
  <div v-if="authState.passwordEnabled && !authState.authenticated" class="modal-mask">
    <div class="modal-box" style="max-width: 400px">
      <div class="brand-top" style="margin-bottom: 14px">
        <div class="brand-logo">CP</div>
        <div>
          <h2 style="font-size: 18px">Channel Proxy Hub</h2>
          <p style="font-size: 12px; color: var(--muted)">8 大独立反代分舱 · 远程安全控制台</p>
        </div>
      </div>
      <div class="field">
        <label>管理员密码 (ADMIN_PASSWORD)</label>
        <input
          v-model="loginPwd"
          type="password"
          class="input"
          placeholder="请输入管理员密码"
          @keyup.enter="submitAdminLogin"
        />
      </div>
      <div v-if="loginErr" style="color: var(--red); font-size: 12px; margin-bottom: 10px">
        {{ loginErr }}
      </div>
      <button class="btn primary" style="width: 100%; justify-content: center" @click="submitAdminLogin">
        验证并进入控制台
      </button>
    </div>
  </div>

  <div v-else class="layout">
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-top">
          <div class="brand-logo">CP</div>
          <div>
            <h1>Channel Proxy Hub</h1>
            <p><span class="pulse-dot"></span>8 专区隔离 · {{ totalEnabledAccounts }} 活跃号</p>
          </div>
        </div>
      </div>

      <div class="nav-section-title">对外统一模型消费调度</div>
      <div
        class="nav-item"
        :class="{ active: activeView === 'global-router' }"
        @click="activeView = 'global-router'"
      >
        <div class="nav-left">
          <div class="ch-avatar" style="background: rgba(59,130,246,0.18); color: #60a5fa">🧭</div>
          <div style="min-width: 0">
            <div class="nav-name">全局智能路由</div>
            <span class="sub">异名映射 · 快过期先耗 · 粘性</span>
          </div>
        </div>
        <span class="pill blue">/v1</span>
      </div>

      <div class="nav-section-title">8 大独立反代专区（彻底零聚合）</div>
      <div
        v-for="ch in channels"
        :key="ch.meta.id"
        class="nav-item"
        :class="{ active: activeView === ch.meta.id }"
        @click="activeView = ch.meta.id"
      >
        <div class="nav-left">
          <div
            class="ch-avatar"
            :style="{ background: brandOf(ch.meta.id).bg, color: brandOf(ch.meta.id).color }"
          >
            {{ brandOf(ch.meta.id).icon }}
          </div>
          <div style="min-width: 0">
            <div class="nav-name">{{ ch.meta.name }}</div>
            <span class="sub">{{ ch.meta.badge }} · {{ ch.stats.proxyCount }} 代理</span>
          </div>
        </div>
        <span class="pill" :class="ch.stats.enabledAccountCount > 0 ? 'green' : ''">
          {{ ch.stats.enabledAccountCount }}
        </span>
      </div>

      <div class="sidebar-footer">
        <span class="mono">{{ currentHost }}</span>
        <button v-if="authState.passwordEnabled" class="btn ghost sm" @click="logoutAdmin">退出</button>
      </div>
    </aside>

    <main class="main">
      <GlobalRouterView
        v-if="activeView === 'global-router'"
        :channels="channels"
        @notify="notify"
      />
      <ChannelPodView
        v-else-if="currentChannel"
        :key="currentChannel.meta.id"
        :channel-meta="currentChannel.meta"
        :initial-config="currentChannel.config"
        @notify="notify"
        @refresh-sidebar="loadChannels"
      />
    </main>

    <div v-if="toastMsg" class="toast">{{ toastMsg }}</div>
  </div>
</template>
