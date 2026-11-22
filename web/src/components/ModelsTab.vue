<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { apiFetch } from '../api/client';
import Icon from './Icon.vue';
import ModelPlayground from './ModelPlayground.vue';

const props = defineProps<{ channelMeta: any; models: any[]; accounts: any[] }>();
const emit = defineEmits<{ (e: 'refresh'): void; (e: 'notify', msg: string): void }>();

const searchQuery = ref('');
const selectedModelId = ref<string>(props.models[0]?.modelId || '');
const showModelModal = ref(false);
const syncingModels = ref(false);
const editingModel = ref({
  originalModelId: '',
  modelId: '',
  upstreamId: '',
  displayName: '',
  aliasesText: '',
  enabled: true,
  isImage: false,
  isVision: false,
  isReasoning: false,
  rawCapabilities: {} as Record<string, unknown>,
});
const testStatusMap = ref<Record<string, { ok: boolean; latencyMs: number; status: number }>>({});

watch(
  () => props.models,
  (list) => {
    if (!selectedModelId.value && list.length > 0) {
      selectedModelId.value = list[0].modelId;
    }
  },
  { immediate: true }
);

const filteredModels = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return props.models;
  return props.models.filter(
    (m) =>
      String(m.modelId || '').toLowerCase().includes(q) ||
      String(m.displayName || '').toLowerCase().includes(q) ||
      String(m.upstreamId || '').toLowerCase().includes(q) ||
      (m.aliases || []).some((a: string) => a.toLowerCase().includes(q))
  );
});

