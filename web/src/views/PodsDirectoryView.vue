<script setup lang="ts">
import { ref, computed, createVNode, onMounted, onUnmounted } from 'vue';
import { createVisibility } from '../../overlays/cph-visibility.js';
const { Manager, visible } = createVisibility({ ref, computed, createVNode, onMounted, onUnmounted }, 'pods');
import { getChannelBrand, formatNumber } from '../utils/clipboard';
import Icon from '../components/Icon.vue';

const props = defineProps<{
  channels: any[];
  globalProxyCount: number;
}>();

const emit = defineEmits<{
  (e: 'select-pod', channelId: string): void;
  (e: 'open-proxies'): void;
  (e: 'open-router'): void;
  (e: 'refresh'): void;
}>();

const regionFilter = ref<'all' | 'cn' | 'intl'>('all');
const searchQuery = ref('');

const shown = computed(() => props.channels.filter(ch => visible(ch.meta.id)));
const filteredChannels = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return shown.value.filter((ch) => {
    const r = ch.meta.region;
    if (regionFilter.value === 'cn' && r !== 'cn' && r !== 'global') return false;
    if (regionFilter.value === 'intl' && r !== 'intl') return false;
    if (!q) return true;
    return (
      String(ch.meta.name || '').toLowerCase().includes(q) ||
      String(ch.meta.badge || '').toLowerCase().includes(q) ||
      String(ch.meta.id || '').toLowerCase().includes(q) ||
      String(ch.meta.description || '').toLowerCase().includes(q)
    );
  });
});

const totalAccounts = computed(() =>
  props.channels.reduce((s, c) => s + Number(c.stats?.accountCount || 0), 0)
);
const totalEnabledAccounts = computed(() =>
  props.channels.reduce((s, c) => s + Number(c.stats?.enabledAccountCount || 0), 0)
);
const totalBoundProxies = computed(() =>
  props.channels.reduce((s, c) => s + Number(c.stats?.boundProxyCount || 0), 0)
);
const totalModels = computed(() =>
  props.channels.reduce((s, c) => s + Number(c.stats?.modelCount || 0), 0)
);
const cnCount = computed(
  () => shown.value.filter((c) => c.meta.region === 'cn' || c.meta.region === 'global').length
);
const intlCount = computed(() => shown.value.filter((c) => c.meta.region === 'intl').length);
</script>

