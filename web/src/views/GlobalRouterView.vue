<script setup lang="ts">
import { ref, onMounted, computed } from 'vue';
import { apiFetch } from '../api/client';
import { getChannelBrand, copyToClipboard, formatExpiryCountdown, formatNumber } from '../utils/clipboard';
import Icon from '../components/Icon.vue';
import ModelPlayground from '../components/ModelPlayground.vue';

const props = defineProps<{ channels: any[] }>();
const emit = defineEmits<{
  (e: 'notify', msg: string): void;
  (e: 'open-channel', channelId: string): void;
}>();

const activeTab = ref<'routes' | 'playground'>('routes');
const routes = ref<any[]>([]);
const runtime = ref<any>({ inFlightByAccount: {}, activeStickySessions: 0, queuedRequests: 0 });
const channelPools = ref<any[]>([]);
const channelModels = ref<Record<string, any[]>>({});
const stickySessions = ref<any[]>([]);
const playgroundModel = ref('deepseek-v4.1-flash');
const showModal = ref(false);
const showSnippet = ref(false);
const showStickyModal = ref(false);
const copiedGateway = ref(false);
const syncingAllModels = ref(false);

const form = ref({
  id: '' as string | undefined,
  unifiedModel: '',
  displayName: '',
  aliasesText: '',
  strategy: 'channel-then-expiry',
  stickyTtlSec: 1800,
  queueTimeoutMs: 3000,
  enabled: true,
  targets: [] as Array<{
    channelId: string;
    upstreamModel: string;
    priority: number;
    weight: number;
    enabled: boolean;
    customMode?: boolean;
  }>,
});
const quickPickKey = ref('');

function normalizeCanonicalModelKey(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(
      /^(pro\/|sn-|trae-|zaicoding_|zai_|anthropic\/|openai\/|google\/|deepseek-ai\/|qwen\/|meta-llama\/|z-ai\/|raccoon\/|workbuddy-cn\/|workbuddy-intl\/|zcode-cn\/|zcode-intl\/|autoclaw-cn\/|autoclaw-intl\/|modelscope-cn\/|modelscope-intl\/|qoder-cn\/|qoder-intl\/|codearts\/|huawei\/|loomy\/|imodel\/|imodel-anthropic\/|opencode\/|officeace\/|doubao\/|doubao-work\/|stepcode\/|kimi-work\/|kiro\/|aws-quick\/|phanthy-work\/|bohrium\/|bohr\/|codex\/|chatgpt\/|gemini\/|antigravity\/|agy\/|magpie\/)/,
      ''
    )
    .replace(/-(sg|1017)$/, '')
    .replace(/(\d)-(\d)/g, '$1.$2')
    .replace(/_/g, '-');
}

const sortedChannels = computed(() =>
  [...(props.channels || [])].sort((a, b) => {
    const ea = enabledAccountsForChannel(a.meta.id);
    const eb = enabledAccountsForChannel(b.meta.id);
    if (ea > 0 && eb === 0) return -1;
    if (eb > 0 && ea === 0) return 1;
    if (eb !== ea) return eb - ea;
    return String(a.meta.name || '').localeCompare(String(b.meta.name || ''));
  })
);

function enabledModelsForChannel(cid: string): any[] {
  const all = modelsForChannel(cid);
  const active = all.filter((m) => m.enabled !== false);
  return active.length > 0 ? active : all;
}

function findMatchingModelInChannel(cid: string, hintModel: string): any | null {
  const list = enabledModelsForChannel(cid);
  if (!list.length || !hintModel.trim()) return null;
  const raw = hintModel.trim().toLowerCase();
  const canon = normalizeCanonicalModelKey(hintModel);
  return (
    list.find(
      (m) =>
        String(m.upstreamId || '').toLowerCase() === raw ||
        String(m.modelId || '').toLowerCase() === raw
    ) ||
    list.find(
      (m) =>
        normalizeCanonicalModelKey(m.modelId) === canon ||
        normalizeCanonicalModelKey(m.upstreamId) === canon ||
        (Array.isArray(m.aliases) &&
          m.aliases.some((al: string) => normalizeCanonicalModelKey(al) === canon))
    ) ||
    null
  );
}

function isModelInChannelCatalog(cid: string, upstreamModel: string): boolean {
  const list = enabledModelsForChannel(cid);
  if (!list.length) return false;
  return list.some((m) => (m.upstreamId || m.modelId) === upstreamModel);
}

