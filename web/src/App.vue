<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed } from 'vue';
import { apiFetch } from './api/client';
import Icon from './components/Icon.vue';
import PodsDirectoryView from './views/PodsDirectoryView.vue';
import ChannelPodView from './views/ChannelPodView.vue';
import GlobalRouterView from './views/GlobalRouterView.vue';
import GlobalProxiesView from './views/GlobalProxiesView.vue';
import GlobalOverviewView from './views/GlobalOverviewView.vue';
import SystemSettingsView from './views/SystemSettingsView.vue';

type NavSection = 'pods' | 'router' | 'proxies' | 'overview' | 'settings';

const channels = ref<any[]>([]);
const globalProxyCount = ref<number>(0);
const activeSection = ref<NavSection>('pods');
const selectedPodId = ref<string | null>(null);
const selectedPodTab = ref<string>('accounts');
const mobileNavOpen = ref(false);
const toasts = ref<Array<{ id: number; msg: string; level: 'success' | 'warn' | 'error' }>>([]);
let toastSeq = 1;
const authState = ref({ passwordEnabled: false, authenticated: true });
const loginPwd = ref('');
const loginErr = ref('');

const currentHost = typeof window !== 'undefined' ? window.location.host : '';

function notify(msg: string, explicitLevel?: 'success' | 'warn' | 'error') {
  const level =
    explicitLevel ||
    (/失败|错误|异常|拒绝|无法|超时|无效/.test(msg)
      ? 'error'
      : /跳过|警告|冷却|已满/.test(msg)
      ? 'warn'
      : 'success');
  const id = toastSeq++;
  toasts.value.push({ id, msg, level });
  if (toasts.value.length > 4) toasts.value.shift();
  setTimeout(() => {
    toasts.value = toasts.value.filter((t) => t.id !== id);
  }, 4000);
}

function syncHashToUrl() {
  if (typeof window === 'undefined') return;
  let nextHash = `#${activeSection.value}`;
  if (activeSection.value === 'pods' && selectedPodId.value) {
    nextHash = `#pods/${selectedPodId.value}/${selectedPodTab.value || 'accounts'}`;
  }
  if (window.location.hash !== nextHash) {
    window.history.replaceState(null, '', nextHash);
  }
}

