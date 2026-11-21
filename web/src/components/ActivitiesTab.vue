<script setup lang="ts">
import { ref, watch } from 'vue';
import { apiFetch } from '../api/client';
import Icon from './Icon.vue';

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

const categoryLabel: Record<string, { label: string; cls: string }> = {
  checkin: { label: '每日签到', cls: 'green' },
  claim: { label: '套餐领取', cls: 'amber' },
  growth: { label: '活动任务', cls: 'purple' },
  quota: { label: '余额配额', cls: 'blue' },
  maintenance: { label: '辅助工具', cls: '' },
};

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
      lastResults.value = [
        {
          accountId,
          accountName: props.accounts.find((a) => a.id === accountId)?.name || accountId,
          ...res.result,
        },
      ];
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
    emit('notify', `${props.channelMeta.name} 定时排程已保存（北京时间）`);
    emit('refresh');
  } catch (err: any) {
    emit('notify', err.message);
  }
}
</script>

<template>
  <div>
    <section class="panel">
      <div class="panel-header">
        <div>
          <div class="panel-title">{{ channelMeta.name }} 独立定时排程（北京时间）</div>
          <div class="panel-subtitle">定时任务严格走每个账号各自绑定的代理节点（含 socks5h），绝不串渠道</div>
        </div>
        <button class="btn primary sm" @click="saveSchedule">保存定时配置</button>
      </div>
      <div class="panel-body">
        <div class="grid-2">
          <div class="sub-card">
            <div class="row" style="justify-content: space-between">
              <label class="row" style="cursor: pointer; font-weight: 600; color: var(--ink)">
                <input type="checkbox" v-model="scheduleForm.autoCheckinEnabled" />
                <span>开启本专区自动签到</span>
              </label>
              <input
                v-model="scheduleForm.checkinCron"
                class="input mono"
                style="width: 145px; padding: 5px 8px"
              />
            </div>
            <div class="row">
              <span style="font-size: 11px; color: var(--muted)">快捷预设：</span>
              <button class="btn sm" @click="scheduleForm.checkinCron = '5 9 * * *'">09:05</button>
              <button class="btn sm" @click="scheduleForm.checkinCron = '1 19 * * *'">19:01</button>
              <button class="btn sm" @click="scheduleForm.checkinCron = '5 0 * * *'">00:05</button>
            </div>
          </div>

          <div class="sub-card">
            <div class="row" style="justify-content: space-between">
              <label class="row" style="cursor: pointer; font-weight: 600; color: var(--ink)">
                <input type="checkbox" v-model="scheduleForm.autoClaimEnabled" />
                <span>开启本专区自动每日 / 活动领取</span>
              </label>
              <input
                v-model="scheduleForm.claimCron"
                class="input mono"
                style="width: 145px; padding: 5px 8px"
              />
            </div>
            <div class="row">
              <span style="font-size: 11px; color: var(--muted)">快捷预设：</span>
              <button class="btn sm" @click="scheduleForm.claimCron = '10 9 * * *'">09:10</button>
              <button class="btn sm" @click="scheduleForm.claimCron = '5 19 * * *'">19:05</button>
              <button class="btn sm" @click="scheduleForm.claimCron = '0 */12 * * *'">每12h</button>
            </div>
          </div>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-header">
        <div>
          <div class="panel-title">{{ channelMeta.name }} 专属签到与活动中心</div>
          <div class="panel-subtitle">此页仅包含本专区独有活动接口，不与其他客户端聚合</div>
        </div>
        <div class="row">
          <span style="font-size: 12px; color: var(--muted)">单号目标：</span>
          <select v-model="selectedAccountId" class="select" style="width: 210px; padding: 5px 8px">
            <option value="">默认第一个启用账号</option>
            <option v-for="acc in accounts" :key="acc.id" :value="acc.id">{{ acc.name }}</option>
          </select>
        </div>
      </div>

      <div class="panel-body">
        <div class="grid-2">
          <div v-for="act in channelMeta.activities" :key="act.id" class="sub-card">
            <div>
              <div class="row" style="justify-content: space-between; margin-bottom: 6px">
                <strong style="font-size: 14px; color: var(--ink)">{{ act.name }}</strong>
                <span class="pill" :class="categoryLabel[act.category]?.cls || 'blue'">
                  {{ categoryLabel[act.category]?.label || act.category }}
                </span>
              </div>
              <p style="font-size: 12px; color: var(--muted)">{{ act.description }}</p>

              <div v-if="act.parameters?.length" style="margin-top: 10px">
                <div v-for="p in act.parameters" :key="p.key" class="field" style="margin-bottom: 6px">
                  <label>{{ p.label }}</label>
                  <input
                    v-model="paramValues[act.id][p.key]"
                    class="input mono"
                    :placeholder="p.placeholder || ''"
                  />
                </div>
              </div>
            </div>

            <div class="row" style="padding-top: 4px">
              <button
                class="btn sm"
                :disabled="runningId !== ''"
                @click="runActivity(act, false)"
              >
                <Icon name="play" :size="12" />
                {{ runningId === `${act.id}-one` ? '执行中...' : '单号执行' }}
              </button>
              <button
                v-if="act.supportsBatch"
                class="btn success sm"
                :disabled="runningId !== ''"
                @click="runActivity(act, true)"
              >
                <Icon name="zap" :size="12" />
                {{ runningId === `${act.id}-all` ? '全号批跑中...' : '全号一键执行' }}
              </button>
            </div>
          </div>
        </div>

        <div v-if="lastResults.length > 0" style="margin-top: 18px">
          <div style="font-size: 13px; font-weight: 700; color: var(--ink); margin-bottom: 8px">
            最近一次执行回执
          </div>
          <div
            v-for="(r, idx) in lastResults"
            :key="idx"
            class="row"
            style="
              padding: 9px 12px;
              background: var(--surface-subtle);
              border-radius: 8px;
              margin-bottom: 6px;
              border: 1px solid var(--border);
            "
          >
            <span class="pill" :class="r.success ? 'green' : 'red'">{{ r.success ? '成功' : '失败' }}</span>
            <strong style="color: var(--ink)">{{ r.accountName }}</strong>
            <span style="color: var(--muted); flex: 1">{{ r.message }}</span>
            <span v-if="r.rewardSummary" class="pill amber">{{ r.rewardSummary }}</span>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
