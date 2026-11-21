<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed } from 'vue';
import { apiFetch } from './api/client';
import { getChannelBrand } from './utils/clipboard';
import Icon from './components/Icon.vue';
import GlobalRouterView from './views/GlobalRouterView.vue';
import GlobalProxiesView from './views/GlobalProxiesView.vue';
import GlobalOverviewView from './views/GlobalOverviewView.vue';
import ChannelPodView from './views/ChannelPodView.vue';

const channels = ref<any[]>([]);
const globalProxyCount = ref<number>(0);
const activeView = ref<string>('workbuddy-cn');
const mobileNavOpen = ref(false);
const toastMsg = ref('');
const authState = ref({ passwordEnabled: false, authenticated: true });
const loginPwd = ref('');
const loginErr = ref('');

const currentHost = typeof window !== 'undefined' ? window.location.host : '';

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
  globalProxyCount.value = Number(res.globalProxyCount ?? 0);
}

function selectView(viewId: string) {
  activeView.value = viewId;
  mobileNavOpen.value = false;
}

const currentChannel = computed(
  () => channels.value.find((c) => c.meta.id === activeView.value) || null
);

const totalEnabledAccounts = computed(() =>
  channels.value.reduce((s, c) => s + Number(c.stats?.enabledAccountCount || 0), 0)
);

