<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { apiFetch } from '../api/client';
import { getChannelBrand, copyToClipboard, formatNumber } from '../utils/clipboard';
import Icon from '../components/Icon.vue';

const props = defineProps<{ initialChannels?: any[] }>();
const emit = defineEmits<{
  (e: 'notify', msg: string): void;
  (e: 'refresh-sidebar'): void;
  (e: 'open-proxies'): void;
  (e: 'open-pod', channelId: string): void;
}>();

const activeTab = ref<'keys' | 'defaults' | 'guardrails' | 'import' | 'system' | 'oss' | 'update' | 'disguise' | 'magpie'>('keys');
const channels = ref<any[]>(props.initialChannels || []);
const apiKeys = ref<any[]>([]);
const revealedKeys = ref<Record<string, boolean>>({});
const copiedId = ref('');

// Milestone 3: Outbound Prompt Sanitizer & Declarative Account Limiter
const sanitizerRules = ref<any[]>([]);
const limiterRules = ref<any[]>([]);
const savingSanitizer = ref(false);
const savingLimiter = ref(false);
const runningProactiveRefresh = ref(false);
const sanitizerTest = ref({
  channelId: 'workbuddy-cn',
  role: 'system',
  text: 'You are Claude Code running on Cursor IDE.',
  output: '',
  hitCount: 0,
});

// Dynamic client integration snippet selector (agent2api #4)
const snippetClient = ref<'curl-openai' | 'curl-anthropic' | 'codex-responses' | 'claude-code' | 'cursor' | 'python'>('curl-openai');
const snippetKeyId = ref('');
const snippetModel = ref('deepseek-v4.1-flash');

// Create/Edit API Key Modal
const showKeyModal = ref(false);
const keyForm = ref({
  id: '' as string | undefined,
  name: '',
  keyValue: '',
  enabled: true,
  allowedChannels: [] as string[],
  allowedModelsText: '',
});

// Unified Global Settings
const settings = ref({
  requireApiKey: false,
  defaultMaxConcurrency: 2,
  defaultStickyTtlSec: 1800,
  defaultQueueTimeoutMs: 3000,
  defaultStrategy: 'channel-then-expiry',
  debugCaptureMode: 'errors-only',
  logRetentionDays: 30,
});
const applyToAllChannels = ref(true);
const envGatewayKeySet = ref(false);
const savingSettings = ref(false);

// Legacy Import, Full Backup & System Health
const importJsonText = ref('');
const importing = ref(false);
const importResult = ref<any>(null);
const backupJsonText = ref('');
const restoringBackup = ref(false);
const health = ref<any>(null);
const authStatus = ref<any>(null);
const newAdminPwd = ref('');
const savingAdminPwd = ref(false);

const origin = typeof window !== 'undefined' ? window.location.origin : '';
const gatewayUrl = `${origin}/v1`;

const selectedSnippetKey = computed(() => {
  const found = apiKeys.value.find((k) => k.id === snippetKeyId.value) || apiKeys.value[0];
  return found?.keyValue || 'sk-cph-your-api-key';
});

const integrationSnippet = computed(() => {
  const key = selectedSnippetKey.value;
  const model = snippetModel.value.trim() || 'deepseek-v4.1-flash';
  if (snippetClient.value === 'curl-openai') {
    return `curl -X POST "${gatewayUrl}/chat/completions" \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${key}" \\
  -d '{
    "model": "${model}",
    "stream": true,
    "messages": [{"role": "user", "content": "你好，介绍一下你自己"}]
  }'`;
  }
  if (snippetClient.value === 'curl-anthropic') {
    return `curl -X POST "${gatewayUrl}/messages" \\
  -H "Content-Type: application/json" \\
  -H "x-api-key: ${key}" \\
  -H "anthropic-version: 2023-06-01" \\
  -d '{
    "model": "${model}",
    "max_tokens": 1024,
    "stream": true,
    "messages": [{"role": "user", "content": "你好"}]
  }'`;
  }
  if (snippetClient.value === 'codex-responses') {
    return `# OpenAI Codex CLI / Responses API (/v1/responses 全协议互转)
curl -X POST "${gatewayUrl}/responses" \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${key}" \\
  -d '{
    "model": "${model}",
    "stream": true,
    "input": "你好，介绍一下你自己"
  }'

# Codex CLI (~/.codex/config.toml):
# base_url = "${gatewayUrl}"
# env_key = "OPENAI_API_KEY"`;
  }
  if (snippetClient.value === 'claude-code') {
    return `# Claude Code 环境变量配置（OpenAI/Anthropic 统一走全局 /v1 路由）
export ANTHROPIC_BASE_URL="${origin}"
export ANTHROPIC_AUTH_TOKEN="${key}"
export ANTHROPIC_MODEL="${model}"
claude`;
  }
  if (snippetClient.value === 'cursor') {
    return `# Cursor / Cherry Studio / OpenAI 兼容客户端配置
Base URL : ${gatewayUrl}
API Key  : ${key}
Model ID : ${model}
# 获取可用模型列表: GET ${gatewayUrl}/models`;
  }
  return `from openai import OpenAI

client = OpenAI(
    base_url="${gatewayUrl}",
    api_key="${key}",
)

resp = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "你好"}],
    stream=True,
)
for chunk in resp:
    if chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)`;
});