<template>
  <div style="--pod-accent: #1d4ed8; --pod-tint: #eff6ff">
    <header class="page-header" style="padding-bottom: 16px">
      <div class="page-header-inner">
        <div class="page-header-top">
          <div class="page-identity">
            <div
              class="ch-badge lg"
              style="background: #dbeafe; color: #1d4ed8; border-color: #bfdbfe"
            >
              <Icon name="grid" :size="18" />
            </div>
            <div style="min-width: 0; flex: 1">
              <div class="page-title-row">
                <h1 class="page-title">反代专区</h1>
                <span class="pill blue tabular">{{ channels.length }} 个独立分舱</span>
                <span class="pill green">零活动聚合 · 共享代理池</span>
              </div>
              <p class="page-desc">
                点击任意专区卡片进入该客户端完全独立的账号、签到、专属活动、模型实测与报表工作台；代理与路由在左侧全局导航统一维护。
              </p>
            </div>
          </div>

          <div class="header-actions">
            <button type="button" class="btn sm" style="height: 32px" @click="emit('open-proxies')">
              <Icon name="shield" :size="14" />
              代理池 ({{ globalProxyCount }})
            </button>
            <button type="button" class="btn sm" style="height: 32px" @click="emit('open-router')">
              <Icon name="route" :size="14" />
              全局路由 /v1
            </button>
            <button type="button" class="btn sm" style="height: 32px" @click="emit('refresh')">
              <Icon name="refresh" :size="14" />
              刷新
            </button>
          </div>
        </div>
      </div>
    </header>

    <div class="workspace-body">
      <!-- Compact Top Summary Strip -->
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">
            <span>全部活跃账号</span>
            <span class="pill">启用 / 总数</span>
          </div>
          <div class="kpi-value">
            <span>{{ totalEnabledAccounts }}</span>
            <span class="kpi-sub">/ {{ totalAccounts }} 个账号</span>
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">
            <span>全局代理池覆盖</span>
            <button
              type="button"
              class="pill green"
              style="cursor: pointer"
              @click="emit('open-proxies')"
            >
              管理 {{ globalProxyCount }} 节点 →
            </button>
          </div>
          <div class="kpi-value">
            <span class="text-emerald">{{ totalBoundProxies }}</span>
            <span class="kpi-sub">个账号强绑出口</span>
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">
            <span>独立反代模型总量</span>
            <span class="pill blue">{{ channels.length }} 舱合计</span>
          </div>
          <div class="kpi-value">
            <span class="text-accent">{{ totalModels }}</span>
            <span class="kpi-sub">个已启用模型</span>
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">
            <span>独立反代专区</span>
            <span class="pill purple">物理隔离</span>
          </div>
          <div class="kpi-value">
            <span>{{ channels.length }}</span>
            <span class="kpi-sub">国内 {{ cnCount }} · 国际 {{ intlCount }}</span>
          </div>
        </div>
      </div>

      <!-- Filter Bar -->
      <div
        class="row"
        style="justify-content: space-between; margin-bottom: 14px; gap: 10px; flex-wrap: wrap"
      >
        <div class="segmented" role="tablist" aria-label="区域筛选">
          <button
            type="button"
            class="seg-btn"
            :class="{ active: regionFilter === 'all' }"
            @click="regionFilter = 'all'"
          >
            <span>全部专区</span>
            <span class="seg-count">{{ shown.length }}</span>
          </button>
          <button
            type="button"
            class="seg-btn"
            :class="{ active: regionFilter === 'cn' }"
            @click="regionFilter = 'cn'"
          >
            <span>国内 / 通用</span>
            <span class="seg-count">{{ cnCount }}</span>
          </button>
          <button
            type="button"
            class="seg-btn"
            :class="{ active: regionFilter === 'intl' }"
            @click="regionFilter = 'intl'"
          >
            <span>国际版</span>
            <span class="seg-count">{{ intlCount }}</span>
          </button>
        </div>

        <Manager :items="channels.map(ch => ({ id: ch.meta.id, name: ch.meta.name }))" />
        <div class="search-box">
          <Icon name="search" :size="14" class="search-icon" />
          <input v-model="searchQuery" class="input" placeholder="筛选反代项目或域名..." />
        </div>
      </div>

      <!-- Compact 4x2 Square Tile Grid -->
      <div class="pod-grid">
        <button
          v-for="ch in filteredChannels"
          :key="ch.meta.id"
          type="button"
          class="pod-tile"
          :style="{ '--tile-accent': getChannelBrand(ch.meta.id).color }"
          @click="emit('select-pod', ch.meta.id)"
        >
          <div class="pod-tile-head">
            <div class="pod-tile-id">
              <div
                class="ch-badge"
                style="width: 34px; height: 34px; font-size: 12px"
                :style="{
                  background: getChannelBrand(ch.meta.id).bg,
                  color: getChannelBrand(ch.meta.id).color,
                  borderColor: getChannelBrand(ch.meta.id).border,
                }"
              >
                {{ getChannelBrand(ch.meta.id).icon }}
              </div>
              <div style="min-width: 0">
                <div class="pod-tile-name">{{ ch.meta.name }}</div>
                <div class="pod-tile-domain mono">{{ ch.meta.badge }}</div>
              </div>
            </div>
            <span
              class="pill"
              :style="{
                background: getChannelBrand(ch.meta.id).bg,
                color: getChannelBrand(ch.meta.id).color,
                borderColor: getChannelBrand(ch.meta.id).border,
              }"
            >
              {{ getChannelBrand(ch.meta.id).regionTag }}
            </span>
          </div>

          <div class="pod-tile-desc">{{ ch.meta.description }}</div>

          <div class="pod-tile-metrics">
            <div class="pod-metric">
              <span class="pod-metric-k">启用账号</span>
              <span class="pod-metric-v">
                {{ ch.stats.enabledAccountCount }}
                <span style="font-size: 11px; font-weight: 500; color: var(--muted)">
                  /{{ ch.stats.accountCount }}
                </span>
              </span>
            </div>
            <div class="pod-metric">
              <span class="pod-metric-k">可用模型</span>
              <span class="pod-metric-v">{{ ch.stats.modelCount }}</span>
            </div>
            <div class="pod-metric">
              <span class="pod-metric-k">专属活动</span>
              <span class="pod-metric-v">{{ ch.meta.activities.length }} 项</span>
            </div>
          </div>

          <div class="pod-tile-foot">
            <span
              v-if="ch.stats.totalRemainCredits != null"
              class="text-emerald mono tabular"
              style="font-weight: 700"
              :title="`已探测 ${ch.stats.probedAccountCount}/${ch.stats.accountCount} 个账号剩余积分`"
            >
              余 {{ formatNumber(ch.stats.totalRemainCredits) }} 积分
            </span>
            <span v-else-if="ch.config?.autoCheckinEnabled" class="text-emerald" style="font-weight: 600">
              <Icon name="clock" :size="11" /> 自动签到 {{ ch.config.checkinCron }}
            </span>
            <span v-else class="text-muted">
              代理强绑 {{ ch.stats.boundProxyCount || 0 }} 号
            </span>
            <span class="pod-tile-enter">
              进入 <Icon name="arrow-right" :size="12" />
            </span>
          </div>
        </button>
      </div>
    </div>
  </div>
</template>
