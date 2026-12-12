<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { apiFetch } from '../api/client';
import Icon from './Icon.vue';
import ModelPlayground from './ModelPlayground.vue';

const props = defineProps<{ channelMeta: any; models: any[]; accounts: any[] }>();
const emit = defineEmits<{ (e: 'refresh'): void; (e: 'notify', msg: string): void }>();

const searchQuery = ref('');
const capFilter = ref<'all' | 'enabled' | 'cheap' | 'reasoning' | 'vision' | 'image'>('all');
const sortMode = ref<'default' | 'credits-asc' | 'context-desc'>('default');
const syncAccountId = ref('');
const selectedModelId = ref<string>(props.models[0]?.modelId || '');
const showModelModal = ref(false);
const syncingModels = ref(false);
const batchBusy = ref(false);
const lastSyncNote = ref('');
const testStatusMap = ref<Record<string, { ok: boolean; latencyMs: number; status: number }>>({});

const editingModel = ref({
  originalModelId: '',
  modelId: '',
  upstreamId: '',
  displayName: '',
  aliasesText: '',
  credits: '',
  maxInputTokens: '' as string | number,
  maxOutputTokens: '' as string | number,
  reasoningEffort: '',
  description: '',
  enabled: true,
  isImage: false,
  isVision: false,
  isReasoning: false,
  isTools: true,
  rawCapabilities: {} as Record<string, unknown>,
});

const EFFORT_LABELS: Record<string, string> = {
  none: '关闭思考 (off)',
  off: '关闭思考 (off)',
  minimal: '极低 (minimal)',
  low: '低 (low)',
  medium: '中 (medium)',
  high: '高 (high)',
  xhigh: '极高 (xhigh)',
  max: '最高 (max)',
};

function getReasoningOptions(m: any): Array<{ value: string; label: string }> {
  const caps = m?.capabilities || {};
  const def = caps.defaultEffort ? String(caps.defaultEffort) : '';
  const opts: Array<{ value: string; label: string }> = [
    { value: '', label: def ? `默认 (${def})` : '上游默认' },
  ];
  const rawEfforts: string[] = Array.isArray(caps.reasoningEfforts) && caps.reasoningEfforts.length > 0
    ? caps.reasoningEfforts.map(String)
    : ['low', 'medium', 'high', 'max'];
  const seen = new Set<string>(['']);
  if (caps.canDisableThinking === true) {
    opts.push({ value: 'none', label: '关闭思考 (off)' });
    seen.add('none');
  }
  for (const eff of rawEfforts) {
    const norm = eff.trim().toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    opts.push({ value: norm, label: EFFORT_LABELS[norm] || norm });
  }
  const cur = String(caps.reasoningEffort || '').trim().toLowerCase();
  if (cur && !seen.has(cur)) {
    opts.push({ value: cur, label: EFFORT_LABELS[cur] || cur });
  }
  return opts;
}

const selectedModelObj = computed(
  () => props.models.find((m) => m.modelId === selectedModelId.value) || null
);

