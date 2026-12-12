<script setup lang="ts">
import { ref, onMounted, computed } from 'vue';
import { apiFetch } from '../api/client';
import { getChannelBrand, copyToClipboard, formatNumber } from '../utils/clipboard';
import Icon from '../components/Icon.vue';
import AccountsTab from '../components/AccountsTab.vue';
import ActivitiesTab from '../components/ActivitiesTab.vue';
import ModelsTab from '../components/ModelsTab.vue';
import ReportsTab from '../components/ReportsTab.vue';
import LogsTab from '../components/LogsTab.vue';

const props = defineProps<{ channelMeta: any; initialConfig: any; initialTab?: string }>();
const emit = defineEmits<{
  (e: 'notify', msg: string): void;
  (e: 'refresh-sidebar'): void;
  (e: 'open-global-proxies'): void;
  (e: 'open-global-import'): void;
  (e: 'open-global-settings'): void;
  (e: 'tab-change', tab: string): void;
  (e: 'back'): void;
}>();

type PodTab = 'accounts' | 'activities' | 'models' | 'reports' | 'logs';
const VALID_TABS: PodTab[] = ['accounts', 'activities', 'models', 'reports', 'logs'];
const activeTab = ref<PodTab>(
  VALID_TABS.includes(props.initialTab as PodTab) ? (props.initialTab as PodTab) : 'accounts'
);

function selectTab(t: PodTab) {
  activeTab.value = t;
  emit('tab-change', t);
}
const config = ref<any>({ ...props.initialConfig });
const accounts = ref<any[]>([]);
const globalProxies = ref<any[]>([]);
const models = ref<any[]>([]);
const copiedEndpoint = ref(false);

const origin = typeof window !== 'undefined' ? window.location.origin : '';
const globalEndpoint = `${origin}/v1`;
const brand = computed(() => getChannelBrand(props.channelMeta.id));
const enabledAccountCount = computed(() => accounts.value.filter((a) => a.enabled).length);
const boundProxyCount = computed(() => accounts.value.filter((a) => a.proxyMode === 'bound').length);
const enabledModelCount = computed(() => models.value.filter((m) => m.enabled).length);
const probedAccounts = computed(() =>
  accounts.value.filter((a) => typeof a.remainCredits === 'number' && Number.isFinite(a.remainCredits))
);
const totalRemainCredits = computed(() =>
  probedAccounts.value.length > 0
    ? Math.round(probedAccounts.value.reduce((s, a) => s + Number(a.remainCredits || 0), 0) * 100) / 100
    : null
);

