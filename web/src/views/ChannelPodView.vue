<script setup lang="ts">
import { ref, onMounted, computed } from 'vue';
import { apiFetch } from '../api/client';
import { CHANNEL_BRAND, copyToClipboard } from '../utils/clipboard';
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

const podEndpoint = `${window.location.origin}/${props.channelMeta.id}/v1`;
const brand = computed(
  () => CHANNEL_BRAND[props.channelMeta.id] || { icon: 'AI', color: '#60a5fa', bg: 'rgba(59,130,246,0.16)', regionTag: '' }
);
const boundProxyCount = computed(() => accounts.value.filter((a) => a.proxyMode === 'bound').length);
const enabledModelCount = computed(() => models.value.filter((m) => m.enabled).length);
const sampleModel = computed(() => models.value.find((m) => m.enabled)?.modelId || 'deepseek-v4.1-flash');

const curlSnippet = computed(() => {
  return `curl -X POST "${podEndpoint}/chat/completions" \\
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

async function copyText(text: string, label: string) {
  const ok = await copyToClipboard(text);
  emit('notify', ok ? `已复制 ${label}` : '复制失败，请手动选中复制');
}

onMounted(refreshPodData);
</script>

<template>
  <div>
    <div class="card card-hero">
      <div class="card-header" style="margin-bottom: 12px">
        <div class="row" style="gap: 12px; align-items: flex-start">
          <div class="ch-avatar lg" :style="{ background: brand.bg, color: brand.color }">
            {{ brand.icon }}
          </div>
          <div>
            <div class="row">
              <h2 style="font-size: 20px; font-weight: 700">{{ channelMeta.name }}</h2>
              <span class="pill blue">{{ channelMeta.badge }}</span>
              <span class="pill purple">{{ brand.regionTag }}独立舱</span>
              <span v-if="config.autoCheckinEnabled" class="pill green">⏰ 自动签到已开</span>
            </div>
            <p style="color: var(--muted); font-size: 13px; margin-top: 4px; max-width: 780px">
              {{ channelMeta.description }}
            </p>
          </div>
        </div>

        <div class="row">
          <div class="endpoint-chip mono" @click="copyText(podEndpoint, '本专区反代地址')">
            <span style="color: var(--muted)">Base URL:</span>
            <span style="color: #93c5fd">{{ podEndpoint }}</span>
            <span>📋</span>
          </div>
          <div class="endpoint-chip mono" @click="copyText(config.apiKey || '', '专区 API Key')">
            <span style="color: var(--muted)">Key:</span>
            <span style="color: #fbbf24">{{ (config.apiKey || '').slice(0, 12) }}...</span>
            <span>🔑</span>
          </div>
          <button class="btn sm" @click="showSnippetModal = true">⚡ 接入代码</button>
        </div>
      </div>

      <div class="grid-4" style="margin-top: 8px">
        <div class="stat-card" style="padding: 10px 14px">
          <div class="label">本专区账号（启用/总数）</div>
          <div class="value" style="font-size: 18px">
            {{ accounts.filter((a) => a.enabled).length }}
            <span style="font-size: 13px; color: var(--muted)">/ {{ accounts.length }}</span>
          </div>
        </div>
        <div class="stat-card" style="padding: 10px 14px">
          <div class="label">全链路代理绑定覆盖</div>
          <div class="value" style="font-size: 18px; color: #34d399">
            {{ boundProxyCount }}
            <span style="font-size: 12px; color: var(--muted)">号强绑 (共 {{ proxies.length }} 节点)</span>
          </div>
        </div>
        <div class="stat-card" style="padding: 10px 14px">
          <div class="label">本专区已启用模型</div>
          <div class="value" style="font-size: 18px; color: #60a5fa">
            {{ enabledModelCount }}
            <span style="font-size: 13px; color: var(--muted)">/ {{ models.length }}</span>
          </div>
        </div>
        <div class="stat-card" style="padding: 10px 14px">
          <div class="label">默认单号并发 / 定时排程</div>
          <div class="value" style="font-size: 16px; color: #fbbf24">
            {{ config.defaultMaxConcurrency }} 并发
            <span style="font-size: 11px; color: var(--muted)" class="mono">· {{ config.checkinCron }}</span>
          </div>
        </div>
      </div>

      <div class="tabs">
        <button class="tab-btn" :class="{ active: activeTab === 'accounts' }" @click="activeTab = 'accounts'">
          👤 账号与代理绑定 ({{ accounts.length }})
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'activities' }" @click="activeTab = 'activities'">
          🎁 签到与专属活动 ({{ channelMeta.activities.length }})
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'models' }" @click="activeTab = 'models'">
          🤖 本专区模型与测试 ({{ models.length }})
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'proxies' }" @click="activeTab = 'proxies'">
          🛡️ 本专区代理库 ({{ proxies.length }})
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'reports' }" @click="activeTab = 'reports'">
          📊 本专区数据报表
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'logs' }" @click="activeTab = 'logs'">
          📜 请求与活动日志
        </button>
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

    <div v-if="showSnippetModal" class="modal-mask" @click.self="showSnippetModal = false">
      <div class="modal-box">
        <h3 style="margin-bottom: 8px">⚡ {{ channelMeta.name }} 独立反代接入示例</h3>
        <p style="font-size: 12px; color: var(--muted); margin-bottom: 12px">
          调用此入口仅走 <strong>{{ channelMeta.name }}</strong> 自己的账号池与代理，完全不触碰其他 7 个专区。
        </p>
        <div class="code-block">{{ curlSnippet }}</div>
        <div class="row" style="justify-content: flex-end; margin-top: 14px">
          <button class="btn" @click="showSnippetModal = false">关闭</button>
          <button class="btn primary" @click="copyText(curlSnippet, 'cURL 调用命令')">📋 复制命令</button>
        </div>
      </div>
    </div>
  </div>
</template>
