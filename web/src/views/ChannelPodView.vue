<script setup lang="ts">
import { ref, onMounted, computed } from 'vue';
import { apiFetch } from '../api/client';
import { getChannelBrand, copyToClipboard } from '../utils/clipboard';
import Icon from '../components/Icon.vue';
import AccountsTab from '../components/AccountsTab.vue';
import ActivitiesTab from '../components/ActivitiesTab.vue';
import ModelsTab from '../components/ModelsTab.vue';
import ProxiesTab from '../components/ProxiesTab.vue';
import ReportsTab from '../components/ReportsTab.vue';
import LogsTab from '../components/LogsTab.vue';

const props = defineProps<{ channelMeta: any; initialConfig: any }>();
const emit = defineEmits<{
  (e: 'notify', msg: string): void;
  (e: 'refresh-sidebar'): void;
}>();

const activeTab = ref<'accounts' | 'activities' | 'models' | 'proxies' | 'reports' | 'logs'>('accounts');
const config = ref<any>({ ...props.initialConfig });
const accounts = ref<any[]>([]);
const proxies = ref<any[]>([]);
const models = ref<any[]>([]);
const showSnippetModal = ref(false);
const copiedKey = ref<'' | 'endpoint' | 'apiKey'>('');

const origin = typeof window !== 'undefined' ? window.location.origin : '';
const podPath = computed(() => `/${props.channelMeta.id}/v1`);
const podEndpoint = computed(() => `${origin}${podPath.value}`);
const brand = computed(() => getChannelBrand(props.channelMeta.id));
const enabledAccountCount = computed(() => accounts.value.filter((a) => a.enabled).length);
const boundProxyCount = computed(() => accounts.value.filter((a) => a.proxyMode === 'bound').length);
const enabledModelCount = computed(() => models.value.filter((m) => m.enabled).length);
const sampleModel = computed(() => models.value.find((m) => m.enabled)?.modelId || 'deepseek-v4.1-flash');

const curlSnippet = computed(() => {
  return `curl -X POST "${podEndpoint.value}/chat/completions" \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${config.value.apiKey || 'sk-your-key'}" \\
  -d '{
    "model": "${sampleModel.value}",
    "stream": true,
    "messages": [{"role": "user", "content": "你好，测试连通性"}]
  }'`;
});