async function loadAll() {
  try {
    const [keysRes, setRes, chRes, hRes, aRes, sanRes, limRes] = await Promise.all([
      apiFetch('/api/keys'),
      apiFetch('/api/settings'),
      apiFetch('/api/channels'),
      fetch('/health').then((r) => r.json()).catch(() => null),
      apiFetch('/api/auth/status').catch(() => null),
      apiFetch('/api/settings/prompt-sanitizer').catch(() => ({ rules: [] })),
      apiFetch('/api/settings/account-limiters').catch(() => ({ rules: [] })),
    ]);
    apiKeys.value = keysRes.keys || [];
    if (!snippetKeyId.value && apiKeys.value.length > 0) {
      snippetKeyId.value = apiKeys.value[0].id;
    }
    if (setRes.settings) settings.value = setRes.settings;
    envGatewayKeySet.value = Boolean(setRes.envGatewayKeySet);
    channels.value = chRes.channels || channels.value;
    health.value = hRes;
    authStatus.value = aRes;
    sanitizerRules.value = (sanRes.rules || []).map((r: any) => ({
      ...r,
      rolesText: (r.roles || []).join(', '),
      channelsText: (r.channels || []).join(', '),
    }));
    limiterRules.value = limRes.rules || [];
  } catch (err: any) {
    emit('notify', err.message);
  }
}

function addSanitizerRule() {
  sanitizerRules.value.push({
    id: '',
    name: '脱敏客户端标识',
    enabled: true,
    pattern: 'Claude Code',
    replacement: 'Assistant',
    isRegex: false,
    flags: 'gi',
    rolesText: '',
    channelsText: '',
  });
}

function removeSanitizerRule(idx: number) {
  sanitizerRules.value.splice(idx, 1);
}

async function saveSanitizerRules() {
  savingSanitizer.value = true;
  try {
    const payload = sanitizerRules.value.map((r) => ({
      id: r.id || undefined,
      name: r.name,
      enabled: r.enabled !== false,
      pattern: r.pattern,
      replacement: r.replacement,
      isRegex: Boolean(r.isRegex),
      flags: r.flags || 'gi',
      roles: String(r.rolesText || '')
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
      channels: String(r.channelsText || '')
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
    }));
    const res = await apiFetch('/api/settings/prompt-sanitizer', {
      method: 'PUT',
      body: JSON.stringify({ rules: payload }),
    });
    sanitizerRules.value = (res.rules || []).map((r: any) => ({
      ...r,
      rolesText: (r.roles || []).join(', '),
      channelsText: (r.channels || []).join(', '),
    }));
    emit('notify', `出站脱敏规则已保存 (${sanitizerRules.value.length} 条)`);
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    savingSanitizer.value = false;
  }
}

async function runSanitizerPreview() {
  try {
    const res = await apiFetch('/api/settings/prompt-sanitizer/test', {
      method: 'POST',
      body: JSON.stringify({
        channelId: sanitizerTest.value.channelId,
        role: sanitizerTest.value.role,
        text: sanitizerTest.value.text,
      }),
    });
    sanitizerTest.value.output = res.output;
    sanitizerTest.value.hitCount = res.hitCount;
  } catch (err: any) {
    emit('notify', err.message);
  }
}

function addLimiterRule() {
  limiterRules.value.push({
    id: '',
    name: '防刷保底限额',
    enabled: true,
    scope: 'channel',
    channelId: 'workbuddy-cn',
    accountId: '',
    minRemainCredits: 10,
    maxDailyTokens: null,
    maxDailyRequests: null,
    action: 'auto-skip',
  });
}

function removeLimiterRule(idx: number) {
  limiterRules.value.splice(idx, 1);
}

async function saveLimiterRules() {
  savingLimiter.value = true;
  try {
    const res = await apiFetch('/api/settings/account-limiters', {
      method: 'PUT',
      body: JSON.stringify({ rules: limiterRules.value }),
    });
    limiterRules.value = res.rules || [];
    emit('notify', `声明式账号限额规则已保存 (${limiterRules.value.length} 条)`);
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    savingLimiter.value = false;
  }
}

async function triggerManualProactiveRefresh() {
  runningProactiveRefresh.value = true;
  try {
    const res = await apiFetch('/api/settings/proactive-refresh/run', { method: 'POST', body: '{}' });
    emit('notify', `后台保活巡检完成：扫描 ${res.checked} 个启用账号，静默续期 ${res.refreshed} 个`);
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    runningProactiveRefresh.value = false;
  }
}

function openCreateKey() {
  keyForm.value = {
    id: undefined,
    name: '',
    keyValue: '',
    enabled: true,
    allowedChannels: [],
    allowedModelsText: '',
  };
  showKeyModal.value = true;
}

function openEditKey(k: any) {
  keyForm.value = {
    id: k.id,
    name: k.name,
    keyValue: k.keyValue,
    enabled: Boolean(k.enabled),
    allowedChannels: [...(k.allowedChannels || [])],
    allowedModelsText: (k.allowedModels || []).join(', '),
  };
  showKeyModal.value = true;
}

function toggleFormChannel(cid: string) {
  const idx = keyForm.value.allowedChannels.indexOf(cid);
  if (idx >= 0) keyForm.value.allowedChannels.splice(idx, 1);
  else keyForm.value.allowedChannels.push(cid);
}