const discoveredModelGroups = computed(() => {
  const map = new Map<
    string,
    {
      key: string;
      unifiedModel: string;
      displayName: string;
      entries: Array<{ channelId: string; upstreamModel: string; enabledAccounts: number; credits: string }>;
      enabledChannelCount: number;
      routed: boolean;
    }
  >();

  const routedKeys = new Set<string>();
  for (const r of routes.value) {
    routedKeys.add(normalizeCanonicalModelKey(r.unifiedModel));
    for (const al of r.aliases || []) routedKeys.add(normalizeCanonicalModelKey(al));
  }

  for (const ch of sortedChannels.value) {
    const cid = ch.meta?.id;
    if (!cid) continue;
    const accCnt = enabledAccountsForChannel(cid);
    for (const m of enabledModelsForChannel(cid)) {
      const uid = String(m.upstreamId || m.modelId || '').trim();
      const mid = String(m.modelId || uid).trim();
      if (!uid || mid.toLowerCase() === 'auto') continue;
      const key = normalizeCanonicalModelKey(mid) || normalizeCanonicalModelKey(uid);
      if (!key) continue;
      let grp = map.get(key);
      if (!grp) {
        grp = {
          key,
          unifiedModel: key,
          displayName: String(m.displayName || key).replace(/\s*\([^)]*\)\s*$/, '').trim() || key,
          entries: [],
          enabledChannelCount: 0,
          routed: routedKeys.has(key),
        };
        map.set(key, grp);
      }
      if (!grp.entries.some((e) => e.channelId === cid)) {
        grp.entries.push({
          channelId: cid,
          upstreamModel: uid,
          enabledAccounts: accCnt,
          credits: String(m.capabilities?.credits || '').trim(),
        });
        if (accCnt > 0) grp.enabledChannelCount++;
      }
    }
  }

  return Array.from(map.values())
    .map((g) => {
      g.entries.sort((a, b) => b.enabledAccounts - a.enabledAccounts);
      return g;
    })
    .sort((a, b) => {
      if (a.routed !== b.routed) return a.routed ? 1 : -1;
      if (b.enabledChannelCount !== a.enabledChannelCount) return b.enabledChannelCount - a.enabledChannelCount;
      if (b.entries.length !== a.entries.length) return b.entries.length - a.entries.length;
      return a.unifiedModel.localeCompare(b.unifiedModel);
    });
});

const suggestedCrossChannelGroups = computed(() =>
  discoveredModelGroups.value.filter((g) => !g.routed && g.enabledChannelCount >= 2).slice(0, 8)
);

const origin = typeof window !== 'undefined' ? window.location.origin : '';
const gatewayBaseUrl = `${origin}/v1`;
const totalInFlight = computed(() =>
  Object.values(runtime.value.inFlightByAccount || {}).reduce((a: number, b: any) => a + Number(b), 0)
);

function enabledAccountsForChannel(cid: string): number {
  const pool = channelPools.value.find((p) => p.channelId === cid);
  return Number(pool?.enabledAccounts ?? 0);
}

function modelsForChannel(cid: string): any[] {
  return channelModels.value[cid] || props.channels.find((c) => c.meta.id === cid)?.meta?.defaultModels || [];
}

function findModelCredits(cid: string, upstreamModel: string): string {
  const list = modelsForChannel(cid);
  const target = String(upstreamModel || '').toLowerCase();
  const found = list.find(
    (m) =>
      String(m.upstreamId || '').toLowerCase() === target ||
      String(m.modelId || '').toLowerCase() === target
  );
  const c = found?.capabilities?.credits;
  return c != null && String(c).trim() ? String(c).trim() : '';
}

async function syncAllChannelModels() {
  syncingAllModels.value = true;
  try {
    const res = await apiFetch('/api/models/sync-all', { method: 'POST', body: '{}' });
    const okChannels = (res.results || []).filter((r: any) => r.ok && !r.skipped).length;
    const errChannels = (res.results || []).filter((r: any) => !r.ok);
    emit(
      'notify',
      `全站模型拉取完成：成功同步 ${okChannels} 个专区，共获取 ${res.totalFetched} 个模型（新增 ${res.totalAdded}，更新 ${res.totalUpdated}）${
        errChannels.length ? `；失败 ${errChannels.length} 个` : ''
      }`
    );
    await loadData();
  } catch (err: any) {
    emit('notify', `批量获取模型失败：${err.message}`);
  } finally {
    syncingAllModels.value = false;
  }
}

const playgroundModelOptions = computed(() => {
  const seen = new Set<string>();
  const opts: Array<{ id: string; label: string }> = [];
  for (const r of routes.value) {
    if (!seen.has(r.unifiedModel)) {
      seen.add(r.unifiedModel);
      opts.push({
        id: r.unifiedModel,
        label: `${r.unifiedModel}（全局路由 · ${r.displayName || ''} · ${r.targets?.length || 0} 顺位）`,
      });
    }
  }
  for (const ch of props.channels || []) {
    const cid = ch.meta?.id;
    const list = modelsForChannel(cid);
    for (const m of list) {
      if (m.enabled === false) continue;
      if (!seen.has(m.modelId)) {
        seen.add(m.modelId);
        opts.push({ id: m.modelId, label: `${m.modelId}（${ch.meta.name}）` });
      }
    }
  }
  return opts;
});