async function refreshPodData() {
  try {
    const [accRes, pxRes, modRes, cfgRes] = await Promise.all([
      apiFetch(`/api/channels/${props.channelMeta.id}/accounts`),
      apiFetch('/api/proxies'),
      apiFetch(`/api/channels/${props.channelMeta.id}/models`),
      apiFetch(`/api/channels/${props.channelMeta.id}`),
    ]);
    accounts.value = accRes.accounts || [];
    globalProxies.value = pxRes.proxies || [];
    models.value = modRes.models || [];
    config.value = cfgRes.config || config.value;
    emit('refresh-sidebar');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function copyGlobalGateway() {
  const ok = await copyToClipboard(globalEndpoint);
  emit('notify', ok ? '已复制全局统一入口 /v1（密钥请在「系统设置」管理）' : '复制失败');
  if (ok) {
    copiedEndpoint.value = true;
    setTimeout(() => {
      copiedEndpoint.value = false;
    }, 1800);
  }
}

onMounted(refreshPodData);
</script>

<template>
  <div :style="{ '--pod-accent': brand.color, '--pod-tint': brand.bg }">
    <header class="page-header">
      <div class="page-header-inner">
        <button type="button" class="back-btn" @click="emit('back')">
          <Icon name="arrow-left" :size="13" />
          <span>返回反代专区</span>
        </button>

        <div class="page-header-top">
          <div class="page-identity">
            <div
              class="ch-badge lg"
              :style="{ background: brand.bg, color: brand.color, borderColor: brand.border }"
            >
              {{ brand.icon }}
            </div>
            <div style="min-width: 0; flex: 1">
              <div class="page-title-row">
                <h1 class="page-title">{{ channelMeta.name }}</h1>
                <span class="pill blue mono">{{ channelMeta.badge }}</span>
                <span class="pill">{{ brand.regionTag }}独立舱</span>
                <span v-if="config.autoCheckinEnabled" class="pill green">
                  <Icon name="clock" :size="11" />
                  自动签到已开
                </span>
              </div>
              <p class="page-desc" :title="channelMeta.description">{{ channelMeta.description }}</p>
            </div>
          </div>

          <div class="header-actions">
            <button
              type="button"
              class="endpoint-pill mono"
              :class="{ copied: copiedEndpoint }"
              :title="`全站对外统一调用入口：${globalEndpoint}`"
              @click="copyGlobalGateway"
            >
              <span class="ep-label">统一入口</span>
              <span class="ep-val">/v1</span>
              <Icon :name="copiedEndpoint ? 'check' : 'copy'" :size="13" />
            </button>

            <button
              type="button"
              class="btn sm"
              style="height: 32px"
              @click="emit('open-global-settings')"
            >
              <Icon name="key" :size="13" />
              API Keys 与接入
            </button>
          </div>
        </div>

        <nav class="tabs-bar" aria-label="专区功能导航">
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'accounts' }"
            @click="selectTab('accounts')"
          >
            <Icon name="users" :size="14" />
            <span>账号与代理</span>
            <span class="tab-count">{{ accounts.length }}</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'activities' }"
            @click="selectTab('activities')"
          >
            <Icon name="gift" :size="14" />
            <span>签到与活动</span>
            <span class="tab-count">{{ channelMeta.activities.length }}</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'models' }"
            @click="selectTab('models')"
          >
            <Icon name="cpu" :size="14" />
            <span>模型与实测</span>
            <span class="tab-count">{{ models.length }}</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'reports' }"
            @click="selectTab('reports')"
          >
            <Icon name="chart" :size="14" />
            <span>数据报表</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'logs' }"
            @click="selectTab('logs')"
          >
            <Icon name="log" :size="14" />
            <span>运行日志</span>
          </button>
        </nav>
      </div>
    </header>

    <div class="workspace-body">
      <div v-if="activeTab !== 'reports' && activeTab !== 'models' && activeTab !== 'activities'" class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">
            <span>活跃账号</span>
            <span class="pill">启用 / 总数</span>
          </div>
          <div class="kpi-value">
            <span>{{ enabledAccountCount }}</span>
            <span class="kpi-sub">/ {{ accounts.length }} 个账号</span>
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">
            <span>调用全局代理池</span>
            <button
              type="button"
              class="pill green"
              style="cursor: pointer"
              title="前往全局代理池统一管理节点"
              @click="emit('open-global-proxies')"
            >
              管理 {{ globalProxies.length }} 节点 →
            </button>
          </div>
          <div class="kpi-value">
            <span class="text-emerald">{{ boundProxyCount }}</span>
            <span class="kpi-sub">号已强绑出口</span>
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">
            <span>可用模型目录</span>
            <span class="pill blue">统一 /v1 路由</span>
          </div>
          <div class="kpi-value">
            <span class="text-accent">{{ enabledModelCount }}</span>
            <span class="kpi-sub">/ {{ models.length }} 个已启用</span>
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">
            <span>本舱总剩余积分</span>
            <span class="pill green tabular">已查 {{ probedAccounts.length }}/{{ accounts.length }} 号</span>
          </div>
          <div class="kpi-value tabular">
            <span v-if="totalRemainCredits != null" class="text-emerald">{{ formatNumber(totalRemainCredits) }}</span>
            <span v-else class="text-muted" style="font-size: 16px">待刷新额度</span>
            <span v-if="totalRemainCredits != null" class="kpi-sub">积分 / 点数</span>
          </div>
        </div>
      </div>

      <AccountsTab
        v-if="activeTab === 'accounts'"
        :channel-meta="channelMeta"
        :accounts="accounts"
        :proxies="globalProxies"
        @refresh="refreshPodData"
        @notify="(m) => emit('notify', m)"
        @open-global-proxies="emit('open-global-proxies')"
        @open-global-import="emit('open-global-import')"
      />
      <ActivitiesTab
        v-else-if="activeTab === 'activities'"
        :channel-meta="channelMeta"
        :accounts="accounts"
        :config="config"
        @refresh="refreshPodData"
        @notify="(m) => emit('notify', m)"
      />
      <ModelsTab
        v-else-if="activeTab === 'models'"
        :channel-meta="channelMeta"
        :models="models"
        :accounts="accounts"
        @refresh="refreshPodData"
        @notify="(m) => emit('notify', m)"
      />
      <ReportsTab
        v-else-if="activeTab === 'reports'"
        :channel-id="channelMeta.id"
        @notify="(m) => emit('notify', m)"
      />
      <LogsTab
        v-else-if="activeTab === 'logs'"
        :channel-id="channelMeta.id"
        @notify="(m) => emit('notify', m)"
      />
    </div>
  </div>
</template>