const currentViewTitle = computed(() => {
  if (activeView.value === 'global-router') return '全局智能路由';
  if (activeView.value === 'global-proxies') return '全局代理池';
  if (activeView.value === 'global-overview') return '全局总览与工具';
  return currentChannel.value?.meta?.name || 'Channel Proxy Hub';
});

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
    <div class="modal-box" style="max-width: 390px">
      <div class="brand-mark-wrap" style="margin-bottom: 18px">
        <div class="brand-logo">CP</div>
        <div>
          <div class="brand-title" style="font-size: 16px">Channel Proxy Hub</div>
          <div class="brand-sub">8 大独立反代分舱 · 安全控制台</div>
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
      <div v-if="loginErr" class="text-rose" style="font-size: 12px; margin-bottom: 12px">
        {{ loginErr }}
      </div>
      <button class="btn primary" style="width: 100%" @click="submitAdminLogin">
        <Icon name="lock" :size="14" />
        验证并进入控制台
      </button>
    </div>
  </div>

  <div v-else class="app-shell">
    <header class="mobile-topbar">
      <button class="btn icon-only" aria-label="打开导航" @click="mobileNavOpen = true">
        <Icon name="menu" :size="16" />
      </button>
      <strong style="font-size: 14px; color: var(--ink)">{{ currentViewTitle }}</strong>
      <span class="pill blue mono">/v1</span>
    </header>

    <div
      class="sidebar-backdrop"
      :class="{ open: mobileNavOpen }"
      @click="mobileNavOpen = false"
    ></div>

    <aside class="sidebar" :class="{ open: mobileNavOpen }">
      <div class="sidebar-brand">
        <div class="brand-mark-wrap">
          <div class="brand-logo">CP</div>
          <div>
            <div class="brand-title">Channel Proxy Hub</div>
            <div class="brand-sub">
              <span class="status-dot"></span>
              <span class="tabular">8 专区隔离 · {{ totalEnabledAccounts }} 活跃号</span>
            </div>
          </div>
        </div>
        <button
          v-if="mobileNavOpen"
          class="btn ghost icon-only"
          aria-label="关闭导航"
          @click="mobileNavOpen = false"
        >
          <Icon name="close" :size="15" />
        </button>
      </div>

      <div class="sidebar-scroll">
        <div class="nav-group-label">全局中枢 · 公共资源</div>

        <button
          type="button"
          class="nav-item"
          :class="{ active: activeView === 'global-router' }"
          :style="{ '--item-accent': '#1D4ED8' }"
          @click="selectView('global-router')"
        >
          <div class="nav-left">
            <div
              class="ch-badge"
              style="background: #dbeafe; color: #1d4ed8; border-color: #bfdbfe"
            >
              <Icon name="route" :size="14" />
            </div>
            <div class="nav-meta">
              <div class="nav-name">全局智能路由</div>
              <span class="nav-sub">异名映射 · 快过期先耗</span>
            </div>
          </div>
          <span class="nav-count accent mono">/v1</span>
        </button>

        <button
          type="button"
          class="nav-item"
          :class="{ active: activeView === 'global-proxies' }"
          :style="{ '--item-accent': '#047857' }"
          @click="selectView('global-proxies')"
        >
          <div class="nav-left">
            <div
              class="ch-badge"
              style="background: #d1fae5; color: #047857; border-color: #a7f3d0"
            >
              <Icon name="shield" :size="14" />
            </div>
            <div class="nav-meta">
              <div class="nav-name">全局代理池</div>
              <span class="nav-sub">socks5h · 8 舱统一调用</span>
            </div>
          </div>
          <span class="nav-count" :class="{ live: globalProxyCount > 0 }">
            {{ globalProxyCount }}
          </span>
        </button>

        <button
          type="button"
          class="nav-item"
          :class="{ active: activeView === 'global-overview' }"
          :style="{ '--item-accent': '#6D28D9' }"
          @click="selectView('global-overview')"
        >
          <div class="nav-left">
            <div
              class="ch-badge"
              style="background: #ede9fe; color: #6d28d9; border-color: #ddd6fe"
            >
              <Icon name="chart" :size="14" />
            </div>
            <div class="nav-meta">
              <div class="nav-name">全局总览与导入</div>
              <span class="nav-sub">全站报表 · 密钥 · 一键导入</span>
            </div>
          </div>
        </button>

        <div class="nav-group-label">
          <span>独立反代专区</span>
          <span class="tabular">{{ channels.length }}</span>
        </div>

        <button
          v-for="ch in channels"
          :key="ch.meta.id"
          type="button"
          class="nav-item"
          :class="{ active: activeView === ch.meta.id }"
          :style="{ '--item-accent': getChannelBrand(ch.meta.id).color }"
          @click="selectView(ch.meta.id)"
        >
          <div class="nav-left">
            <div
              class="ch-badge"
              :style="{
                background: getChannelBrand(ch.meta.id).bg,
                color: getChannelBrand(ch.meta.id).color,
                borderColor: getChannelBrand(ch.meta.id).border,
              }"
            >
              {{ getChannelBrand(ch.meta.id).icon }}
            </div>
            <div class="nav-meta">
              <div class="nav-name">{{ ch.meta.name }}</div>
              <span class="nav-sub">{{ ch.meta.badge }}</span>
            </div>
          </div>
          <span
            class="nav-count"
            :class="{ live: ch.stats.enabledAccountCount > 0 }"
            :title="`启用账号 ${ch.stats.enabledAccountCount} 个`"
          >
            {{ ch.stats.enabledAccountCount }}
          </span>
        </button>
      </div>

      <div class="sidebar-footer">
        <span class="host-chip mono">
          <span class="status-dot"></span>
          {{ currentHost }}
        </span>
        <button v-if="authState.passwordEnabled" class="btn ghost sm" @click="logoutAdmin">
          退出
        </button>
      </div>
    </aside>

    <main class="main-viewport">
      <GlobalRouterView
        v-if="activeView === 'global-router'"
        :channels="channels"
        @notify="notify"
      />
      <GlobalProxiesView
        v-else-if="activeView === 'global-proxies'"
        @notify="notify"
        @refresh-sidebar="loadChannels"
        @open-channel="selectView"
      />
      <GlobalOverviewView
        v-else-if="activeView === 'global-overview'"
        @notify="notify"
        @refresh-sidebar="loadChannels"
        @open-channel="selectView"
      />
      <ChannelPodView
        v-else-if="currentChannel"
        :key="currentChannel.meta.id"
        :channel-meta="currentChannel.meta"
        :initial-config="currentChannel.config"
        @notify="notify"
        @refresh-sidebar="loadChannels"
        @open-global-proxies="selectView('global-proxies')"
        @open-global-import="selectView('global-overview')"
      />
    </main>

    <div v-if="toastMsg" class="toast">
      <Icon name="check" :size="14" />
      <span>{{ toastMsg }}</span>
    </div>
  </div>
</template>
