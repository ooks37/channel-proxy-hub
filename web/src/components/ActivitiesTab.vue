<script setup lang="ts">
import { ref, watch } from 'vue';
import { apiFetch } from '../api/client';

const props = defineProps<{ channelMeta: any; accounts: any[]; config: any }>();
const emit = defineEmits<{ (e: 'refresh'): void; (e: 'notify', msg: string): void }>();

const selectedAccountId = ref<string>('');
const runningId = ref<string>('');
const lastResults = ref<any[]>([]);
const initParams: Record<string, Record<string, string>> = {};
for (const act of props.channelMeta.activities || []) {
  initParams[act.id] = {};
  for (const p of act.parameters || []) {
    initParams[act.id][p.key] = p.default != null ? String(p.default) : '';
  }
}
const paramValues = ref<Record<string, Record<string, string>>>(initParams);
const scheduleForm = ref({
  autoCheckinEnabled: Boolean(props.config.autoCheckinEnabled),
  checkinCron: props.config.checkinCron || props.channelMeta.defaultCheckinCron,
  autoClaimEnabled: Boolean(props.config.autoClaimEnabled),
  claimCron: props.config.claimCron || props.channelMeta.defaultClaimCron,
});

watch(
  () => props.config,
  (cfg) => {
    if (!cfg) return;
    scheduleForm.value = {
      autoCheckinEnabled: Boolean(cfg.autoCheckinEnabled),
      checkinCron: cfg.checkinCron || props.channelMeta.defaultCheckinCron,
      autoClaimEnabled: Boolean(cfg.autoClaimEnabled),
      claimCron: cfg.claimCron || props.channelMeta.defaultClaimCron,
    };
  },
  { deep: true }
);

async function runActivity(act: any, batchAll: boolean) {
  runningId.value = `${act.id}-${batchAll ? 'all' : 'one'}`;
  try {
    const accountId = batchAll ? null : selectedAccountId.value || props.accounts[0]?.id || null;
    if (!batchAll && !accountId) {
      emit('notify', '请先在本专区添加账号');
      return;
    }
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/activities/${act.id}/run`, {
      method: 'POST',
      body: JSON.stringify({
        accountId,
        params: paramValues.value[act.id] || {},
      }),
    });
    if (res.batch) {
      lastResults.value = res.results || [];
      const okCnt = lastResults.value.filter((r: any) => r.success).length;
      emit('notify', `${act.name} 批量执行完成：成功 ${okCnt}/${lastResults.value.length}`);
    } else {
      lastResults.value = [{ accountId, accountName: props.accounts.find((a) => a.id === accountId)?.name || accountId, ...res.result }];
      emit('notify', `${act.name}: ${res.result?.message || '已完成'}`);
    }
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  } finally {
    runningId.value = '';
  }
}

async function saveSchedule() {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/config`, {
      method: 'PATCH',
      body: JSON.stringify(scheduleForm.value),
    });
    emit('notify', `${props.channelMeta.name} 专属定时排程已保存（北京时间）`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}
</script>

<template>
  <div>
    <div class="card">
      <div class="card-header">
        <div>
          <div class="card-title">⏰ {{ channelMeta.name }} 独立定时自动签到 / 领取排程</div>
          <div style="font-size: 12px; color: var(--muted)">
            仅对本专区账号生效，且每个账号自动走其各自绑定的代理节点（北京时间 Asia/Shanghai）
          </div>
        </div>
        <button class="btn primary sm" @click="saveSchedule">保存定时配置</button>
      </div>
      <div class="grid-2">
        <div class="row" style="background: var(--bg); padding: 10px; border-radius: 8px; border: 1px solid var(--border)">
          <label class="row" style="cursor: pointer">
            <input type="checkbox" v-model="scheduleForm.autoCheckinEnabled" />
            <span>开启自动签到</span>
          </label>
          <input v-model="scheduleForm.checkinCron" class="input mono" style="width: 150px" placeholder="5 9 * * *" />
        </div>
        <div class="row" style="background: var(--bg); padding: 10px; border-radius: 8px; border: 1px solid var(--border)">
          <label class="row" style="cursor: pointer">
            <input type="checkbox" v-model="scheduleForm.autoClaimEnabled" />
            <span>开启自动每日/活动领取</span>
          </label>
          <input v-model="scheduleForm.claimCron" class="input mono" style="width: 150px" placeholder="10 9 * * *" />
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">🎁 {{ channelMeta.name }} 专属活动与签到面板（零别家杂项）</div>
        <div class="row">
          <span style="font-size: 12px; color: var(--muted)">单号测试目标：</span>
          <select v-model="selectedAccountId" class="select" style="width: 220px">
            <option value="">默认第一个账号</option>
            <option v-for="acc in accounts" :key="acc.id" :value="acc.id">{{ acc.name }}</option>
          </select>
        </div>
      </div>

      <div class="grid-2">
        <div
          v-for="act in channelMeta.activities"
          :key="act.id"
          style="background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; padding: 14px"
        >
          <div class="row" style="justify-content: space-between; margin-bottom: 6px">
            <strong>{{ act.name }}</strong>
            <span class="pill blue">{{ act.category }}</span>
          </div>
          <p style="font-size: 12px; color: var(--muted); margin-bottom: 10px">{{ act.description }}</p>

          <div v-if="act.parameters?.length" style="margin-bottom: 10px">
            <div v-for="p in act.parameters" :key="p.key" class="field" style="margin-bottom: 6px">
              <label>{{ p.label }}</label>
              <input
                v-model="paramValues[act.id][p.key]"
                class="input mono"
                :placeholder="p.placeholder || ''"
              />
            </div>
          </div>

          <div class="row">
            <button
              class="btn primary sm"
              :disabled="runningId !== ''"
              @click="runActivity(act, false)"
            >
              {{ runningId === `${act.id}-one` ? '走代理执行中...' : '单号执行' }}
            </button>
            <button
              v-if="act.supportsBatch"
              class="btn success sm"
              :disabled="runningId !== ''"
              @click="runActivity(act, true)"
            >
              {{ runningId === `${act.id}-all` ? '全号批跑中...' : '本专区全号一键执行' }}
            </button>
          </div>
        </div>
      </div>

      <div v-if="lastResults.length > 0" style="margin-top: 16px">
        <div style="font-size: 13px; font-weight: 600; margin-bottom: 8px">最近执行回执</div>
        <div
          v-for="(r, idx) in lastResults"
          :key="idx"
          class="row"
          style="padding: 8px 10px; background: var(--bg); border-radius: 6px; margin-bottom: 6px; border: 1px solid var(--border)"
        >
          <span class="pill" :class="r.success ? 'green' : 'red'">{{ r.success ? '成功' : '失败' }}</span>
          <strong>{{ r.accountName }}</strong>
          <span style="color: var(--muted)">{{ r.message }}</span>
          <span v-if="r.rewardSummary" class="pill amber">{{ r.rewardSummary }}</span>
        </div>
      </div>
    </div>
  </div>
</template>