function openCreateModal() {
  editingModel.value = {
    originalModelId: '',
    modelId: '',
    upstreamId: '',
    displayName: '',
    aliasesText: '',
    enabled: true,
    isImage: false,
    isVision: false,
    isReasoning: false,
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
    enabled: Boolean(m.enabled),
    isImage: Boolean(caps.image || caps.imageGeneration || caps.imageEditing),
    isVision: Boolean(caps.vision),
    isReasoning: Boolean(caps.reasoning),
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
    };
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
  syncingModels.value = true;
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/models/sync`, {
      method: 'POST',
      body: '{}',
    });
    emit(
      'notify',
      `远端同步完成：拉取 ${res.fetchedCount} 个模型（新增 ${res.addedCount}，增量更新 ${res.updatedCount}，保留原有开关与别名）`
    );
    emit('refresh');
  } catch (err: any) {
    emit('notify', `同步远端模型失败：${err.message}`);
  } finally {
    syncingModels.value = false;
  }
}
</script>

<template>
  <div class="split-workbench">
    <!-- Left Column: Clean Model Directory -->
    <section class="panel" style="margin-bottom: 0">
      <div class="panel-header" style="padding: 12px 16px">
        <div>
          <div class="panel-title">模型目录 ({{ models.length }})</div>
          <div class="panel-subtitle">点选任意模型立即在右侧实测（支持测试未启用模型及生图模型）</div>
        </div>
        <div class="row" style="gap: 6px">
          <button class="btn sm" :disabled="syncingModels" @click="syncRemoteModels">
            <Icon name="refresh" :size="13" />
            {{ syncingModels ? '同步中...' : '同步远端' }}
          </button>
          <button class="btn primary sm" @click="openCreateModal">
            <Icon name="plus" :size="13" />
            添加模型
          </button>
        </div>
      </div>

      <div class="toolbar" style="padding: 10px 14px">
        <div class="search-box" style="width: 100%">
          <Icon name="search" :size="14" class="search-icon" />
          <input v-model="searchQuery" class="input" placeholder="搜索模型 ID、展示名、上游模型名或别名..." />
        </div>
      </div>

      <div class="model-list">
        <div v-if="!filteredModels.length" class="empty-state" style="padding: 32px 16px">
          <div class="empty-icon"><Icon name="cpu" :size="18" /></div>
          <div class="empty-title">暂无匹配模型</div>
          <button class="btn sm" @click="openCreateModal">添加模型</button>
        </div>

        <div
          v-for="m in filteredModels"
          :key="m.modelId"
          class="model-row-item"
          :class="{ selected: selectedModelId === m.modelId }"
          @click="selectedModelId = m.modelId"
        >
          <div style="min-width: 0; flex: 1">
            <div class="row" style="gap: 6px; margin-bottom: 3px">
              <strong class="mono" style="font-size: 13px; color: var(--ink)">{{ m.modelId }}</strong>
              <span class="pill" :class="m.enabled ? 'green' : 'red'">
                {{ m.enabled ? '启用' : '停用' }}
              </span>
              <span v-if="m.capabilities?.image" class="pill purple">生图</span>
              <span
                v-if="testStatusMap[m.modelId]"
                class="pill tabular"
                :class="testStatusMap[m.modelId].ok ? 'blue' : 'amber'"
              >
                {{ testStatusMap[m.modelId].ok ? `✓ ${testStatusMap[m.modelId].latencyMs}ms` : `✗ ${testStatusMap[m.modelId].status || 'ERR'}` }}
              </span>
            </div>
            <div class="mono text-muted" style="font-size: 11px">
              <span v-if="m.displayName && m.displayName !== m.modelId">{{ m.displayName }} · </span>
              上游：<span class="text-emerald">{{ m.upstreamId }}</span>
            </div>
            <div v-if="m.aliases?.length" class="mono text-muted" style="font-size: 11px; margin-top: 2px">
              别名：{{ m.aliases.join(', ') }}
            </div>
          </div>

          <div class="row" style="gap: 4px; flex-shrink: 0" @click.stop>
            <button class="btn sm" :title="m.enabled ? '点击禁用' : '点击启用'" @click="toggleModel(m)">
              {{ m.enabled ? '禁用' : '启用' }}
            </button>
            <button class="btn ghost sm" title="编辑模型" @click="openEditModal(m)">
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
      :channel-id="channelMeta.id"
      :accounts="accounts"
      @tested="onTested"
    />

    <!-- Add / Edit Model Modal -->
    <div v-if="showModelModal" class="modal-mask" @click.self="showModelModal = false">
      <div class="modal-box" style="max-width: 500px">
        <div class="modal-header">
          <div class="modal-title">保存 {{ channelMeta.name }} 模型映射</div>
          <button class="btn ghost icon-only" aria-label="关闭" @click="showModelModal = false">
            <Icon name="close" :size="16" />
          </button>
        </div>
        <div class="field">
          <label>对外模型 ID</label>
          <input v-model="editingModel.modelId" class="input mono" placeholder="如 deepseek-v4.1-flash" />
        </div>
        <div class="field">
          <label>展示名称 (displayName)</label>
          <input v-model="editingModel.displayName" class="input" placeholder="如 DeepSeek V4.1 Flash" />
        </div>
        <div class="field">
          <label>上游真实模型 ID（留空则与对外 ID 相同）</label>
          <input v-model="editingModel.upstreamId" class="input mono" placeholder="如 sn-deepseek-v4-1-flash-1017" />
        </div>
        <div class="field">
          <label>兼容别名（逗号分隔）</label>
          <input v-model="editingModel.aliasesText" class="input mono" placeholder="如 deepseek-flash, ds-flash" />
        </div>
        <div class="row" style="gap: 14px; margin-bottom: 12px">
          <label class="row" style="cursor: pointer; font-size: 12px">
            <input v-model="editingModel.isImage" type="checkbox" />
            <span>生图模型 (Images)</span>
          </label>
          <label class="row" style="cursor: pointer; font-size: 12px">
            <input v-model="editingModel.isVision" type="checkbox" />
            <span>多模态视觉 (Vision)</span>
          </label>
          <label class="row" style="cursor: pointer; font-size: 12px">
            <input v-model="editingModel.isReasoning" type="checkbox" />
            <span>深度思考 (Reasoning)</span>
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