async function updateModelReasoningEffort(m: any, nextEffort: string) {
  try {
    const nextCaps: Record<string, unknown> = { ...(m.capabilities || {}) };
    const clean = nextEffort.trim().toLowerCase();
    if (clean) nextCaps.reasoningEffort = clean;
    else delete nextCaps.reasoningEffort;
    await apiFetch(`/api/channels/${props.channelMeta.id}/models`, {
      method: 'POST',
      body: JSON.stringify({
        modelId: m.modelId,
        upstreamId: m.upstreamId,
        displayName: m.displayName,
        aliases: m.aliases || [],
        enabled: m.enabled,
        capabilities: nextCaps,
      }),
    });
    const label = clean ? EFFORT_LABELS[clean] || clean : `跟随上游默认 (${m.capabilities?.defaultEffort || 'auto'})`;
    emit('notify', `已将 ${m.modelId} 默认深度思考调整为：${label}`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', `调整思考档位失败：${err.message}`);
  }
}

watch(
  () => props.models,
  (list) => {
    if (!selectedModelId.value && list.length > 0) {
      selectedModelId.value = list[0].modelId;
    } else if (selectedModelId.value && !list.some((m) => m.modelId === selectedModelId.value)) {
      selectedModelId.value = list[0]?.modelId || '';
    }
  },
  { immediate: true }
);

/** Parse numeric credit multiplier (e.g. "x0.11" -> 0.11, "0.5x" -> 0.5, "免费" -> 0, "low" -> 0.25) */
function parseCreditMultiplier(raw: unknown): number | null {
  if (raw == null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (s.includes('免费') || s === 'free' || s === '0' || s === 'x0' || s === '0x') return 0;
  if (s === 'low') return 0.25;
  if (s === 'medium') return 0.5;
  if (s === 'high') return 1.0;
  const m = s.match(/([0-9]+(?:\.[0-9]+)?)/);
  if (!m) return null;
  const num = Number(m[1]);
  return Number.isFinite(num) ? num : null;
}

function formatCreditBadge(m: any): { text: string; cls: string; title: string } | null {
  const raw = m.capabilities?.credits;
  if (raw != null && String(raw).trim()) {
    const s = String(raw).trim();
    const lower = s.toLowerCase();
    if (lower === 'low') {
      return { text: '低倍率 (Low)', cls: 'green', title: '上游标注积分消耗等级：低' };
    }
    if (lower === 'medium') {
      return { text: '中倍率 (Medium)', cls: 'blue', title: '上游标注积分消耗等级：中' };
    }
    if (lower === 'high') {
      return { text: '高倍率 (High)', cls: 'amber', title: '上游标注积分消耗等级：高' };
    }
    if (lower.includes('免费') || lower === 'free') {
      return { text: s, cls: 'green', title: `计费说明：${s}` };
    }
    const num = parseCreditMultiplier(s);
    if (num !== null) {
      const label = /^x?\d/i.test(s) && !s.includes('积分') ? (s.startsWith('x') || s.startsWith('X') ? s : `x${s}`) : s;
      if (num === 0) return { text: '免费 (x0)', cls: 'green', title: '0 倍率免费模型' };
      if (num <= 0.25) return { text: `倍率 ${label}`, cls: 'green', title: `低倍率高性价比模型 (${label})` };
      if (num <= 0.65) return { text: `倍率 ${label}`, cls: 'blue', title: `中等积分倍率 (${label})` };
      if (num <= 1.0) return { text: `倍率 ${label}`, cls: 'amber', title: `标准积分倍率 (${label})` };
      return { text: `倍率 ${label}`, cls: 'red', title: `高消耗倍率模型 (${label})` };
    }
    return { text: s, cls: 'blue', title: `计费/倍率：${s}` };
  }
  if (String(m.modelId || '').toLowerCase() === 'auto') {
    return { text: '浮动倍率', cls: 'purple', title: 'Auto 路由模型，积分倍率随自动匹配的子模型浮动' };
  }
  return null;
}

function formatTokensCompact(n: unknown): string {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1_000_000) {
    const m = num / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (num >= 1000) {
    const k = num / 1000;
    return `${Number.isInteger(k) ? k : Math.round(k)}K`;
  }
  return String(num);
}

const enabledCount = computed(() => props.models.filter((m) => m.enabled).length);
const withCreditsCount = computed(
  () => props.models.filter((m) => Boolean(formatCreditBadge(m))).length
);
const cheapCount = computed(
  () =>
    props.models.filter((m) => {
      const n = parseCreditMultiplier(m.capabilities?.credits);
      return n !== null && n <= 0.5;
    }).length
);
const latestSyncedAt = computed(() => {
  let max = 0;
  for (const m of props.models) {
    const t = Number(m.capabilities?.syncedAt || 0);
    if (t > max) max = t;
  }
  return max || null;
});

const filteredModels = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  const list = props.models.filter((m) => {
    const caps = m.capabilities || {};
    if (capFilter.value === 'enabled' && !m.enabled) return false;
    if (capFilter.value === 'cheap') {
      const n = parseCreditMultiplier(caps.credits);
      if (n === null || n > 0.5) return false;
    }
    if (capFilter.value === 'reasoning' && !caps.reasoning) return false;
    if (capFilter.value === 'vision' && !caps.vision) return false;
    if (capFilter.value === 'image' && !(caps.image || caps.imageGeneration || caps.imageEditing)) return false;
    if (!q) return true;
    return (
      String(m.modelId || '').toLowerCase().includes(q) ||
      String(m.displayName || '').toLowerCase().includes(q) ||
      String(m.upstreamId || '').toLowerCase().includes(q) ||
      String(caps.credits || '').toLowerCase().includes(q) ||
      String(caps.description || '').toLowerCase().includes(q) ||
      (m.aliases || []).some((a: string) => a.toLowerCase().includes(q))
    );
  });

  if (sortMode.value === 'credits-asc') {
    return [...list].sort((a, b) => {
      const na = parseCreditMultiplier(a.capabilities?.credits);
      const nb = parseCreditMultiplier(b.capabilities?.credits);
      if (na !== null && nb !== null && na !== nb) return na - nb;
      if (na !== null && nb === null) return -1;
      if (na === null && nb !== null) return 1;
      return String(a.modelId).localeCompare(String(b.modelId));
    });
  }
  if (sortMode.value === 'context-desc') {
    return [...list].sort((a, b) => {
      const ca = Number(a.capabilities?.maxInputTokens || 0);
      const cb = Number(b.capabilities?.maxInputTokens || 0);
      if (ca !== cb) return cb - ca;
      return String(a.modelId).localeCompare(String(b.modelId));
    });
  }
  return list;
});

