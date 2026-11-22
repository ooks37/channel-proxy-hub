<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { apiFetch } from '../api/client';
import { triggerAliyunCaptcha, type AliyunCaptchaConfig } from '../utils/aliyun-captcha';
import Icon from './Icon.vue';

const props = defineProps<{ channelMeta: any; accounts: any[]; config: any }>();
const emit = defineEmits<{ (e: 'refresh'): void; (e: 'notify', msg: string): void }>();

const selectedAccountId = ref<string>('');
const runningId = ref<string>('');
const lastResults = ref<any[]>([]);
const captchaPoolStats = ref<any>(null);
const captchaBusy = ref(false);

const isZCode = computed(
  () => props.channelMeta.id === 'zcode-cn' || props.channelMeta.id === 'zcode-intl'
);
const hasClaimActivity = computed(() =>
  (props.channelMeta.activities || []).some((a: any) => a.category === 'claim')
);
const defaultEnabledAccount = computed(
  () => props.accounts.find((a) => a.enabled) || props.accounts[0] || null
);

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
  extraSchedules: Array.isArray(props.config.extraSchedules)
    ? props.config.extraSchedules.map((x: any) => ({ ...x }))
    : ([] as Array<{ activityId: string; cron: string; enabled: boolean }>),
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
      extraSchedules: Array.isArray(cfg.extraSchedules)
        ? cfg.extraSchedules.map((x: any) => ({ ...x }))
        : [],
    };
  },
  { deep: true }
);

function addExtraSchedule() {
  const firstAct = props.channelMeta.activities?.[0]?.id || '';
  scheduleForm.value.extraSchedules.push({
    activityId: firstAct,
    cron: '15 9 * * *',
    enabled: true,
  });
}

function removeExtraSchedule(idx: number) {
  scheduleForm.value.extraSchedules.splice(idx, 1);
}

const categoryLabel: Record<string, { label: string; cls: string }> = {
  checkin: { label: '每日签到', cls: 'green' },
  claim: { label: '套餐领取', cls: 'amber' },
  growth: { label: '活动任务', cls: 'purple' },
  quota: { label: '余额配额', cls: 'blue' },
  maintenance: { label: '辅助工具', cls: '' },
};

async function loadCaptchaPool() {
  if (!isZCode.value) return;
  try {
    captchaPoolStats.value = await apiFetch('/api/zcode/captcha');
  } catch {
    // ignore
  }
}

async function resolveCaptchaConfig(accountId?: string | null): Promise<AliyunCaptchaConfig> {
  if (captchaPoolStats.value?.config?.prefix && captchaPoolStats.value?.config?.sceneId) {
    return captchaPoolStats.value.config;
  }
  const aid = accountId || selectedAccountId.value || defaultEnabledAccount.value?.id;
  if (!aid) {
    throw new Error('请先在当前专区添加至少一个 ZCode 账号以拉取阿里云验证码配置');
  }
  const res = await apiFetch(`/api/channels/${props.channelMeta.id}/activities/get_captcha_config/run`, {
    method: 'POST',
    body: JSON.stringify({ accountId: aid }),
  });
  const d = res.result?.data || {};
  if (!d.prefix || !d.sceneId) {
    throw new Error('上游未返回有效的阿里云验证码 prefix/sceneId');
  }
  return { enabled: true, prefix: d.prefix, sceneId: d.sceneId, region: d.region || 'cn' };
}

async function mintCaptchaToPool() {
  captchaBusy.value = true;
  try {
    const cfg = await resolveCaptchaConfig();
    emit('notify', '正在拉起阿里云滑块验证码，请在弹窗中完成验证…');
    const verified = await triggerAliyunCaptcha(cfg);
    await apiFetch('/api/zcode/captcha', {
      method: 'POST',
      body: JSON.stringify({ param: verified.param, region: verified.region }),
    });
    await loadCaptchaPool();
    emit('notify', '滑块验证通过！已写入 ZCode 验证码池（有效期 120 秒）');
  } catch (err: any) {
    emit('notify', `验证码获取失败：${err.message}`);
  } finally {
    captchaBusy.value = false;
  }
}