async function refreshPodData() {
  try {
    const [accRes, pxRes, modRes, cfgRes] = await Promise.all([
      apiFetch(`/api/channels/${props.channelMeta.id}/accounts`),
      apiFetch(`/api/channels/${props.channelMeta.id}/proxies`),
      apiFetch(`/api/channels/${props.channelMeta.id}/models`),
      apiFetch(`/api/channels/${props.channelMeta.id}`),
    ]);
    accounts.value = accRes.accounts || [];
    proxies.value = pxRes.proxies || [];
    models.value = modRes.models || [];
    config.value = cfgRes.config || config.value;
    emit('refresh-sidebar');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function copyField(text: string, label: string, tag?: 'endpoint' | 'apiKey') {
  const ok = await copyToClipboard(text);
  emit('notify', ok ? `已复制 ${label}` : '复制失败，请手动选中复制');
  if (ok && tag) {
    copiedKey.value = tag;
    setTimeout(() => {
      if (copiedKey.value === tag) copiedKey.value = '';
    }, 1800);
  }
}

onMounted(refreshPodData);
</script>

<template>
  <div :style="{ '--pod-accent': brand.color, '--pod-tint': brand.bg }">
    <!-- Sticky flush white workspace header -->
    <header class="page-header">
      <div class="page-header-inner">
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
              :class="{ copied: copiedKey === 'endpoint' }"
              :title="`点击复制完整入口：${podEndpoint}`"
              @click="copyField(podEndpoint, '本专区反代地址', 'endpoint')"
            >
              <span class="ep-label">Base URL</span>
              <span class="ep-val">{{ podPath }}</span>
              <Icon :name="copiedKey === 'endpoint' ? 'check' : 'copy'" :size="13" />
            </button>

            <button
              type="button"
              class="endpoint-pill mono"
              :class="{ copied: copiedKey === 'apiKey' }"
              title="点击复制本专区 API Key"
              @click="copyField(config.apiKey || '', '本专区 API Key', 'apiKey')"
            >
              <Icon name="key" :size="13" />
              <span class="ep-val">{{ (config.apiKey || '').slice(0, 12) }}...</span>
              <Icon :name="copiedKey === 'apiKey' ? 'check' : 'copy'" :size="13" />
            </button>

            <button type="button" class="btn sm" style="height: 32px" @click="showSnippetModal = true">
              <Icon name="code" :size="14" />
              接入示例
            </button>
          </div>
        </div>

        <nav class="tabs-bar" aria-label="专区功能导航">
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'accounts' }"
            @click="activeTab = 'accounts'"
          >
            <Icon name="users" :size="14" />
            <span>账号与代理</span>
            <span class="tab-count">{{ accounts.length }}</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'activities' }"
            @click="activeTab = 'activities'"
          >
            <Icon name="gift" :size="14" />
            <span>签到与活动</span>
            <span class="tab-count">{{ channelMeta.activities.length }}</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'models' }"
            @click="activeTab = 'models'"
          >
            <Icon name="cpu" :size="14" />
            <span>模型与实测</span>
            <span class="tab-count">{{ models.length }}</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'proxies' }"
            @click="activeTab = 'proxies'"
          >
            <Icon name="shield" :size="14" />
            <span>代理节点库</span>
            <span class="tab-count">{{ proxies.length }}</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'reports' }"
            @click="activeTab = 'reports'"
          >
            <Icon name="chart" :size="14" />
            <span>数据报表</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'logs' }"
            @click="activeTab = 'logs'"
          >
            <Icon name="log" :size="14" />
            <span>运行日志</span>
          </button>
        </nav>
      </div>
    </header>

    <!-- Main canvas body -->
    <div class="workspace-body">
      <div v-if="activeTab !== 'reports'" class="kpi-grid">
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
            <span>全链路代理覆盖</span>
            <span class="pill green">socks5h</span>
          </div>
          <div class="kpi-value">
            <span class="text-emerald">{{ boundProxyCount }}</span>
            <span class="kpi-sub">号已强绑 · 库内 {{ proxies.length }} 节点</span>
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">
            <span>可用模型目录</span>
            <span class="pill blue">独立反代</span>
          </div>
          <div class="kpi-value">
            <span class="text-accent">{{ enabledModelCount }}</span>
            <span class="kpi-sub">/ {{ models.length }} 个已启用</span>
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">
            <span>并发与签到</span>
            <span class="pill amber">北京时间</span>
          </div>
          <div class="kpi-value" style="font-size: 18px">
            <span>{{ config.defaultMaxConcurrency }} 并发</span>
            <span class="kpi-sub mono">{{ config.checkinCron }}</span>
          </div>
        </div>
      </div>

      <AccountsTab
        v-if="activeTab === 'accounts'"
        :channel-meta="channelMeta"
        :accounts="accounts"
        :proxies="proxies"
        @refresh="refreshPodData"
        @notify="(m) => emit('notify', m)"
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
        :channel-api-key="config.apiKey || ''"
        @refresh="refreshPodData"
        @notify="(m) => emit('notify', m)"
      />
      <ProxiesTab
        v-else-if="activeTab === 'proxies'"
        :channel-meta="channelMeta"
        :proxies="proxies"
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

    <div v-if="showSnippetModal" class="modal-mask" @click.self="showSnippetModal = false">
      <div class="modal-box">
        <div class="modal-header">
          <div class="modal-title">{{ channelMeta.name }} 独立反代接入示例</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showSnippetModal = false">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <p style="font-size: 13px; color: var(--muted); margin-bottom: 12px">
          此入口仅调度 <strong>{{ channelMeta.name }}</strong> 本专区账号与代理，与其余 7 个专区完全隔离。
        </p>
        <div class="code-block">{{ curlSnippet }}</div>
        <div class="row" style="justify-content: flex-end; margin-top: 16px">
          <button class="btn" @click="showSnippetModal = false">关闭</button>
          <button class="btn primary" @click="copyField(curlSnippet, 'cURL 调用命令')">
            <Icon name="copy" :size="14" />
            复制命令
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