function openCreateModal() {
  editingModel.value = {
    originalModelId: '',
    modelId: '',
    upstreamId: '',
    displayName: '',
    aliasesText: '',
    credits: '',
    maxInputTokens: '',
    maxOutputTokens: '',
    reasoningEffort: '',
    description: '',
    enabled: true,
    isImage: false,
    isVision: false,
    isReasoning: false,
    isTools: true,
    rawCapabilities: { chat: true },
  };
  showModelModal.value = true;
}

function openEditModal(m: any) {
  const caps = m.capabilities && typeof m.capabilities === 'object' ? { ...m.capabilities } : {};
  editingModel.value = {
    originalModelId: m.modelId,
    modelId: m.modelId,
    upstreamId: m.upstreamId,
    displayName: m.displayName || m.modelId,
    aliasesText: (m.aliases || []).join(', '),
    credits: caps.credits != null ? String(caps.credits) : '',
    maxInputTokens: caps.maxInputTokens || '',
    maxOutputTokens: caps.maxOutputTokens || '',
    reasoningEffort: caps.reasoningEffort != null ? String(caps.reasoningEffort) : '',
    description: caps.description != null ? String(caps.description) : '',
    enabled: Boolean(m.enabled),
    isImage: Boolean(caps.image || caps.imageGeneration || caps.imageEditing),
    isVision: Boolean(caps.vision),
    isReasoning: Boolean(caps.reasoning),
    isTools: caps.tools !== false,
    rawCapabilities: caps,
  };
  showModelModal.value = true;
}