async function runActivity(act: any, batchAll: boolean, overrideParams?: Record<string, string>) {
  runningId.value = `${act.id}-${batchAll ? 'all' : 'one'}`;
  try {
    const accountId = batchAll ? null : selectedAccountId.value || defaultEnabledAccount.value?.id || null;
    if (!batchAll && !accountId) {
      emit('notify', '请先在本专区添加启用账号');
      return;
    }
    const mergedParams = {
      ...(paramValues.value[act.id] || {}),
      ...(overrideParams || {}),
    };
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/activities/${act.id}/run`, {
      method: 'POST',
      body: JSON.stringify({
        accountId,
        params: mergedParams,
      }),
    });

    // Interactive Aliyun Captcha auto-popup & retry when ZCode returns code=3007
    if (!res.batch && res.result?.data?.code === 3007 && isZCode.value && !overrideParams?.captchaVerifyParam) {
      emit('notify', '上游返回 3007 需要阿里云滑块验证，正在自动弹出验证窗口…');
      const cfg: AliyunCaptchaConfig = res.result.data.captchaConfig?.prefix
        ? res.result.data.captchaConfig
        : await resolveCaptchaConfig(accountId);
      const verified = await triggerAliyunCaptcha(cfg);
      if (paramValues.value[act.id]) {
        paramValues.value[act.id].captchaVerifyParam = verified.param;
        paramValues.value[act.id].captchaRegion = verified.region;
      }
      await runActivity(act, false, {
        captchaVerifyParam: verified.param,
        captchaRegion: verified.region,
      });
      await loadCaptchaPool();
      return;
    }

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
    if (isZCode.value) await loadCaptchaPool();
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

onMounted(loadCaptchaPool);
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
        <div :class="hasClaimActivity ? 'grid-2' : ''">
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

          <div v-if="hasClaimActivity" class="sub-card">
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

        <div style="margin-top: 12px">
          <div class="row" style="justify-content: space-between; margin-bottom: 6px">
            <span style="font-size: 12px; font-weight: 600; color: var(--ink-secondary)">
              自定义扩展排程（支持猫猫旅行 / 成长任务 / 额度同步 / 保活等任意活动）
            </span>
            <button type="button" class="btn sm" @click="addExtraSchedule">
              <Icon name="plus" :size="12" />
              新增扩展定时任务
            </button>
          </div>
          <div
            v-for="(ex, idx) in scheduleForm.extraSchedules"
            :key="idx"
            class="row"
            style="margin-bottom: 6px; padding: 6px 10px; background: var(--surface-subtle); border: 1px solid var(--border); border-radius: 8px"
          >
            <input type="checkbox" v-model="ex.enabled" />
            <select v-model="ex.activityId" class="select" style="width: 240px; padding: 4px 8px; font-size: 12px">
              <option v-for="act in channelMeta.activities" :key="act.id" :value="act.id">
                {{ act.name }} ({{ act.id }})
              </option>
            </select>
            <input v-model="ex.cron" class="input mono" style="width: 145px; padding: 4px 8px" placeholder="15 9 * * *" />
            <button type="button" class="btn sm danger" @click="removeExtraSchedule(idx)">删</button>
          </div>
        </div>
      </div>
    </section>

    <!-- ZCode Aliyun Captcha Token Pool Banner -->
    <section v-if="isZCode" class="panel">
      <div class="panel-header">
        <div>
          <div class="panel-title">ZCode 阿里云滑块验证码池（CN / 国际通用，120s TTL）</div>
          <div class="panel-subtitle">
            领取套餐遇 3007 时自动拉起阿里云 V3 滑块并重试；也可提前补充令牌供 start-plan 通道或批量领取消费
          </div>
        </div>
        <div class="row">
          <span class="pill" :class="(captchaPoolStats?.ready || 0) > 0 ? 'green' : 'amber'">
            就绪令牌：{{ captchaPoolStats?.ready ?? 0 }}
          </span>
          <span v-if="captchaPoolStats?.required" class="pill red">当前强制验签</span>
          <button class="btn sm" @click="loadCaptchaPool">刷新状态</button>
          <button class="btn primary sm" :disabled="captchaBusy" @click="mintCaptchaToPool">
            {{ captchaBusy ? '拉起滑块中...' : '滑块补充 1 枚验证码' }}
          </button>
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
            <option v-for="acc in accounts" :key="acc.id" :value="acc.id">
              {{ acc.name }}{{ acc.enabled ? '' : '（已停用）' }}
            </option>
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
            style="
              padding: 10px 12px;
              background: var(--surface-subtle);
              border-radius: 8px;
              margin-bottom: 6px;
              border: 1px solid var(--border);
            "
          >
            <div class="row">
              <span class="pill" :class="r.success ? 'green' : 'red'">{{ r.success ? '成功' : '失败' }}</span>
              <strong style="color: var(--ink)">{{ r.accountName }}</strong>
              <span style="color: var(--muted); flex: 1">{{ r.message }}</span>
              <span v-if="r.rewardSummary" class="pill amber">{{ r.rewardSummary }}</span>
            </div>
            <details v-if="r.data" style="margin-top: 6px">
              <summary style="font-size: 11px; color: var(--accent); cursor: pointer">查看原始回包 JSON</summary>
              <pre class="code-block" style="margin-top: 6px; max-height: 220px; overflow: auto; font-size: 11px">{{ JSON.stringify(r.data, null, 2) }}</pre>
            </details>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