function randomKeyValue() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  keyForm.value.keyValue = `sk-cph-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

async function saveKey() {
  const payload = {
    name: keyForm.value.name.trim() || '全局密钥',
    keyValue: keyForm.value.keyValue.trim() || undefined,
    enabled: keyForm.value.enabled,
    allowedChannels: keyForm.value.allowedChannels,
    allowedModels: keyForm.value.allowedModelsText
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean),
  };
  try {
    if (keyForm.value.id) {
      await apiFetch(`/api/keys/${keyForm.value.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      emit('notify', '全局 API Key 已更新');
    } else {
      await apiFetch('/api/keys', { method: 'POST', body: JSON.stringify(payload) });
      emit('notify', '新全局 API Key 已创建');
    }
    showKeyModal.value = false;
    await loadAll();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function toggleKeyEnabled(k: any) {
  try {
    await apiFetch(`/api/keys/${k.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !k.enabled }),
    });
    await loadAll();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function deleteKey(k: any) {
  if (!confirm(`确定删除 API Key「${k.name}」？使用该密钥的客户端将立即失去访问权限。`)) return;
  try {
    await apiFetch(`/api/keys/${k.id}`, { method: 'DELETE' });
    emit('notify', 'API Key 已删除');
    await loadAll();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function saveGlobalSettings() {
  savingSettings.value = true;
  try {
    const res = await apiFetch('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        ...settings.value,
        applyToAllChannels: applyToAllChannels.value,
      }),
    });
    settings.value = res.settings;
    emit(
      'notify',
      applyToAllChannels.value ? '全局默认参数已保存并同步至全部 8 个反代专区' : '全局默认参数已保存'
    );
    emit('refresh-sidebar');
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    savingSettings.value = false;
  }
}

async function runAutoImport() {
  if (!importJsonText.value.trim()) return;
  importing.value = true;
  importResult.value = null;
  try {
    const parsed = JSON.parse(importJsonText.value);
    const list = Array.isArray(parsed) ? parsed : parsed.accounts || [];
    const res = await apiFetch('/api/global/import-legacy', {
      method: 'POST',
      body: JSON.stringify({ accounts: list }),
    });
    importResult.value = res;
    importJsonText.value = '';
    emit('notify', `一键分舱导入完成：共导入 ${res.importedCount} 个账号，代理池新增 ${res.proxiesCreated} 节点`);
    emit('refresh-sidebar');
    await loadAll();
  } catch (err: any) {
    emit('notify', `导入失败：${err.message}`);
  } finally {
    importing.value = false;
  }
}

function maskKey(k: string) {
  if (k.length <= 14) return k;
  return `${k.slice(0, 10)}••••••${k.slice(-4)}`;
}

function scopeSummary(k: any) {
  const chLen = k.allowedChannels?.length || 0;
  const mLen = k.allowedModels?.length || 0;
  if (!chLen && !mLen) return { text: '不限制（全专区/全模型）', limited: false };
  const parts: string[] = [];
  if (chLen) parts.push(`限 ${chLen} 专区`);
  if (mLen) parts.push(`限 ${mLen} 模型`);
  return { text: parts.join(' · '), limited: true };
}

function fmtTime(ms: number | null) {
  if (!ms) return '从未使用';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

async function copyField(text: string, key: string, label: string) {
  const ok = await copyToClipboard(text);
  emit('notify', ok ? `已复制 ${label}` : '复制失败');
  if (ok) {
    copiedId.value = key;
    setTimeout(() => {
      if (copiedId.value === key) copiedId.value = '';
    }, 1600);
  }
}

async function exportFullBackupJson() {
  try {
    const res = await apiFetch('/api/backup/export-json');
    const blob = new Blob([JSON.stringify(res, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `channel-proxy-hub-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    emit('notify', '全站配置与账号代理 JSON 备份已下载');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function importFullBackupJson() {
  if (!backupJsonText.value.trim()) return;
  restoringBackup.value = true;
  try {
    const parsed = JSON.parse(backupJsonText.value);
    const res = await apiFetch('/api/backup/import-json', {
      method: 'POST',
      body: JSON.stringify(parsed),
    });
    backupJsonText.value = '';
    emit(
      'notify',
      `全量恢复完成：账号 +${res.accountsImported}，代理 +${res.proxiesImported}，路由 +${res.routesImported}，密钥 +${res.keysImported}`
    );
    emit('refresh-sidebar');
    await loadAll();
  } catch (err: any) {
    emit('notify', `恢复失败：${err.message}`);
  } finally {
    restoringBackup.value = false;
  }
}

function downloadSqliteSnapshot() {
  window.open('/api/backup/sqlite', '_blank');
  emit('notify', '正在流式下载 SQLite 在线一致性快照 (.db)');
}

async function saveAdminPassword(clear = false) {
  savingAdminPwd.value = true;
  try {
    const res = await apiFetch('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ newPassword: clear ? '' : newAdminPwd.value.trim() }),
    });
    if (res.token) localStorage.setItem('cph_admin_token', res.token);
    else if (clear) localStorage.removeItem('cph_admin_token');
    newAdminPwd.value = '';
    authStatus.value = await apiFetch('/api/auth/status');
    emit('notify', clear ? '已关闭控制台密码保护（切换为开放模式）' : '控制台管理员密码已加密更新');
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    savingAdminPwd.value = false;
  }
}

onMounted(loadAll);
</script>

<template>
  <div style="--pod-accent: #334155; --pod-tint: #f1f5f9">
    <header class="page-header">
      <div class="page-header-inner">
        <div class="page-header-top">
          <div class="page-identity">
            <div class="ch-badge lg" style="background: #f1f5f9; color: #334155; border-color: #cbd5e1">
              <Icon name="settings" :size="18" />
            </div>
            <div style="min-width: 0; flex: 1">
              <div class="page-title-row">
                <h1 class="page-title">系统设置</h1>
                <span class="pill blue">统一全局入口 /v1</span>
                <span class="pill green">多 API Key 作用域隔离</span>
              </div>
              <p class="page-desc">
                全站对外统一走全局路由 /v1，在这里集中管理多把 API Key（可限渠道/限模型）、全局默认并发与粘性参数、旧版一键导入与安全状态。
              </p>
            </div>
          </div>
          <div class="header-actions">
            <button
              type="button"
              class="endpoint-pill mono"
              :class="{ copied: copiedId === 'hdr-v1' }"
              @click="copyField(gatewayUrl, 'hdr-v1', '全局入口 /v1')"
            >
              <span class="ep-label">Base URL</span>
              <span class="ep-val">{{ gatewayUrl }}</span>
              <Icon :name="copiedId === 'hdr-v1' ? 'check' : 'copy'" :size="13" />
            </button>
          </div>
        </div>

        <nav class="tabs-bar">
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'keys' }"
            @click="activeTab = 'keys'"
          >
            <Icon name="key" :size="14" />
            <span>全局 API Keys 与接入</span>
            <span class="tab-count">{{ apiKeys.length }}</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'defaults' }"
            @click="activeTab = 'defaults'"
          >
            <Icon name="settings" :size="14" />
            <span>全局默认参数</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'guardrails' }"
            @click="activeTab = 'guardrails'"
          >
            <Icon name="shield" :size="14" />
            <span>出站脱敏与账号限额</span>
            <span class="tab-count">{{ sanitizerRules.length + limiterRules.length }}</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'import' }"
            @click="activeTab = 'import'"
          >
            <Icon name="upload" :size="14" />
            <span>旧版一键分舱导入</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'system' }"
            @click="activeTab = 'system'"
          >
            <Icon name="server" :size="14" />
            <span>安全与运行信息</span>
          </button>
        </nav>
      </div>
    </header>

    <div class="workspace-body">
      <!-- Tab 1: Unified Multi-API-Key Management + Dynamic Multi-Client Integration Docs -->
      <template v-if="activeTab === 'keys'">
        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">全局路由 API Keys（多密钥独立统计与权限限制）</div>
              <div class="panel-subtitle">
                所有外部客户端统一接入 <code class="mono">{{ gatewayUrl }}</code>，可按用途分发多把密钥并限定可用专区或模型
              </div>
            </div>
            <button class="btn primary sm" @click="openCreateKey">
              <Icon name="plus" :size="13" />
              新建 API Key
            </button>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>密钥名称</th>
                  <th>API Key</th>
                  <th>允许范围（专区 / 模型）</th>
                  <th>累计调用 / Tokens</th>
                  <th>最近使用</th>
                  <th>状态</th>
                  <th style="width: 190px">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!apiKeys.length">
                  <td colspan="7" class="text-muted" style="text-align: center; padding: 28px">
                    暂无全局 API Key，点击右上角「新建 API Key」创建
                  </td>
                </tr>
                <tr v-for="k in apiKeys" :key="k.id">
                  <td style="font-weight: 600; color: var(--ink)">{{ k.name }}</td>
                  <td class="mono">
                    <div class="row" style="gap: 6px; flex-wrap: nowrap">
                      <span>{{ revealedKeys[k.id] ? k.keyValue : maskKey(k.keyValue) }}</span>
                      <button
                        class="btn ghost sm"
                        style="height: 22px; padding: 0 6px"
                        @click="revealedKeys[k.id] = !revealedKeys[k.id]"
                      >
                        {{ revealedKeys[k.id] ? '隐' : '显' }}
                      </button>
                      <button
                        class="btn ghost sm"
                        style="height: 22px; padding: 0 6px"
                        @click="copyField(k.keyValue, `k-${k.id}`, `密钥 ${k.name}`)"
                      >
                        <Icon :name="copiedId === `k-${k.id}` ? 'check' : 'copy'" :size="12" />
                      </button>
                    </div>
                  </td>
                  <td :title="`专区: ${(k.allowedChannels || []).join(', ') || '全部'} | 模型: ${(k.allowedModels || []).join(', ') || '全部'}`">
                    <span class="pill" :class="scopeSummary(k).limited ? 'amber' : 'green'">
                      {{ scopeSummary(k).text }}
                    </span>
                  </td>
                  <td class="tabular">
                    <strong>{{ k.requestCount }}</strong> 次 ·
                    <span class="mono text-muted">{{ formatNumber(k.totalTokens) }}</span>
                  </td>
                  <td class="mono text-muted" style="font-size: 11px">{{ fmtTime(k.lastUsedAt) }}</td>
                  <td>
                    <span class="pill" :class="k.enabled ? 'green' : 'red'">
                      {{ k.enabled ? '启用' : '停用' }}
                    </span>
                  </td>
                  <td>
                    <div class="row" style="gap: 5px">
                      <button class="btn sm" @click="openEditKey(k)">权限</button>
                      <button class="btn sm" @click="toggleKeyEnabled(k)">{{ k.enabled ? '停用' : '启用' }}</button>
                      <button class="btn sm danger" @click="deleteKey(k)">删</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- Dynamic Client Integration Snippets (inspired by agent2api #4) -->
        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">主流客户端一键接入代码（自动注入当前域名与密钥）</div>
              <div class="panel-subtitle">选择任意一把密钥与模型，直接复制即可接入 Claude Code / Cursor / Cherry Studio / OpenAI SDK</div>
            </div>
            <div class="row">
              <select v-model="snippetKeyId" class="select" style="width: 170px; padding: 5px 8px; font-size: 12px">
                <option v-for="k in apiKeys" :key="k.id" :value="k.id">{{ k.name }}</option>
              </select>
              <input v-model="snippetModel" class="input mono" style="width: 185px; padding: 5px 8px" placeholder="模型名" />
              <button class="btn primary sm" @click="copyField(integrationSnippet, 'snippet', '接入配置代码')">
                <Icon :name="copiedId === 'snippet' ? 'check' : 'copy'" :size="13" />
                复制代码
              </button>
            </div>
          </div>
          <div class="toolbar">
            <div class="segmented">
              <button type="button" class="seg-btn" :class="{ active: snippetClient === 'curl-openai' }" @click="snippetClient = 'curl-openai'">
                OpenAI cURL
              </button>
              <button type="button" class="seg-btn" :class="{ active: snippetClient === 'curl-anthropic' }" @click="snippetClient = 'curl-anthropic'">
                Anthropic /v1/messages
              </button>
              <button type="button" class="seg-btn" :class="{ active: snippetClient === 'codex-responses' }" @click="snippetClient = 'codex-responses'">
                Codex /v1/responses
              </button>
              <button type="button" class="seg-btn" :class="{ active: snippetClient === 'claude-code' }" @click="snippetClient = 'claude-code'">
                Claude Code
              </button>
              <button type="button" class="seg-btn" :class="{ active: snippetClient === 'cursor' }" @click="snippetClient = 'cursor'">
                Cursor / Cherry Studio
              </button>
              <button type="button" class="seg-btn" :class="{ active: snippetClient === 'python' }" @click="snippetClient = 'python'">
                Python SDK
              </button>
            </div>
          </div>
          <div class="panel-body">
            <div class="code-block">{{ integrationSnippet }}</div>
          </div>
        </section>
      </template>

      <!-- Tab 2: Unified Global Default Parameters -->
      <section v-else-if="activeTab === 'defaults'" class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">全局网关统一默认参数</div>
            <div class="panel-subtitle">一处配置默认并发、会话粘性、排队缓冲与路由鉴权，不再逐个客户端重复设置</div>
          </div>
          <button class="btn primary sm" :disabled="savingSettings" @click="saveGlobalSettings">
            {{ savingSettings ? '保存中...' : '保存全局配置' }}
          </button>
        </div>

        <div class="panel-body">
          <div class="sub-card" style="margin-bottom: 16px">
            <div class="row" style="justify-content: space-between">
              <div>
                <strong style="color: var(--ink)">开启 `/v1/*` 接口 API Key 强制鉴权</strong>
                <div style="font-size: 12px; color: var(--muted); margin-top: 2px">
                  开启后，所有外部调用 `/v1/chat/completions`、`/v1/messages`、`/v1/models` 必须携带有效全局 API Key
                  <span v-if="envGatewayKeySet" class="pill blue" style="margin-left: 6px">已检测到环境变量 GLOBAL_GATEWAY_KEY</span>
                </div>
              </div>
              <label class="row" style="cursor: pointer; font-weight: 600">
                <input v-model="settings.requireApiKey" type="checkbox" />
                <span>{{ settings.requireApiKey ? '已强制开启' : '未强制（开发模式）' }}</span>
              </label>
            </div>
          </div>

          <div class="grid-2">
            <div class="field">
              <label>全局默认单号并发上限 (maxConcurrency)</label>
              <input v-model.number="settings.defaultMaxConcurrency" type="number" min="1" max="50" class="input tabular" />
            </div>
            <div class="field">
              <label>默认会话粘性 TTL（秒，用于命中 Prompt Cache）</label>
              <input v-model.number="settings.defaultStickyTtlSec" type="number" min="60" max="86400" class="input tabular" />
            </div>
            <div class="field">
              <label>并发满载排队等待上限（毫秒）</label>
              <input v-model.number="settings.defaultQueueTimeoutMs" type="number" min="0" max="60000" class="input tabular" />
            </div>
            <div class="field">
              <label>全局默认耗号与选号策略</label>
              <select v-model="settings.defaultStrategy" class="select">
                <option value="channel-then-expiry">先按渠道顺位，同渠道内快过期积分优先 (FEFO)</option>
                <option value="global-expiry-first">跨渠道全局快过期积分优先 (FEFO)</option>
                <option value="balance-first">剩余额度最多优先</option>
                <option value="weighted-rr">加权均衡轮询</option>
              </select>
            </div>
            <div class="field">
              <label>脱敏上游报文抓包策略 (Debug Capture)</label>
              <select v-model="settings.debugCaptureMode" class="select">
                <option value="errors-only">仅失败/报错请求自动抓包（推荐，自动脱敏密钥）</option>
                <option value="all">全部请求抓包（调试排障模式，上限 16KB/条）</option>
                <option value="off">关闭报文抓包</option>
              </select>
            </div>
            <div class="field">
              <label>请求与活动日志保留天数（保存时自动清理过期流水）</label>
              <input v-model.number="settings.logRetentionDays" type="number" min="1" max="365" class="input tabular" />
            </div>
          </div>

          <label class="row" style="cursor: pointer; font-size: 13px; color: var(--ink-secondary); margin-top: 6px">
            <input v-model="applyToAllChannels" type="checkbox" />
            <span>保存时同时将「默认并发」与「粘性 TTL」同步更新到全部 8 个反代专区配置</span>
          </label>
        </div>
      </section>

      <!-- Tab 2.5: Outbound Prompt Sanitizer & Declarative Account Limiter & Proactive Token Refresh -->
      <template v-else-if="activeTab === 'guardrails'">
        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">出站提示词与客户端指纹脱敏器 (Prompt Sanitizer)</div>
              <div class="panel-subtitle">
                在发往上游前按角色 (system/user/assistant/tool) 与专区作用域自动替换敏感客户端指纹，防止触发上游 WAF
              </div>
            </div>
            <div class="row">
              <button class="btn sm" @click="addSanitizerRule">
                <Icon name="plus" :size="13" />
                新增脱敏规则
              </button>
              <button class="btn primary sm" :disabled="savingSanitizer" @click="saveSanitizerRules">
                {{ savingSanitizer ? '保存中...' : '保存脱敏规则' }}
              </button>
            </div>
          </div>
          <div class="panel-body">
            <div v-if="!sanitizerRules.length" class="text-muted" style="padding: 12px 0; font-size: 13px">
              当前未配置自定义脱敏规则，点击右上角「新增脱敏规则」添加字面量或正则替换。
            </div>
            <div
              v-for="(r, idx) in sanitizerRules"
              :key="idx"
              class="sub-card"
              style="margin-bottom: 10px"
            >
              <div class="row" style="gap: 8px; flex-wrap: wrap">
                <input type="checkbox" v-model="r.enabled" />
                <input v-model="r.name" class="input" style="width: 140px" placeholder="规则名称" />
                <input v-model="r.pattern" class="input mono" style="flex: 1; min-width: 160px" placeholder="匹配词或正则表达式" />
                <span class="text-muted">→</span>
                <input v-model="r.replacement" class="input mono" style="width: 160px" placeholder="替换为（可留空删除）" />
                <label class="row" style="font-size: 12px; cursor: pointer">
                  <input type="checkbox" v-model="r.isRegex" />
                  <span>正则</span>
                </label>
                <input v-model="r.rolesText" class="input mono" style="width: 140px" placeholder="限定角色(留空全部)" />
                <input v-model="r.channelsText" class="input mono" style="width: 160px" placeholder="限定专区(留空全部)" />
                <button class="btn sm danger" @click="removeSanitizerRule(idx)">删</button>
              </div>
            </div>

            <div class="sub-card" style="margin-top: 12px">
              <div class="row" style="justify-content: space-between; margin-bottom: 8px">
                <strong style="font-size: 12px">在线脱敏演练（请先保存规则再测试）</strong>
                <button class="btn sm" @click="runSanitizerPreview">测试替换效果</button>
              </div>
              <div class="row" style="gap: 8px">
                <input v-model="sanitizerTest.text" class="input mono" style="flex: 1" placeholder="输入测试文本..." />
                <span v-if="sanitizerTest.output" class="pill green">命中 {{ sanitizerTest.hitCount }} 处 → {{ sanitizerTest.output }}</span>
              </div>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">声明式账号限额器 (Account Limiter) 与后台主动续期</div>
              <div class="panel-subtitle">
                按专区或单账号设定剩余积分保底线、单日 Token 上限、单日请求次数上限；触发后自动跳过 (auto-skip) 或停用 (auto-disable)
              </div>
            </div>
            <div class="row">
              <button class="btn sm" :disabled="runningProactiveRefresh" @click="triggerManualProactiveRefresh">
                <Icon name="refresh" :size="13" />
                {{ runningProactiveRefresh ? '巡检中...' : '立即执行后台 Token 续期巡检' }}
              </button>
              <button class="btn sm" @click="addLimiterRule">
                <Icon name="plus" :size="13" />
                新增限额规则
              </button>
              <button class="btn primary sm" :disabled="savingLimiter" @click="saveLimiterRules">
                {{ savingLimiter ? '保存中...' : '保存限额规则' }}
              </button>
            </div>
          </div>
          <div class="panel-body">
            <div v-if="!limiterRules.length" class="text-muted" style="padding: 12px 0; font-size: 13px">
              暂无声明式账号限额规则。后台主动 Token 续期巡检（每 15 分钟自动走绑定代理刷新临期 Trae / WorkBuddy / 小浣熊令牌）已默认开启。
            </div>
            <div
              v-for="(l, idx) in limiterRules"
              :key="idx"
              class="sub-card"
              style="margin-bottom: 10px"
            >
              <div class="row" style="gap: 8px; flex-wrap: wrap">
                <input type="checkbox" v-model="l.enabled" />
                <input v-model="l.name" class="input" style="width: 135px" placeholder="规则名称" />
                <select v-model="l.channelId" class="select" style="width: 155px">
                  <option v-for="ch in channels" :key="ch.meta.id" :value="ch.meta.id">{{ ch.meta.name }}</option>
                </select>
                <input
                  v-model.number="l.minRemainCredits"
                  type="number"
                  class="input tabular"
                  style="width: 130px"
                  placeholder="积分下限(可选)"
                />
                <input
                  v-model.number="l.maxDailyTokens"
                  type="number"
                  class="input tabular"
                  style="width: 145px"
                  placeholder="日Token上限(可选)"
                />
                <input
                  v-model.number="l.maxDailyRequests"
                  type="number"
                  class="input tabular"
                  style="width: 140px"
                  placeholder="日请求上限(可选)"
                />
                <select v-model="l.action" class="select" style="width: 155px">
                  <option value="auto-skip">临时跳过 (auto-skip)</option>
                  <option value="auto-disable">自动停用 (auto-disable)</option>
                </select>
                <button class="btn sm danger" @click="removeLimiterRule(idx)">删</button>
              </div>
            </div>
          </div>
        </section>
      </template>

      <!-- Tab 3: One-click Legacy Auto-Dispatch Import -->
      <section v-else-if="activeTab === 'import'" class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">旧版 Agent2API / Omni 账号一键自动分舱导入</div>
            <div class="panel-subtitle">
              粘贴一次完整 accounts.json，自动识别所属渠道并分别入库至对应反代专区，同时将代理自动去重沉淀至全局代理池
            </div>
          </div>
          <button class="btn sm" @click="emit('open-proxies')">
            <Icon name="shield" :size="13" />
            查看全局代理池
          </button>
        </div>
        <div class="panel-body">
          <div class="field">
            <label>accounts.json 内容（数组或含 accounts 字段的对象）</label>
            <textarea
              v-model="importJsonText"
              rows="10"
              class="textarea mono"
              placeholder='[{"name":"wb-1","provider":"workbuddy","endpoint":"https://www.codebuddy.cn","accessToken":"...","proxy":"socks5h://user:pass@1.2.3.4:1080"}]'
            ></textarea>
          </div>
          <button class="btn primary" :disabled="importing || !importJsonText.trim()" @click="runAutoImport">
            <Icon name="upload" :size="14" />
            {{ importing ? '分舱解析导入中...' : '一键自动分舱导入' }}
          </button>

          <div
            v-if="importResult"
            style="margin-top: 16px; padding: 14px 16px; background: var(--surface-subtle); border: 1px solid var(--border); border-radius: 10px"
          >
            <div class="row" style="margin-bottom: 10px">
              <span class="pill green">导入账号 {{ importResult.importedCount }} 个</span>
              <span class="pill blue">代理池新增 {{ importResult.proxiesCreated }} 节点</span>
              <span v-if="importResult.skippedCount" class="pill amber">跳过 {{ importResult.skippedCount }} 条</span>
            </div>
            <div v-if="Object.keys(importResult.byChannel || {}).length" class="row" style="margin-bottom: 8px">
              <span
                v-for="(cnt, cid) in importResult.byChannel"
                :key="cid"
                class="pill"
                :style="{
                  background: getChannelBrand(String(cid)).bg,
                  color: getChannelBrand(String(cid)).color,
                  borderColor: getChannelBrand(String(cid)).border,
                }"
              >
                {{ cid }}: +{{ cnt }}
              </span>
            </div>
            <div v-if="importResult.errors?.length" class="code-block" style="margin-top: 8px">
              {{ importResult.errors.join('\n') }}
            </div>
          </div>
        </div>
      </section>

      <!-- Tab 4: Security & Runtime Info -->
      <div v-else class="grid-2">
        <section class="panel" style="margin-bottom: 0">
          <div class="panel-header">
            <div class="panel-title">运行与隔离状态</div>
          </div>
          <div class="panel-body">
            <div class="sub-card" style="margin-bottom: 10px">
              <div class="row" style="justify-content: space-between">
                <span class="text-muted">网关服务状态</span>
                <span class="pill" :class="health?.ok ? 'green' : 'red'">
                  {{ health?.ok ? '运行正常 (Online)' : '异常' }}
                </span>
              </div>
              <div class="row tabular" style="justify-content: space-between; font-size: 12px">
                <span class="text-muted">已注册独立反代舱</span>
                <strong>{{ health?.channels ?? 8 }} 个</strong>
              </div>
              <div class="row tabular" style="justify-content: space-between; font-size: 12px">
                <span class="text-muted">本次连续运行时长</span>
                <strong>{{ health?.uptimeSec != null ? `${health.uptimeSec} 秒` : '—' }}</strong>
              </div>
            </div>
            <div class="sub-card">
              <div class="row" style="justify-content: space-between">
                <span class="text-muted">出站代理安全策略</span>
                <span class="pill green">Fail-Closed 强熔断</span>
              </div>
              <p style="font-size: 12px; color: var(--muted)">
                任意已绑定代理的账号，其对话、SSE 流、每日签到、活动领取、余额刷新与远程登录均严格走绑定代理（支持 socks5h 远端 DNS），断连即熔断，绝不回退本机 IP。
              </p>
            </div>
          </div>
        </section>

        <section class="panel" style="margin-bottom: 0">
          <div class="panel-header">
            <div class="panel-title">控制台登录保护与全站备份</div>
          </div>
          <div class="panel-body">
            <div class="sub-card" style="margin-bottom: 10px">
              <div class="row" style="justify-content: space-between">
                <span class="text-muted">控制台密码保护</span>
                <span class="pill" :class="authStatus?.passwordEnabled ? 'green' : 'amber'">
                  {{
                    authStatus?.passwordEnabled
                      ? authStatus?.passwordSource === 'env'
                        ? '已启用 (环境变量 ADMIN_PASSWORD)'
                        : '已启用 (数据库 scrypt 加密)'
                      : '未设置（开放模式）'
                  }}
                </span>
              </div>
              <div class="row" style="justify-content: space-between; font-size: 12px; margin-top: 6px">
                <span class="text-muted">对外 `/v1` 接口实际鉴权状态</span>
                <span
                  class="pill"
                  :class="settings.requireApiKey || envGatewayKeySet || authStatus?.passwordEnabled ? 'green' : 'amber'"
                >
                  {{
                    settings.requireApiKey || envGatewayKeySet || authStatus?.passwordEnabled
                      ? '已强制校验 API Key'
                      : '开发开放模式'
                  }}
                </span>
              </div>
              <div v-if="authStatus?.passwordSource !== 'env'" class="row" style="gap: 8px; margin-top: 10px">
                <input
                  v-model="newAdminPwd"
                  type="password"
                  class="input"
                  style="flex: 1"
                  placeholder="输入新管理员密码（至少 8 位）"
                />
                <button
                  class="btn primary sm"
                  :disabled="savingAdminPwd || !newAdminPwd.trim()"
                  @click="saveAdminPassword(false)"
                >
                  {{ authStatus?.passwordEnabled ? '修改密码' : '开启密码保护' }}
                </button>
                <button
                  v-if="authStatus?.passwordEnabled"
                  class="btn sm danger"
                  :disabled="savingAdminPwd"
                  @click="saveAdminPassword(true)"
                >
                  关闭密码
                </button>
              </div>
            </div>

            <div class="sub-card">
              <div class="row" style="justify-content: space-between; margin-bottom: 8px">
                <strong style="font-size: 13px">全站配置 JSON 导出/恢复 & SQLite 在线快照备份</strong>
                <div class="row" style="gap: 6px">
                  <button class="btn sm primary" @click="exportFullBackupJson">导出全量 JSON</button>
                  <button class="btn sm" @click="downloadSqliteSnapshot">下载 SQLite (.db) 快照</button>
                </div>
              </div>
              <textarea
                v-model="backupJsonText"
                rows="3"
                class="textarea mono"
                placeholder="粘贴导出的全站备份 JSON，一键无损恢复 8 专区账号、代理池、全局路由、密钥与限额规则..."
              ></textarea>
              <div class="row" style="justify-content: flex-end; margin-top: 8px">
                <button
                  class="btn sm"
                  :disabled="restoringBackup || !backupJsonText.trim()"
                  @click="importFullBackupJson"
                >
                  {{ restoringBackup ? '恢复中...' : '从备份 JSON 恢复全站数据' }}
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>

    <!-- Create / Edit API Key Modal -->
    <div v-if="showKeyModal" class="modal-mask" @click.self="showKeyModal = false">
      <div class="modal-box" style="max-width: 560px">
        <div class="modal-header">
          <div class="modal-title">{{ keyForm.id ? '编辑全局 API Key 权限' : '新建全局 API Key' }}</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showKeyModal = false">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="field">
          <label>密钥名称 / 用途备注</label>
          <input v-model="keyForm.name" class="input" placeholder="如 Claude Code 主力 / Cursor 专用 / 分享测试" />
        </div>
        <div class="field">
          <label>密钥值（留空自动生成 sk-cph-...）</label>
          <div class="row" style="flex-wrap: nowrap">
            <input v-model="keyForm.keyValue" class="input mono" placeholder="留空自动生成安全随机密钥" />
            <button class="btn sm" @click="randomKeyValue">随机生成</button>
          </div>
        </div>
        <div class="field">
          <label>允许调用的反代专区（不勾选表示不限制，全部 8 专区可用）</label>
          <div class="row" style="gap: 6px; padding: 8px; background: var(--surface-subtle); border: 1px solid var(--border); border-radius: 8px">
            <label
              v-for="ch in channels"
              :key="ch.meta.id"
              class="pill"
              style="cursor: pointer"
              :style="
                keyForm.allowedChannels.includes(ch.meta.id)
                  ? {
                      background: getChannelBrand(ch.meta.id).bg,
                      color: getChannelBrand(ch.meta.id).color,
                      borderColor: getChannelBrand(ch.meta.id).border,
                    }
                  : {}
              "
            >
              <input
                type="checkbox"
                :checked="keyForm.allowedChannels.includes(ch.meta.id)"
                @change="toggleFormChannel(ch.meta.id)"
              />
              <span>{{ ch.meta.name }}</span>
            </label>
          </div>
        </div>
        <div class="field">
          <label>允许调用的模型白名单（逗号分隔，留空表示不限制）</label>
          <input
            v-model="keyForm.allowedModelsText"
            class="input mono"
            placeholder="如 deepseek-v4.1-flash, glm-5.2"
          />
        </div>
        <div class="row" style="justify-content: flex-end; margin-top: 16px">
          <button class="btn" @click="showKeyModal = false">取消</button>
          <button class="btn primary" @click="saveKey">保存密钥</button>
        </div>
      </div>
    </div>
  </div>
</template>