function restoreFromUrlHash() {
  if (typeof window === 'undefined') return;
  const raw = window.location.hash.replace(/^#\/?/, '').trim();
  if (!raw) return;
  const parts = raw.split('/');
  const sec = parts[0] as NavSection;
  if (['pods', 'router', 'proxies', 'overview', 'settings'].includes(sec)) {
    activeSection.value = sec;
    if (sec === 'pods' && parts[1]) {
      selectedPodId.value = parts[1];
      selectedPodTab.value = parts[2] || 'accounts';
    } else if (sec === 'pods') {
      selectedPodId.value = null;
    }
  }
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

function goSection(sec: NavSection) {
  activeSection.value = sec;
  if (sec === 'pods') {
    selectedPodId.value = null;
  }
  mobileNavOpen.value = false;
  syncHashToUrl();
}

function openPod(channelId: string, tab = 'accounts') {
  activeSection.value = 'pods';
  selectedPodId.value = channelId;
  selectedPodTab.value = tab;
  mobileNavOpen.value = false;
  syncHashToUrl();
}

function onPodTabChange(tab: string) {
  selectedPodTab.value = tab;
  syncHashToUrl();
}

function closePod() {
  selectedPodId.value = null;
  syncHashToUrl();
}

const currentChannel = computed(() =>
  selectedPodId.value ? channels.value.find((c) => c.meta.id === selectedPodId.value) || null : null
);

const totalEnabledAccounts = computed(() =>
  channels.value.reduce((s, c) => s + Number(c.stats?.enabledAccountCount || 0), 0)
);

const currentViewTitle = computed(() => {
  if (activeSection.value === 'pods') {
    return currentChannel.value?.meta?.name || '反代专区';
  }
  const map: Record<NavSection, string> = {
    pods: '反代专区',
    router: '全局路由',
    proxies: '代理池',
    overview: '数据总览',
    settings: '系统设置',
  };
  return map[activeSection.value];
});

function onUnauthorized() {
  authState.value = { passwordEnabled: true, authenticated: false };
}

onMounted(() => {
  restoreFromUrlHash();
  window.addEventListener('hashchange', restoreFromUrlHash);
  window.addEventListener('cph:unauthorized', onUnauthorized);
  void checkAuthAndLoad();
});
onUnmounted(() => {
  window.removeEventListener('hashchange', restoreFromUrlHash);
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
          <div class="brand-sub">独立反代分舱 · 安全控制台</div>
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

    <!-- Dedicated clean system navigation rail -->
    <aside class="sidebar" :class="{ open: mobileNavOpen }">
      <div class="sidebar-brand">
        <div class="brand-mark-wrap">
          <div class="brand-logo">CP</div>
          <div>
            <div class="brand-title">Channel Proxy Hub</div>
            <div class="brand-sub">
              <span class="status-dot"></span>
              <span class="tabular">{{ channels.length }} 专区 · {{ totalEnabledAccounts }} 活跃号</span>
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
        <div class="nav-group-label">控制台导航</div>

        <button
          type="button"
          class="nav-item"
          :class="{ active: activeSection === 'pods' }"
          :style="{ '--item-accent': '#1D4ED8' }"
          @click="goSection('pods')"
        >
          <div class="nav-left">
            <div class="ch-badge" style="background: #dbeafe; color: #1d4ed8; border-color: #bfdbfe">
              <Icon name="grid" :size="14" />
            </div>
            <div class="nav-meta">
              <div class="nav-name">反代专区</div>
              <span class="nav-sub">{{ channels.length }} 大独立客户端分舱</span>
            </div>
          </div>
          <span class="nav-count">{{ channels.length }}</span>
        </button>

        <button
          type="button"
          class="nav-item"
          :class="{ active: activeSection === 'router' }"
          :style="{ '--item-accent': '#0284C7' }"
          @click="goSection('router')"
        >
          <div class="nav-left">
            <div class="ch-badge" style="background: #e0f2fe; color: #0369a1; border-color: #bae6fd">
              <Icon name="route" :size="14" />
            </div>
            <div class="nav-meta">
              <div class="nav-name">全局路由</div>
              <span class="nav-sub">异名映射 · 快过期先耗</span>
            </div>
          </div>
          <span class="nav-count accent mono">/v1</span>
        </button>

        <button
          type="button"
          class="nav-item"
          :class="{ active: activeSection === 'proxies' }"
          :style="{ '--item-accent': '#047857' }"
          @click="goSection('proxies')"
        >
          <div class="nav-left">
            <div class="ch-badge" style="background: #d1fae5; color: #047857; border-color: #a7f3d0">
              <Icon name="shield" :size="14" />
            </div>
            <div class="nav-meta">
              <div class="nav-name">代理池</div>
              <span class="nav-sub">socks5h · 全舱共享</span>
            </div>
          </div>
          <span class="nav-count" :class="{ live: globalProxyCount > 0 }">
            {{ globalProxyCount }}
          </span>
        </button>

        <button
          type="button"
          class="nav-item"
          :class="{ active: activeSection === 'overview' }"
          :style="{ '--item-accent': '#6D28D9' }"
          @click="goSection('overview')"
        >
          <div class="nav-left">
            <div class="ch-badge" style="background: #ede9fe; color: #6d28d9; border-color: #ddd6fe">
              <Icon name="chart" :size="14" />
            </div>
            <div class="nav-meta">
              <div class="nav-name">数据总览</div>
              <span class="nav-sub">全站报表 · 请求流水</span>
            </div>
          </div>
        </button>

        <div class="nav-group-label" style="margin-top: 8px">系统管理</div>

        <button
          type="button"
          class="nav-item"
          :class="{ active: activeSection === 'settings' }"
          :style="{ '--item-accent': '#334155' }"
          @click="goSection('settings')"
        >
          <div class="nav-left">
            <div class="ch-badge" style="background: #f1f5f9; color: #334155; border-color: #cbd5e1">
              <Icon name="settings" :size="14" />
            </div>
            <div class="nav-meta">
              <div class="nav-name">系统设置</div>
              <span class="nav-sub">密钥 · 导入 · 安全状态</span>
            </div>
          </div>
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
      <template v-if="activeSection === 'pods'">
        <ChannelPodView
          v-if="currentChannel"
          :key="currentChannel.meta.id"
          :channel-meta="currentChannel.meta"
          :initial-config="currentChannel.config"
          :initial-tab="selectedPodTab"
          @notify="notify"
          @refresh-sidebar="loadChannels"
          @open-global-proxies="goSection('proxies')"
          @open-global-import="goSection('settings')"
          @open-global-settings="goSection('settings')"
          @tab-change="onPodTabChange"
          @back="closePod"
        />
        <PodsDirectoryView
          v-else
          :channels="channels"
          :global-proxy-count="globalProxyCount"
          @select-pod="openPod"
          @open-proxies="goSection('proxies')"
          @open-router="goSection('router')"
          @refresh="loadChannels"
        />
      </template>

      <GlobalRouterView
        v-else-if="activeSection === 'router'"
        :channels="channels"
        @notify="notify"
        @open-channel="openPod"
      />
      <GlobalProxiesView
        v-else-if="activeSection === 'proxies'"
        @notify="notify"
        @refresh-sidebar="loadChannels"
        @open-channel="openPod"
      />
      <GlobalOverviewView
        v-else-if="activeSection === 'overview'"
        @notify="notify"
        @open-channel="openPod"
      />
      <SystemSettingsView
        v-else-if="activeSection === 'settings'"
        :initial-channels="channels"
        @notify="notify"
        @refresh-sidebar="loadChannels"
        @open-proxies="goSection('proxies')"
        @open-pod="openPod"
      />
    </main>

    <div v-if="toasts.length" style="position: fixed; right: 20px; bottom: 20px; z-index: 9999; display: flex; flex-direction: column; gap: 8px">
      <div
        v-for="t in toasts"
        :key="t.id"
        class="toast"
        style="position: static"
        :style="
          t.level === 'error'
            ? { background: '#991b1b', borderColor: '#dc2626' }
            : t.level === 'warn'
            ? { background: '#92400e', borderColor: '#d97706' }
            : {}
        "
      >
        <Icon :name="t.level === 'error' ? 'close' : 'check'" :size="14" />
        <span>{{ t.msg }}</span>
      </div>
    </div>
  </div>
</template>
