<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { apiFetch } from '../api/client';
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

const podEndpoint = `${window.location.origin}/${props.channelMeta.id}/v1`;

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

function copyText(text: string) {
  navigator.clipboard?.writeText(text);
  emit('notify', `已复制：${text}`);
}

onMounted(refreshPodData);
</script>

<template>
  <div>
    <div class="card">
      <div class="card-header" style="margin-bottom: 6px">
        <div>
          <div class="row">
            <h2 style="font-size: 19px">{{ channelMeta.name }}</h2>
            <span class="pill blue">{{ channelMeta.badge }}</span>
            <span class="pill green">完全物理隔离专区</span>
          </div>
          <p style="color: var(--muted); font-size: 13px; margin-top: 4px">
            {{ channelMeta.description }}
          </p>
        </div>
        <div class="row">
          <span class="pill mono" style="cursor: pointer" @click="copyText(podEndpoint)">
            专区独立反代: {{ podEndpoint }}
          </span>
          <span class="pill amber mono" style="cursor: pointer" @click="copyText(config.apiKey || '')">
            专区 Key (点此复制)
          </span>
        </div>
      </div>

      <div class="tabs" style="margin-bottom: 0; margin-top: 10px">
        <button class="tab-btn" :class="{ active: activeTab === 'accounts' }" @click="activeTab = 'accounts'">
          👤 账号与代理绑定 ({{ accounts.length }})
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'activities' }" @click="activeTab = 'activities'">
          🎁 签到与专属活动 ({{ channelMeta.activities.length }})
        </button>
        <button class="tab-btn" :class="{ active: activeTab === 'models' }" @click="activeTab = 'models'">
          🤖 本专区模型 ({{ models.length }})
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
</template>
