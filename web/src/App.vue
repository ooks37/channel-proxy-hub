<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed } from 'vue';
import { apiFetch } from './api/client';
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
  }, 3500);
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

async function loadChannels() {
  const res = await apiFetch('/api/channels');
  channels.value = res.channels || [];
}

const currentChannel = computed(() =>
  channels.value.find((c) => c.meta.id === activeView.value) || null
);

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
    <div class="modal-box" style="max-width: 380px">
      <h2 style="margin-bottom: 8px">Channel Proxy Hub</h2>
      <p style="color: var(--muted); margin-bottom: 16px; font-size: 13px">
        Linux 服务器公网管理面板已开启密码保护，请输入管理员密码：
      </p>
      <div class="field">
        <input
          v-model="loginPwd"
          type="password"
          class="input"
          placeholder="请输入 ADMIN_PASSWORD"
          @keyup.enter="submitAdminLogin"
        />
      </div>
      <div v-if="loginErr" style="color: var(--red); font-size: 12px; margin-bottom: 10px">
        {{ loginErr }}
      </div>
      <button class="btn primary" style="width: 100%" @click="submitAdminLogin">进入控制台</button>
    </div>
  </div>

  <div v-else class="layout">
    <aside class="sidebar">
      <div class="brand">
        <h1>Channel Proxy Hub</h1>
        <p>8 专区物理隔离 · socks5h 强绑</p>
      </div>

      <div class="nav-section-title">对外统一消费调度</div>
      <div
        class="nav-item"
        :class="{ active: activeView === 'global-router' }"
        @click="activeView = 'global-router'"
      >
        <div>
          <div style="font-weight: 600">🧭 全局智能路由</div>
          <span class="sub">异名映射 · 快过期先耗 · 粘性</span>
        </div>
        <span class="pill blue">/v1</span>
      </div>

      <div class="nav-section-title">8 大独立反代专区（零聚合）</div>
      <div
        v-for="ch in channels"
        :key="ch.meta.id"
        class="nav-item"
        :class="{ active: activeView === ch.meta.id }"
        @click="activeView = ch.meta.id"
      >
        <div>
          <div style="font-weight: 600">{{ ch.meta.name }}</div>
          <span class="sub">{{ ch.meta.badge }}</span>
        </div>
        <span class="pill" :class="ch.stats.enabledAccountCount > 0 ? 'green' : ''">
          {{ ch.stats.enabledAccountCount }} 号
        </span>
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