async function loadData() {
  try {
    const res = await apiFetch('/api/global-router/routes');
    routes.value = res.routes || [];
    runtime.value = res.runtime || { inFlightByAccount: {}, activeStickySessions: 0, queuedRequests: 0 };
    channelPools.value = res.channelPools || [];
    channelModels.value = res.channelModels || {};
    stickySessions.value = res.stickySessions || [];
    if (routes.value.length > 0 && !playgroundModel.value) {
      playgroundModel.value = routes.value[0].unifiedModel;
    }
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function clearStickySessions() {
  try {
    const res = await apiFetch('/api/global-router/sticky', { method: 'DELETE' });
    emit('notify', `已清空 ${res.cleared} 条活跃粘性会话`);
    showStickyModal.value = false;
    await loadData();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

function applyModelGroupToForm(groupKey: string) {
  const grp = discoveredModelGroups.value.find((g) => g.key === groupKey);
  if (!grp) return;
  form.value.unifiedModel = grp.unifiedModel;
  if (!form.value.displayName || !form.value.id) {
    form.value.displayName = grp.displayName || grp.unifiedModel;
  }
  const preferred = grp.entries.filter((e) => e.enabledAccounts > 0);
  const chosen = preferred.length > 0 ? preferred : grp.entries;
  form.value.targets = chosen.map((e, idx) => ({
    channelId: e.channelId,
    upstreamModel: e.upstreamModel,
    priority: idx + 1,
    weight: 1,
    enabled: true,
    customMode: !isModelInChannelCatalog(e.channelId, e.upstreamModel),
  }));
}

function autoMatchTargetsByUnifiedModel() {
  const raw = form.value.unifiedModel.trim();
  if (!raw) {
    emit('notify', '请先输入对外统一模型名，或从上方下拉快捷选择');
    return;
  }
  const existingCh = new Set(form.value.targets.map((t) => t.channelId));
  let added = 0;
  for (const ch of sortedChannels.value) {
    const cid = ch.meta?.id;
    if (!cid || existingCh.has(cid)) continue;
    const hit = findMatchingModelInChannel(cid, raw);
    if (!hit) continue;
    const accCnt = enabledAccountsForChannel(cid);
    if (accCnt === 0 && form.value.targets.some((t) => enabledAccountsForChannel(t.channelId) > 0)) continue;
    form.value.targets.push({
      channelId: cid,
      upstreamModel: hit.upstreamId || hit.modelId,
      priority: form.value.targets.length + 1,
      weight: 1,
      enabled: true,
      customMode: false,
    });
    existingCh.add(cid);
    added++;
  }
  if (added === 0) {
    emit('notify', `未找到更多包含「${raw}」的新专区，您可点击「添加目标渠道」手动选择`);
  } else {
    emit('notify', `已自动追加 ${added} 个匹配「${raw}」的目标专区`);
  }
}

function openCreate(presetGroupKey?: unknown) {
  const key = typeof presetGroupKey === 'string' ? presetGroupKey : '';
  quickPickKey.value = key;
  const topChannel = sortedChannels.value[0]?.meta?.id || 'workbuddy-cn';
  const topModels = enabledModelsForChannel(topChannel);
  const firstMod =
    topModels.find((m) => String(m.modelId || '').toLowerCase() !== 'auto') || topModels[0];
  form.value = {
    id: undefined,
    unifiedModel: '',
    displayName: '',
    aliasesText: '',
    strategy: 'channel-then-expiry',
    stickyTtlSec: 1800,
    queueTimeoutMs: 3000,
    enabled: true,
    targets: [
      {
        channelId: topChannel,
        upstreamModel: firstMod ? firstMod.upstreamId || firstMod.modelId : '',
        priority: 1,
        weight: 1,
        enabled: true,
        customMode: !firstMod,
      },
    ],
  };
  if (key) {
    applyModelGroupToForm(key);
  }
  showModal.value = true;
}

function openEdit(r: any) {
  quickPickKey.value = '';
  form.value = {
    id: r.id,
    unifiedModel: r.unifiedModel,
    displayName: r.displayName || r.unifiedModel,
    aliasesText: (r.aliases || []).join(', '),
    strategy: r.strategy,
    stickyTtlSec: r.stickyTtlSec,
    queueTimeoutMs: r.queueTimeoutMs,
    enabled: r.enabled !== false,
    targets: (r.targets || []).map((t: any, i: number) => ({
      channelId: t.channelId,
      upstreamModel: t.upstreamModel,
      priority: t.priority ?? i + 1,
      weight: t.weight != null ? Number(t.weight) : 1,
      enabled: t.enabled !== false,
      customMode: !isModelInChannelCatalog(t.channelId, t.upstreamModel),
    })),
  };
  showModal.value = true;
}

async function toggleRouteEnabled(r: any) {
  try {
    await apiFetch('/api/global-router/routes', {
      method: 'POST',
      body: JSON.stringify({
        ...r,
        enabled: !r.enabled,
      }),
    });
    await loadData();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

function testRouteInPlayground(modelId: string) {
  playgroundModel.value = modelId;
  activeTab.value = 'playground';
}

function addTarget() {
  const used = new Set(form.value.targets.map((t) => t.channelId));
  const hint = form.value.unifiedModel.trim();
  const candidates = sortedChannels.value.map((c) => c.meta.id);
  const nextCid =
    (hint && candidates.find((cid) => !used.has(cid) && findMatchingModelInChannel(cid, hint))) ||
    candidates.find((cid) => !used.has(cid)) ||
    candidates[0] ||
    'workbuddy-cn';
  const matched = hint ? findMatchingModelInChannel(nextCid, hint) : null;
  const list = enabledModelsForChannel(nextCid);
  const fallback =
    list.find((m) => String(m.modelId || '').toLowerCase() !== 'auto') || list[0];
  const chosenModel = matched
    ? matched.upstreamId || matched.modelId
    : fallback
    ? fallback.upstreamId || fallback.modelId
    : hint;
  form.value.targets.push({
    channelId: nextCid,
    upstreamModel: chosenModel,
    priority: form.value.targets.length + 1,
    weight: 1,
    enabled: true,
    customMode: !isModelInChannelCatalog(nextCid, chosenModel),
  });
}

function onTargetChannelChange(t: any) {
  const list = enabledModelsForChannel(t.channelId);
  if (!list.length) {
    t.customMode = true;
    return;
  }
  const matched =
    findMatchingModelInChannel(t.channelId, form.value.unifiedModel) ||
    findMatchingModelInChannel(t.channelId, t.upstreamModel);
  if (matched) {
    t.upstreamModel = matched.upstreamId || matched.modelId;
    t.customMode = false;
  } else if (!isModelInChannelCatalog(t.channelId, t.upstreamModel)) {
    const first = list.find((m) => String(m.modelId || '').toLowerCase() !== 'auto') || list[0];
    t.upstreamModel = first.upstreamId || first.modelId;
    t.customMode = false;
  }
}

function switchTargetToModelList(t: any) {
  t.customMode = false;
  if (!isModelInChannelCatalog(t.channelId, t.upstreamModel)) {
    onTargetChannelChange(t);
  }
}

function onTargetModelSelectChange(t: any, val: string) {
  if (val === '__custom__') {
    t.customMode = true;
    return;
  }
  t.customMode = false;
  t.upstreamModel = val;
  if (!form.value.unifiedModel.trim() && val) {
    const key = normalizeCanonicalModelKey(val);
    if (key && key !== 'auto') form.value.unifiedModel = key;
  }
}

function moveTarget(idx: number, delta: number) {
  const next = idx + delta;
  if (next < 0 || next >= form.value.targets.length) return;
  const arr = [...form.value.targets];
  const [item] = arr.splice(idx, 1);
  arr.splice(next, 0, item);
  arr.forEach((t, i) => (t.priority = i + 1));
  form.value.targets = arr;
}

function removeTarget(idx: number) {
  form.value.targets.splice(idx, 1);
  form.value.targets.forEach((t, i) => (t.priority = i + 1));
}

async function saveRoute() {
  const unified = form.value.unifiedModel.trim();
  if (!unified) {
    emit('notify', '请填写对外统一模型名（或直接从上方「快捷选择模型」下拉框点选）');
    return;
  }
  if (!form.value.targets.length) {
    emit('notify', '请至少添加一个目标渠道顺位');
    return;
  }
  if (form.value.enabled && !form.value.targets.some((t) => t.enabled)) {
    emit('notify', '启用的全局路由至少需要勾选 1 个启用状态的目标渠道');
    return;
  }
  try {
    await apiFetch('/api/global-router/routes', {
      method: 'POST',
      body: JSON.stringify({
        id: form.value.id,
        unifiedModel: unified,
        displayName: form.value.displayName.trim() || unified,
        aliases: form.value.aliasesText.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        strategy: form.value.strategy,
        stickyTtlSec: Number(form.value.stickyTtlSec),
        queueTimeoutMs: Number(form.value.queueTimeoutMs),
        enabled: form.value.enabled,
        targets: form.value.targets.map((t, idx) => ({
          channelId: t.channelId,
          upstreamModel: String(t.upstreamModel || unified).trim() || unified,
          priority: idx + 1,
          weight: Math.max(1, Number(t.weight || 1)),
          enabled: t.enabled !== false,
        })),
      }),
    });
    showModal.value = false;
    emit('notify', '全局模型路由规则已保存');
    await loadData();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function deleteRoute(id: string) {
  if (!confirm('确认删除这条全局路由规则？')) return;
  try {
    await apiFetch(`/api/global-router/routes/${id}`, { method: 'DELETE' });
    emit('notify', '路由规则已删除');
    await loadData();
  } catch (err: any) {
    emit('notify', err.message);
  }
}

function channelName(cid: string) {
  return props.channels.find((c) => c.meta.id === cid)?.meta.name || cid;
}

function strategyLabel(s: string) {
  const map: Record<string, string> = {
    'channel-then-expiry': '顺位渠道 + 快过期先耗 (FEFO)',
    'global-expiry-first': '跨渠道快过期优先 (FEFO)',
    'balance-first': '余额最多优先',
    'weighted-rr': '加权均衡轮询',
  };
  return map[s] || s;
}

async function copyText(text: string, label: string, markGateway = false) {
  const ok = await copyToClipboard(text);
  emit('notify', ok ? `已复制 ${label}` : '复制失败');
  if (ok && markGateway) {
    copiedGateway.value = true;
    setTimeout(() => {
      copiedGateway.value = false;
    }, 1800);
  }
}

const globalCurlExample = computed(
  () => `curl -X POST "${gatewayBaseUrl}/chat/completions" \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -d '{
    "model": "${routes.value[0]?.unifiedModel || 'deepseek-v4.1-flash'}",
    "stream": true,
    "messages": [{"role": "user", "content": "Hello"}]
  }'`
);

onMounted(loadData);
</script>

<template>
  <div style="--pod-accent: #1d4ed8; --pod-tint: #eff6ff">
    <header class="page-header">
      <div class="page-header-inner">
        <div class="page-header-top">
          <div class="page-identity">
            <div class="ch-badge lg" style="background: #dbeafe; color: #1d4ed8; border-color: #bfdbfe">
              <Icon name="route" :size="18" />
            </div>
            <div style="min-width: 0; flex: 1">
              <div class="page-title-row">
                <h1 class="page-title">全局智能路由</h1>
                <span class="pill blue">全站唯一对外 /v1 入口</span>
                <span class="pill amber">FEFO 快过期优先</span>
                <span class="pill green">会话粘性 + 并发溢出</span>
              </div>
              <p class="page-desc">
                统一对外提供 OpenAI / Anthropic / Responses 兼容接口，按顺位优先消耗快过期积分，支持目标级启停、权重调节与粘性会话管理。
              </p>
            </div>
          </div>

          <div class="header-actions">
            <button
              type="button"
              class="endpoint-pill mono"
              :class="{ copied: copiedGateway }"
              :title="`点击复制全局入口：${gatewayBaseUrl}`"
              @click="copyText(gatewayBaseUrl, '全局统一路由地址', true)"
            >
              <span class="ep-label">Gateway</span>
              <span class="ep-val">/v1</span>
              <Icon :name="copiedGateway ? 'check' : 'copy'" :size="13" />
            </button>
            <button type="button" class="btn sm" style="height: 32px" :disabled="syncingAllModels" @click="syncAllChannelModels">
              <Icon name="refresh" :size="14" />
              {{ syncingAllModels ? '获取模型中...' : '获取全部专区模型' }}
            </button>
            <button type="button" class="btn sm" style="height: 32px" @click="showStickyModal = true">
              粘性会话 ({{ runtime.activeStickySessions }})
            </button>
            <button type="button" class="btn sm" style="height: 32px" @click="showSnippet = true">
              <Icon name="code" :size="14" />
              调用示例
            </button>
            <button type="button" class="btn primary sm" style="height: 32px" @click="openCreate()">
              <Icon name="plus" :size="14" />
              新增路由规则
            </button>
          </div>
        </div>

        <nav class="tabs-bar">
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'routes' }"
            @click="activeTab = 'routes'"
          >
            <Icon name="route" :size="14" />
            <span>路由编排与并发水位</span>
            <span class="tab-count">{{ routes.length }}</span>
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'playground' }"
            @click="activeTab = 'playground'"
          >
            <Icon name="zap" :size="14" />
            <span>全局在线实测台</span>
          </button>
        </nav>
      </div>
    </header>

    <div class="workspace-body">
      <template v-if="activeTab === 'routes'">
        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">统一模型路由组</div>
            <div class="kpi-value">{{ routes.length }}</div>
          </div>
          <div class="kpi-card" style="cursor: pointer" title="点击查看或清空粘性会话" @click="showStickyModal = true">
            <div class="kpi-label">
              <span>活跃粘性会话 (Prompt Cache)</span>
              <span class="pill blue">管理 →</span>
            </div>
            <div class="kpi-value text-accent">{{ runtime.activeStickySessions }}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">当前进行中并发流</div>
            <div class="kpi-value text-emerald">{{ totalInFlight }}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">满载排队缓冲</div>
            <div class="kpi-value text-amber">{{ runtime.queuedRequests }}</div>
          </div>
        </div>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">统一模型异名映射与消耗瀑布流</div>
              <div class="panel-subtitle">上游客户端满载或额度耗尽时，首字节前自动无缝切至下一顺位</div>
            </div>
            <button class="btn sm" @click="loadData">
              <Icon name="refresh" :size="13" />
              刷新水位
            </button>
          </div>

          <div
            v-if="suggestedCrossChannelGroups.length"
            style="
              padding: 10px 16px;
              background: var(--surface-subtle);
              border-bottom: 1px solid var(--border);
              display: flex;
              align-items: center;
              gap: 8px;
              flex-wrap: wrap;
            "
          >
            <span style="font-size: 12px; font-weight: 600; color: var(--ink-secondary)">
              发现可合并的跨渠道模型（点击一键编排）：
            </span>
            <button
              v-for="g in suggestedCrossChannelGroups"
              :key="g.key"
              type="button"
              class="btn sm"
              style="gap: 5px"
              @click="openCreate(g.key)"
            >
              <Icon name="plus" :size="12" />
              <span class="mono">{{ g.unifiedModel }}</span>
              <span class="pill green" style="font-size: 10px">{{ g.enabledChannelCount }}专区</span>
            </button>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>对外统一模型 / 展示名 / 别名</th>
                  <th>调度策略与状态</th>
                  <th>客户端消耗顺位（0 号专区自动标红预警）</th>
                  <th style="width: 220px">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!routes.length">
                  <td colspan="4">
                    <div class="empty-state">
                      <div class="empty-icon"><Icon name="route" :size="20" /></div>
                      <div class="empty-title">暂无自定义全局路由规则</div>
                      <div class="empty-desc">可直接调用任意专区已启用模型，或在此创建跨渠道异名优先消耗规则。</div>
                      <button class="btn primary sm" style="margin-top: 6px" @click="openCreate()">
                        <Icon name="plus" :size="14" />
                        新增模型路由
                      </button>
                    </div>
                  </td>
                </tr>
                <tr v-for="r in routes" :key="r.id">
                  <td style="min-width: 195px">
                    <div class="row" style="gap: 6px">
                      <span class="mono" style="font-weight: 700; color: var(--ink); font-size: 13px">
                        {{ r.unifiedModel }}
                      </span>
                      <span class="pill" :class="r.enabled !== false ? 'green' : 'red'">
                        {{ r.enabled !== false ? '启用' : '停用' }}
                      </span>
                    </div>
                    <div v-if="r.displayName && r.displayName !== r.unifiedModel" style="font-size: 12px; color: var(--ink-secondary); margin-top: 2px">
                      {{ r.displayName }}
                    </div>
                    <div style="font-size: 11px; color: var(--muted); margin-top: 2px">
                      别名：{{ (r.aliases || []).join(', ') || '无' }}
                    </div>
                  </td>
                  <td style="min-width: 215px">
                    <span class="pill amber" style="margin-bottom: 4px">
                      {{ strategyLabel(r.strategy) }}
                    </span>
                    <div class="tabular" style="font-size: 12px; color: var(--muted)">
                      粘性 {{ Math.round(r.stickyTtlSec / 60) }} 分钟 · 排队上限 {{ r.queueTimeoutMs }}ms
                    </div>
                  </td>
                  <td>
                    <div class="flow-chain">
                      <template v-for="(t, i) in r.targets" :key="i">
                        <div
                          class="flow-node"
                          :style="
                            t.enabled === false
                              ? { opacity: 0.45, textDecoration: 'line-through' }
                              : enabledAccountsForChannel(t.channelId) === 0
                              ? { borderColor: '#fecdd3', background: '#fff1f2' }
                              : {}
                          "
                        >
                          <span class="flow-step">#{{ i + 1 }}</span>
                          <span :style="{ color: getChannelBrand(t.channelId).color, fontWeight: 700 }">
                            {{ channelName(t.channelId) }}
                          </span>
                          <span class="mono" style="color: var(--muted)">{{ t.upstreamModel }}</span>
                          <span
                            v-if="findModelCredits(t.channelId, t.upstreamModel)"
                            class="pill green mono"
                            style="font-size: 10px"
                            title="该渠道模型积分倍率"
                          >
                            {{ findModelCredits(t.channelId, t.upstreamModel) }}
                          </span>
                          <span v-if="(t.weight || 1) > 1" class="pill blue" style="font-size: 10px">×{{ t.weight }}</span>
                          <span
                            v-if="t.enabled !== false && enabledAccountsForChannel(t.channelId) === 0"
                            class="pill red"
                            style="font-size: 10px"
                            title="该目标专区当前无启用账号"
                          >
                            0号
                          </span>
                        </div>
                        <span v-if="i < r.targets.length - 1" class="flow-arrow">
                          <Icon name="arrow-right" :size="13" />
                        </span>
                      </template>
                    </div>
                  </td>
                  <td>
                    <div class="row" style="gap: 5px">
                      <button class="btn success sm" @click="testRouteInPlayground(r.unifiedModel)">
                        <Icon name="zap" :size="12" />
                        实测
                      </button>
                      <button class="btn sm" @click="openEdit(r)">编排</button>
                      <button class="btn sm" @click="toggleRouteEnabled(r)">
                        {{ r.enabled !== false ? '停用' : '启用' }}
                      </button>
                      <button class="btn sm danger" @click="deleteRoute(r.id)">删</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="panel-title">{{ channelPools.length }} 大反代专区实时并发水位、积分与过期预警（点击卡片直达对应专区）</div>
              <div class="panel-subtitle">各专区账号与专属活动保持独立，此处实时汇聚容量、总剩余积分与过期倒计时</div>
            </div>
          </div>
          <div class="panel-body">
            <div class="grid-4">
              <div
                v-for="p in channelPools"
                :key="p.channelId"
                class="sub-card"
                style="cursor: pointer"
                :style="p.enabledAccounts === 0 ? { borderColor: '#fecdd3' } : {}"
                title="点击进入该反代专区"
                @click="emit('open-channel', p.channelId)"
              >
                <div class="row" style="justify-content: space-between">
                  <div class="row" style="gap: 8px">
                    <span
                      class="ch-badge"
                      style="width: 24px; height: 24px; font-size: 10px"
                      :style="{
                        background: getChannelBrand(p.channelId).bg,
                        color: getChannelBrand(p.channelId).color,
                        borderColor: getChannelBrand(p.channelId).border,
                      }"
                    >
                      {{ getChannelBrand(p.channelId).icon }}
                    </span>
                    <strong style="font-size: 13px; color: var(--ink)">{{ p.channelName }}</strong>
                  </div>
                  <span class="pill" :class="p.enabledAccounts > 0 ? 'green' : 'red'">
                    {{ p.enabledAccounts }} 号
                  </span>
                </div>
                <div>
                  <div class="row tabular" style="justify-content: space-between; font-size: 12px; color: var(--muted)">
                    <span>并发占用</span>
                    <span>
                      <strong class="text-emerald">{{ p.inFlightTotal }}</strong> / {{ p.maxCapTotal }}
                    </span>
                  </div>
                  <div class="progress-track">
                    <div
                      class="progress-fill"
                      :style="{
                        width: `${p.maxCapTotal > 0 ? Math.min(100, Math.round((p.inFlightTotal / p.maxCapTotal) * 100)) : 0}%`,
                        background: getChannelBrand(p.channelId).color,
                      }"
                    ></div>
                  </div>
                </div>
                <div class="row tabular" style="justify-content: space-between; font-size: 11px; gap: 6px">
                  <span
                    :class="formatExpiryCountdown(p.soonestExpiry).urgent ? 'text-amber' : 'text-muted'"
                  >
                    到期：{{ formatExpiryCountdown(p.soonestExpiry).text }}
                  </span>
                  <span
                    v-if="p.totalRemainCredits != null"
                    class="text-emerald mono"
                    style="font-weight: 700"
                  >
                    余 {{ formatNumber(p.totalRemainCredits) }}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </section>
      </template>

      <!-- Global Interactive Playground Tab -->
      <ModelPlayground
        v-else
        v-model:model-id="playgroundModel"
        :model-options="playgroundModelOptions"
      />
    </div>

    <!-- Edit Route Modal -->
    <div v-if="showModal" class="modal-mask" @click.self="showModal = false">
      <div class="modal-box" style="max-width: 760px">
        <div class="modal-header">
          <div class="modal-title">{{ form.id ? '编排全局统一模型路由' : '新增全局统一模型路由' }}</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showModal = false">
            <Icon name="close" :size="16" />
          </button>
        </div>

        <div
          v-if="discoveredModelGroups.length"
          class="field"
          style="
            padding: 10px 12px;
            border-radius: 10px;
            background: var(--surface-subtle);
            border: 1px solid var(--border);
            margin-bottom: 12px;
          "
        >
          <label style="margin-bottom: 6px">快捷从全站模型选择（选中后自动填充统一名 + 匹配全部有号专区）</label>
          <div class="row" style="gap: 8px">
            <select
              v-model="quickPickKey"
              class="select mono"
              style="flex: 1"
              @change="quickPickKey && applyModelGroupToForm(quickPickKey)"
            >
              <option value="">-- 点此下拉选择已有模型（支持自动合并异名跨渠道）--</option>
              <option v-for="g in discoveredModelGroups" :key="g.key" :value="g.key">
                {{ g.unifiedModel }} · {{ g.enabledChannelCount }}个有号专区 / 共{{ g.entries.length }}专区{{ g.routed ? ' [已有规则]' : '' }}
              </option>
            </select>
            <button type="button" class="btn sm" @click="autoMatchTargetsByUnifiedModel">
              自动匹配专区
            </button>
          </div>
        </div>

        <div class="grid-2">
          <div class="field">
            <label>对外统一模型名 (客户端调用的 model)</label>
            <input v-model="form.unifiedModel" class="input mono" placeholder="如 glm-5.3 / kimi-k3.1-pro" />
          </div>
          <div class="field">
            <label>展示名称 (displayName)</label>
            <input v-model="form.displayName" class="input" placeholder="留空自动同统一模型名" />
          </div>
        </div>

        <div class="grid-2">
          <div class="field">
            <label>兼容别名 (逗号分隔)</label>
            <input v-model="form.aliasesText" class="input mono" placeholder="可选，如 glm5.3, zhipu-glm-5.3" />
          </div>
          <div class="field">
            <label>选号与耗号策略</label>
            <select v-model="form.strategy" class="select">
              <option value="channel-then-expiry">先按渠道顺位，同渠道内快过期积分优先 (FEFO)</option>
              <option value="global-expiry-first">跨渠道全局快过期积分优先 (FEFO)</option>
              <option value="balance-first">先按渠道顺位，余额最多优先</option>
              <option value="weighted-rr">加权均衡轮询 (按目标权重分配)</option>
            </select>
          </div>
        </div>

        <div class="grid-2">
          <div class="grid-2" style="gap: 10px">
            <div class="field">
              <label>会话粘性 TTL (秒)</label>
              <input v-model.number="form.stickyTtlSec" type="number" class="input tabular" />
            </div>
            <div class="field">
              <label>满载排队上限 (ms)</label>
              <input v-model.number="form.queueTimeoutMs" type="number" class="input tabular" />
            </div>
          </div>
          <div class="field" style="display: flex; align-items: center; padding-top: 18px">
            <label class="row" style="cursor: pointer; font-weight: 600">
              <input v-model="form.enabled" type="checkbox" />
              <span>启用该全局路由规则</span>
            </label>
          </div>
        </div>

        <div class="field">
          <div class="row" style="justify-content: space-between; margin-bottom: 8px">
            <label style="margin: 0">目标客户端消耗顺位（有号专区置顶，直接下拉选择模型或手动输入）</label>
            <button type="button" class="btn sm" @click="addTarget">
              <Icon name="plus" :size="13" />
              添加目标渠道
            </button>
          </div>
          <div
            v-for="(t, idx) in form.targets"
            :key="idx"
            class="row cph-router-target-row"
            style="margin-bottom: 8px; background: var(--surface-subtle); padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); gap: 6px; flex-wrap: wrap"
          >
            <input v-model="t.enabled" type="checkbox" title="启用/停用该顺位目标" />
            <span class="pill blue tabular">#{{ idx + 1 }}</span>
            <select v-model="t.channelId" class="select" style="width: 175px" @change="onTargetChannelChange(t)">
              <option v-for="ch in sortedChannels" :key="ch.meta.id" :value="ch.meta.id">
                {{ ch.meta.name }} ({{ enabledAccountsForChannel(ch.meta.id) }}号)
              </option>
            </select>
            <template v-if="!t.customMode && enabledModelsForChannel(t.channelId).length > 0">
              <select
                :value="isModelInChannelCatalog(t.channelId, t.upstreamModel) ? t.upstreamModel : '__custom__'"
                class="select mono"
                style="flex: 1; min-width: 210px"
                @change="onTargetModelSelectChange(t, ($event.target as HTMLSelectElement).value)"
              >
                <option
                  v-for="m in enabledModelsForChannel(t.channelId)"
                  :key="m.modelId"
                  :value="m.upstreamId || m.modelId"
                >
                  {{ m.upstreamId || m.modelId }}{{ m.displayName && m.displayName !== (m.upstreamId || m.modelId) ? ` · ${m.displayName}` : '' }}{{ m.capabilities?.credits ? ` [${m.capabilities.credits}]` : '' }}
                </option>
                <option value="__custom__">✎ 手动输入自定义模型 ID...</option>
              </select>
            </template>
            <template v-else>
              <input
                v-model="t.upstreamModel"
                class="input mono"
                style="flex: 1; min-width: 170px"
                placeholder="输入上游真实模型 ID"
              />
              <button
                v-if="enabledModelsForChannel(t.channelId).length > 0"
                type="button"
                class="btn sm"
                title="切回该专区模型下拉列表"
                @click="switchTargetToModelList(t)"
              >
                选列表
              </button>
            </template>
            <input
              v-model.number="t.weight"
              type="number"
              min="1"
              max="20"
              class="input tabular"
              style="width: 58px"
              title="加权轮询权重 (1-20)"
            />
            <button type="button" class="btn sm" title="上移" @click="moveTarget(idx, -1)">↑</button>
            <button type="button" class="btn sm" title="下移" @click="moveTarget(idx, 1)">↓</button>
            <button type="button" class="btn sm danger" @click="removeTarget(idx)">删</button>
          </div>
        </div>

        <div class="row" style="justify-content: flex-end; margin-top: 16px">
          <button type="button" class="btn" @click="showModal = false">取消</button>
          <button type="button" class="btn primary" @click="saveRoute">保存路由规则</button>
        </div>
      </div>
    </div>

    <!-- Sticky Sessions Inspector & Clear Modal -->
    <div v-if="showStickyModal" class="modal-mask" @click.self="showStickyModal = false">
      <div class="modal-box" style="max-width: 620px">
        <div class="modal-header">
          <div class="modal-title">当前活跃粘性会话 ({{ stickySessions.length }})</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showStickyModal = false">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div v-if="!stickySessions.length" class="text-muted" style="padding: 20px 0; text-align: center">
          当前无活跃粘性会话
        </div>
        <div v-else class="table-wrap" style="max-height: 300px; overflow-y: auto">
          <table>
            <thead>
              <tr>
                <th>会话键 (Scope::Session)</th>
                <th>绑定专区 / 账号</th>
                <th>上游模型</th>
                <th>剩余有效</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in stickySessions" :key="s.stickyKey">
                <td class="mono" style="font-size: 11px">{{ s.stickyKey.slice(0, 32) }}</td>
                <td>
                  <span class="pill blue">{{ s.channelId }}</span>
                  <span class="mono" style="font-size: 11px; margin-left: 4px">{{ s.accountId }}</span>
                </td>
                <td class="mono" style="font-size: 11px">{{ s.upstreamModel }}</td>
                <td class="tabular text-muted" style="font-size: 11px">
                  {{ Math.max(1, Math.round((s.expiresAt - Date.now()) / 1000)) }}s
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="row" style="justify-content: space-between; margin-top: 14px">
          <button class="btn danger sm" :disabled="!stickySessions.length" @click="clearStickySessions">
            一键清空全部粘性会话
          </button>
          <button class="btn" @click="showStickyModal = false">关闭</button>
        </div>
      </div>
    </div>

    <div v-if="showSnippet" class="modal-mask" @click.self="showSnippet = false">
      <div class="modal-box">
        <div class="modal-header">
          <div class="modal-title">全局智能路由调用示例</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showSnippet = false">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="code-block">{{ globalCurlExample }}</div>
        <div class="row" style="justify-content: flex-end; margin-top: 16px">
          <button class="btn" @click="showSnippet = false">关闭</button>
          <button class="btn primary" @click="copyText(globalCurlExample, '调用示例')">
            <Icon name="copy" :size="14" />
            复制命令
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
