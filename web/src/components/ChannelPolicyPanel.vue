<template>
  <section class="panel cph-pro-channel-policy" style="margin-bottom: 14px">
    <div class="panel-header" style="padding: 10px 16px">
      <div>
        <div class="panel-title" style="font-size: 13.5px">分舱调度、会话粘性与重试覆盖策略</div>
        <div class="panel-subtitle">仅作用于本反代专区；最大重试留空时自动继承「全局默认参数」</div>
      </div>
      <div class="row" style="gap: 8px">
        <span class="pill blue tabular">
          粘性 {{ Number(form.sessionAffinityTtlSec || 0) === 0 ? '关闭' : form.sessionAffinityTtlSec + 's' }}
        </span>
        <span class="pill tabular">
          重试 {{ form.maxRetries === '' || form.maxRetries == null ? '继承全局' : form.maxRetries + ' 次' }}
        </span>
        <button type="button" class="btn primary sm" :disabled="saving" @click="save">
          {{ saving ? '保存中...' : '保存策略' }}
        </button>
      </div>
    </div>
    <div class="panel-body" style="padding: 12px 16px">
      <div class="cph-pro-policy-grid">
        <div class="field" style="margin-bottom: 0">
          <label>同舱选号策略</label>
          <select v-model="form.loadBalanceStrategy" class="select">
            <option value="expiry-first">快过期积分优先 (FEFO)</option>
            <option value="balance-first">剩余积分最多优先</option>
            <option value="round-robin">均衡轮询</option>
            <option value="weighted-rr">加权/优先级轮询</option>
          </select>
        </div>
        <div class="field" style="margin-bottom: 0">
          <label>默认单号并发</label>
          <input v-model.number="form.defaultMaxConcurrency" type="number" min="1" max="50" class="input tabular" />
        </div>
        <div class="field" style="margin-bottom: 0">
          <label>会话粘性 TTL (秒, 0=关)</label>
          <input v-model.number="form.sessionAffinityTtlSec" type="number" min="0" max="86400" class="input tabular" />
        </div>
        <div class="field" style="margin-bottom: 0">
          <label>最大重试次数 (留空继承)</label>
          <input v-model="form.maxRetries" type="number" min="0" max="15" placeholder="继承全局" class="input tabular" />
        </div>
      </div>
    </div>
  </section>
</template>

<script setup>
import { ref, watch } from 'vue';

const props = defineProps({
  channelId: { type: String, required: true },
  config: { type: Object, required: true },
});
const emit = defineEmits(['updated', 'notify']);

const saving = ref(false);
const form = ref({
  loadBalanceStrategy: props.config?.loadBalanceStrategy || 'expiry-first',
  defaultMaxConcurrency: Number(props.config?.defaultMaxConcurrency ?? 2),
  sessionAffinityTtlSec: Number(props.config?.sessionAffinityTtlSec ?? 1800),
  maxRetries: props.config?.maxRetries != null ? String(props.config.maxRetries) : '',
});

watch(
  () => props.config,
  (cfg) => {
    if (!cfg) return;
    form.value = {
      loadBalanceStrategy: cfg.loadBalanceStrategy || 'expiry-first',
      defaultMaxConcurrency: Number(cfg.defaultMaxConcurrency ?? 2),
      sessionAffinityTtlSec: Number(cfg.sessionAffinityTtlSec ?? 1800),
      maxRetries: cfg.maxRetries != null ? String(cfg.maxRetries) : '',
    };
  },
  { deep: true }
);

async function save() {
  if (saving.value) return;
  saving.value = true;
  try {
    const apiFetch = globalThis.__CPH_RUNTIME__.apiFetch;
    const rawRetry = String(form.value.maxRetries ?? '').trim();
    const res = await apiFetch(`/api/channels/${props.channelId}/config`, {
      method: 'PATCH',
      body: JSON.stringify({
        loadBalanceStrategy: form.value.loadBalanceStrategy,
        defaultMaxConcurrency: Number(form.value.defaultMaxConcurrency || 2),
        sessionAffinityTtlSec: Number(form.value.sessionAffinityTtlSec ?? 1800),
        maxRetries: rawRetry === '' ? null : Number(rawRetry),
      }),
    });
    if (res?.config) {
      emit('updated', res.config);
    }
    emit('notify', `分舱 [${props.channelId}] 调度与重试策略已保存`);
  } catch (err) {
    emit('notify', err?.message || '保存分舱策略失败', 'error');
  } finally {
    saving.value = false;
  }
}
</script>