async function saveModel() {
  const id = editingModel.value.modelId.trim();
  if (!id) return;
  try {
    const capabilities: Record<string, unknown> = {
      ...editingModel.value.rawCapabilities,
      chat: !editingModel.value.isImage,
      image: editingModel.value.isImage,
      vision: editingModel.value.isVision,
      reasoning: editingModel.value.isReasoning,
      tools: editingModel.value.isTools,
      ...(!editingModel.value.originalModelId ? { manual: true } : {}),
    };
    const creditsStr = editingModel.value.credits.trim();
    if (creditsStr) {
      capabilities.credits = creditsStr;
      capabilities.customCredits = true;
    } else {
      delete capabilities.credits;
      delete capabilities.customCredits;
    }
    const maxIn = Number(editingModel.value.maxInputTokens);
    if (Number.isFinite(maxIn) && maxIn > 0) capabilities.maxInputTokens = Math.floor(maxIn);
    else delete capabilities.maxInputTokens;
    const maxOut = Number(editingModel.value.maxOutputTokens);
    if (Number.isFinite(maxOut) && maxOut > 0) capabilities.maxOutputTokens = Math.floor(maxOut);
    else delete capabilities.maxOutputTokens;
    const desc = editingModel.value.description.trim();
    if (desc) capabilities.description = desc;
    else delete capabilities.description;
    const eff = editingModel.value.reasoningEffort.trim().toLowerCase();
    if (eff) capabilities.reasoningEffort = eff;
    else delete capabilities.reasoningEffort;

    await apiFetch(`/api/channels/${props.channelMeta.id}/models`, {
      method: 'POST',
      body: JSON.stringify({
        originalModelId: editingModel.value.originalModelId || undefined,
        modelId: id,
        upstreamId: editingModel.value.upstreamId.trim() || id,
        displayName: editingModel.value.displayName.trim() || id,
        aliases: editingModel.value.aliasesText.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        enabled: editingModel.value.enabled,
        capabilities,
      }),
    });
    showModelModal.value = false;
    selectedModelId.value = id;
    emit('notify', `模型 ${id} 已保存`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function toggleModel(m: any) {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/models`, {
      method: 'POST',
      body: JSON.stringify({ ...m, enabled: !m.enabled }),
    });
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

async function batchToggleFiltered(enabled: boolean) {
  const ids = filteredModels.value.map((m) => m.modelId);
  if (!ids.length) return;
  batchBusy.value = true;
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/models/batch-toggle`, {
      method: 'POST',
      body: JSON.stringify({ enabled, modelIds: ids }),
    });
    emit('notify', `${enabled ? '已批量启用' : '已批量停用'} ${res.affected} 个模型`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    batchBusy.value = false;
  }
}

async function deleteModel(m: any) {
  if (!confirm(`确认从本专区删除模型 ${m.modelId}？`)) return;
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/models/${encodeURIComponent(m.modelId)}`, {
      method: 'DELETE',
    });
    if (selectedModelId.value === m.modelId) {
      selectedModelId.value = props.models.find((x) => x.modelId !== m.modelId)?.modelId || '';
    }
    emit('notify', '模型已删除');
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}

function onTested(info: { modelId: string; ok: boolean; latencyMs: number; status: number }) {
  testStatusMap.value[info.modelId] = { ok: info.ok, latencyMs: info.latencyMs, status: info.status };
}

async function syncRemoteModels() {
  if (props.accounts.length === 0) {
    emit('notify', `请先在「账号与代理」中添加至少 1 个 ${props.channelMeta.name} 账号，再获取上游模型与倍率`);
    return;
  }
  syncingModels.value = true;
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/models/sync`, {
      method: 'POST',
      body: JSON.stringify(syncAccountId.value ? { accountId: syncAccountId.value } : {}),
    });
    const who = res.accountName ? `（通过账号 ${res.accountName}）` : '';
    const prunedText = res.prunedCount > 0 ? ` · 已清理 ${res.prunedCount} 个老模型` : '';
    lastSyncNote.value = `刚拉取 ${res.fetchedCount} 个现役模型 · 新增 ${res.addedCount} · 更新 ${res.updatedCount}${prunedText}${who}`;
    emit(
      'notify',
      `获取模型成功${who}：同步 ${res.fetchedCount} 个现役模型（新增 ${res.addedCount}，更新 ${res.updatedCount}${
        res.prunedCount > 0 ? `，已自动清理 ${res.prunedCount} 个已下线老模型` : ''
      }）`
    );
    emit('refresh');
  } catch (err: any) {
    emit('notify', `获取上游模型失败：${err.message}`);
  } finally {
    syncingModels.value = false;
  }
}
</script>

<template>
  <div class="split-workbench">
    <!-- Left Column: Model Directory with Multiplier, Context, Capabilities & Fetch Controls -->
    <section class="panel" style="margin-bottom: 0">
      <div class="panel-header" style="padding: 14px 16px; align-items: flex-start; gap: 10px">
        <div style="min-width: 0; flex: 1">
          <div class="row" style="gap: 8px; flex-wrap: wrap">
            <div class="panel-title">模型目录 ({{ models.length }})</div>
            <span class="pill green tabular">启用 {{ enabledCount }}</span>
            <span v-if="withCreditsCount > 0" class="pill blue tabular">已含倍率 {{ withCreditsCount }}</span>
          </div>
          <div class="panel-subtitle" style="margin-top: 3px">
            展示上游实时积分倍率、上下文窗口与多模态/思考能力；点选左侧任意模型即可在右侧直接发起实测
          </div>
        </div>
        <div class="row" style="gap: 6px; flex-shrink: 0">
          <button class="btn sm" @click="openCreateModal">
            <Icon name="plus" :size="13" />
            手动添加
          </button>
        </div>
      </div>

      <!-- Prominent Upstream Fetch Bar -->
      <div
        style="
          padding: 10px 14px;
          background: var(--accent-soft);
          border-bottom: 1px solid var(--accent-border);
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          flex-wrap: wrap;
        "
      >
        <div class="row" style="gap: 6px; flex: 1; min-width: 220px; flex-wrap: wrap">
          <select
            v-if="accounts.length > 0"
            v-model="syncAccountId"
            class="select"
            style="width: auto; max-width: 195px; padding: 5px 8px; font-size: 12px; background: var(--surface)"
            title="选择用于拉取上游模型目录与倍率的账号"
          >
            <option value="">自动选用可用账号 ({{ accounts.length }})</option>
            <option v-for="acc in accounts" :key="acc.id" :value="acc.id">
              {{ acc.name }}{{ acc.enabled ? '' : ' (已停用)' }}
            </option>
          </select>
          <button
            class="btn primary sm"
            :disabled="syncingModels"
            @click="syncRemoteModels"
          >
            <Icon name="refresh" :size="13" />
            {{ syncingModels ? '正在获取上游模型与倍率...' : '获取上游模型（同步倍率）' }}
          </button>
        </div>
        <div class="text-muted" style="font-size: 11px">
          <span v-if="lastSyncNote" class="text-emerald" style="font-weight: 600">{{ lastSyncNote }}</span>
          <span v-else-if="latestSyncedAt">
            最近同步：{{ new Date(latestSyncedAt).toLocaleString('zh-CN', { hour12: false }) }}
          </span>
          <span v-else-if="accounts.length === 0" class="text-amber">
            请先在「账号与代理」添加账号后再获取模型
          </span>
          <span v-else class="text-amber">
            当前为内置初始列表，点「获取上游模型」拉取全量模型与积分倍率
          </span>
        </div>
      </div>

      <!-- Search + Filter Chips + Sort + Bulk Actions -->
      <div class="toolbar" style="padding: 10px 14px; flex-direction: column; align-items: stretch; gap: 8px">
        <div class="row" style="gap: 8px; flex-wrap: wrap">
          <div class="search-box" style="flex: 1; min-width: 180px">
            <Icon name="search" :size="14" class="search-icon" />
            <input v-model="searchQuery" class="input" placeholder="搜索模型 ID、倍率 (如 0.11)、名称、上游 ID 或别名..." />
          </div>
          <select
            v-model="sortMode"
            class="select"
            style="width: auto; padding: 6px 10px; font-size: 12px"
            aria-label="排序方式"
          >
            <option value="default">默认排序</option>
            <option value="credits-asc">倍率从低到高</option>
            <option value="context-desc">上下文从大到小</option>
          </select>
        </div>

        <div class="row" style="justify-content: space-between; gap: 8px; flex-wrap: wrap">
          <div class="segmented" role="tablist" aria-label="模型筛选">
            <button type="button" class="seg-btn" :class="{ active: capFilter === 'all' }" @click="capFilter = 'all'">
              <span>全部</span>
              <span class="seg-count">{{ models.length }}</span>
            </button>
            <button type="button" class="seg-btn" :class="{ active: capFilter === 'enabled' }" @click="capFilter = 'enabled'">
              <span>已启用</span>
              <span class="seg-count">{{ enabledCount }}</span>
            </button>
            <button
              v-if="cheapCount > 0"
              type="button"
              class="seg-btn"
              :class="{ active: capFilter === 'cheap' }"
              @click="capFilter = 'cheap'"
            >
              <span>低倍率 ≤0.5x</span>
              <span class="seg-count">{{ cheapCount }}</span>
            </button>
            <button type="button" class="seg-btn" :class="{ active: capFilter === 'reasoning' }" @click="capFilter = 'reasoning'">
              <span>思考</span>
            </button>
            <button type="button" class="seg-btn" :class="{ active: capFilter === 'vision' }" @click="capFilter = 'vision'">
              <span>视觉</span>
            </button>
            <button type="button" class="seg-btn" :class="{ active: capFilter === 'image' }" @click="capFilter = 'image'">
              <span>生图</span>
            </button>
          </div>

          <div class="row" style="gap: 4px">
            <button
              type="button"
              class="btn ghost sm"
              style="font-size: 11px; padding: 3px 8px"
              :disabled="batchBusy || filteredModels.length === 0"
              @click="batchToggleFiltered(true)"
            >
              全部启用
            </button>
            <button
              type="button"
              class="btn ghost sm"
              style="font-size: 11px; padding: 3px 8px"
              :disabled="batchBusy || filteredModels.length === 0"
              @click="batchToggleFiltered(false)"
            >
              全部停用
            </button>
          </div>
        </div>
      </div>

      <div class="model-list">
        <div v-if="!filteredModels.length" class="empty-state" style="padding: 32px 16px">
          <div class="empty-icon"><Icon name="cpu" :size="18" /></div>
          <div class="empty-title">暂无匹配模型</div>
          <div class="row" style="gap: 8px; margin-top: 8px">
            <button v-if="accounts.length > 0" class="btn primary sm" :disabled="syncingModels" @click="syncRemoteModels">
              <Icon name="refresh" :size="13" />
              获取上游模型
            </button>
            <button class="btn sm" @click="openCreateModal">手动添加模型</button>
          </div>
        </div>

        <div
          v-for="m in filteredModels"
          :key="m.modelId"
          class="model-row-item"
          :class="{ selected: selectedModelId === m.modelId }"
          @click="selectedModelId = m.modelId"
        >
          <div style="min-width: 0; flex: 1">
            <!-- Row 1: Model ID + Enabled + Multiplier Badge + Test Status -->
            <div class="row" style="gap: 6px; margin-bottom: 4px; flex-wrap: wrap">
              <strong class="mono" style="font-size: 13px; color: var(--ink)">{{ m.modelId }}</strong>
              <span class="pill" :class="m.enabled ? 'green' : 'red'">
                {{ m.enabled ? '启用' : '停用' }}
              </span>
              <span
                v-if="formatCreditBadge(m)"
                class="pill tabular mono"
                :class="formatCreditBadge(m)!.cls"
                style="font-weight: 700"
                :title="formatCreditBadge(m)!.title"
              >
                {{ formatCreditBadge(m)!.text }}
              </span>
              <span
                v-else
                class="pill"
                style="font-size: 10px; opacity: 0.72"
                title="尚未获取到倍率，点击顶部「获取上游模型」同步或点击编辑手动标注"
              >
                倍率未标注
              </span>
              <span
                v-if="testStatusMap[m.modelId]"
                class="pill tabular"
                :class="testStatusMap[m.modelId].ok ? 'blue' : 'amber'"
              >
                {{ testStatusMap[m.modelId].ok ? `✓ ${testStatusMap[m.modelId].latencyMs}ms` : `✗ ${testStatusMap[m.modelId].status || 'ERR'}` }}
              </span>
            </div>

            <!-- Row 2: Context window + Capabilities -->
            <div class="row" style="gap: 5px; margin-bottom: 3px; flex-wrap: wrap">
              <span
                v-if="m.capabilities?.maxInputTokens || m.capabilities?.maxOutputTokens"
                class="mono tabular"
                style="
                  font-size: 11px;
                  padding: 1px 6px;
                  border-radius: 5px;
                  background: var(--surface-subtle);
                  border: 1px solid var(--border);
                  color: var(--ink-secondary);
                "
              >
                <template v-if="m.capabilities?.maxInputTokens">
                  输入 {{ formatTokensCompact(m.capabilities.maxInputTokens) }}
                </template>
                <template v-if="m.capabilities?.maxInputTokens && m.capabilities?.maxOutputTokens"> · </template>
                <template v-if="m.capabilities?.maxOutputTokens">
                  输出 {{ formatTokensCompact(m.capabilities.maxOutputTokens) }}
                </template>
              </span>
              <label
                v-if="m.capabilities?.reasoning"
                class="row"
                style="
                  gap: 4px;
                  font-size: 10.5px;
                  padding: 1px 6px;
                  border-radius: 999px;
                  background: #f5f3ff;
                  border: 1px solid #ddd6fe;
                  color: #6d28d9;
                  font-weight: 600;
                "
                title="可自由调整该模型默认深度思考档位（若客户端未传 reasoning_effort 将自动生效）"
                @click.stop
              >
                <span>思考</span>
                <select
                  :value="m.capabilities?.reasoningEffort || ''"
                  style="
                    background: transparent;
                    border: none;
                    color: #5b21b6;
                    font-size: 10.5px;
                    font-weight: 700;
                    cursor: pointer;
                    outline: none;
                    padding: 0;
                  "
                  @change="updateModelReasoningEffort(m, ($event.target as HTMLSelectElement).value)"
                >
                  <option v-for="opt in getReasoningOptions(m)" :key="opt.value" :value="opt.value">
                    {{ opt.label }}
                  </option>
                </select>
              </label>
              <span v-if="m.capabilities?.vision" class="pill blue" style="font-size: 10px">视觉</span>
              <span v-if="m.capabilities?.tools" class="pill" style="font-size: 10px">Tools</span>
              <span
                v-if="m.capabilities?.image || m.capabilities?.imageGeneration || m.capabilities?.imageEditing"
                class="pill purple"
                style="font-size: 10px"
              >
                {{ m.capabilities?.imageEditing ? '图像编辑' : '生图' }}
              </span>
            </div>

            <!-- Row 3: DisplayName + Upstream ID + Description + Aliases -->
            <div class="mono text-muted" style="font-size: 11px">
              <span v-if="m.displayName && m.displayName !== m.modelId">{{ m.displayName }} · </span>
              上游：<span class="text-emerald">{{ m.upstreamId }}</span>
            </div>
            <div
              v-if="m.capabilities?.description"
              class="text-muted"
              style="font-size: 11px; margin-top: 2px; line-height: 1.4"
            >
              {{ m.capabilities.description }}
            </div>
            <div v-if="m.aliases?.length" class="mono text-muted" style="font-size: 11px; margin-top: 2px">
              别名：{{ m.aliases.join(', ') }}
            </div>
          </div>

          <div class="row" style="gap: 4px; flex-shrink: 0" @click.stop>
            <button class="btn sm" :title="m.enabled ? '点击禁用' : '点击启用'" @click="toggleModel(m)">
              {{ m.enabled ? '禁用' : '启用' }}
            </button>
            <button class="btn ghost sm" title="编辑模型与倍率" @click="openEditModal(m)">
              <Icon name="edit" :size="13" />
            </button>
            <button class="btn ghost sm" title="删除模型" @click="deleteModel(m)">
              <Icon name="trash" :size="13" />
            </button>
          </div>
        </div>
      </div>
    </section>

    <!-- Right Column: Live Streaming Playground -->
    <ModelPlayground
      :model-id="selectedModelId"
      :selected-model="selectedModelObj"
      :channel-id="channelMeta.id"
      :accounts="accounts"
      @tested="onTested"
    />

    <!-- Add / Edit Model Modal -->
    <div v-if="showModelModal" class="modal-mask" @click.self="showModelModal = false">
      <div class="modal-box" style="max-width: 540px">
        <div class="modal-header">
          <div class="modal-title">保存 {{ channelMeta.name }} 模型映射与倍率</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showModelModal = false">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>对外模型 ID</label>
            <input v-model="editingModel.modelId" class="input mono" placeholder="如 deepseek-v4.1-flash" />
          </div>
          <div class="field">
            <label>展示名称 (displayName)</label>
            <input v-model="editingModel.displayName" class="input" placeholder="如 DeepSeek V4.1 Flash" />
          </div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>上游真实模型 ID（留空同对外 ID）</label>
            <input v-model="editingModel.upstreamId" class="input mono" placeholder="如 sn-deepseek-v4-1-flash-1017" />
          </div>
          <div class="field">
            <label>模型倍率 / 积分消耗 (credits)</label>
            <input v-model="editingModel.credits" class="input mono" placeholder="如 x0.11 / x0.50 / x1.00 / 免费" />
          </div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>最大输入上下文 (Tokens，可选)</label>
            <input v-model="editingModel.maxInputTokens" type="number" min="0" class="input tabular" placeholder="如 1000000" />
          </div>
          <div class="field">
            <label>最大输出上限 (Tokens，可选)</label>
            <input v-model="editingModel.maxOutputTokens" type="number" min="0" class="input tabular" placeholder="如 128000" />
          </div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>兼容别名（逗号分隔）</label>
            <input v-model="editingModel.aliasesText" class="input mono" placeholder="如 deepseek-flash, ds-flash" />
          </div>
          <div class="field">
            <label>默认深度思考档位（客户端未指定时生效）</label>
            <select v-model="editingModel.reasoningEffort" class="select">
              <option value="">跟随上游默认 ({{ editingModel.rawCapabilities?.defaultEffort || 'auto' }})</option>
              <option value="none">关闭思考 (off / none)</option>
              <option value="low">低思考 (low)</option>
              <option value="medium">中思考 (medium)</option>
              <option value="high">高思考 (high)</option>
              <option value="xhigh">极高思考 (xhigh)</option>
              <option value="max">最高思考 (max)</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label>模型说明（可选）</label>
          <input v-model="editingModel.description" class="input" placeholder="如 平衡效果与速度，低倍率主力模型" />
        </div>
        <div class="row" style="gap: 14px; margin-bottom: 12px; flex-wrap: wrap">
          <label class="row" style="cursor: pointer; font-size: 12px">
            <input v-model="editingModel.isReasoning" type="checkbox" />
            <span>深度思考 (Reasoning)</span>
          </label>
          <label class="row" style="cursor: pointer; font-size: 12px">
            <input v-model="editingModel.isVision" type="checkbox" />
            <span>多模态视觉 (Vision)</span>
          </label>
          <label class="row" style="cursor: pointer; font-size: 12px">
            <input v-model="editingModel.isTools" type="checkbox" />
            <span>工具调用 (Tools)</span>
          </label>
          <label class="row" style="cursor: pointer; font-size: 12px">
            <input v-model="editingModel.isImage" type="checkbox" />
            <span>生图模型 (Images)</span>
          </label>
        </div>
        <label class="row" style="cursor: pointer; font-size: 13px; margin-bottom: 14px">
          <input v-model="editingModel.enabled" type="checkbox" />
          <span>启用该模型对外提供服务</span>
        </label>
        <div class="row" style="justify-content: flex-end">
          <button class="btn" @click="showModelModal = false">取消</button>
          <button class="btn primary" @click="saveModel">保存模型</button>
        </div>
      </div>
    </div>
  </div>
</template>
