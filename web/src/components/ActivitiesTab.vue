<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { apiFetch } from '../api/client';
import { triggerAliyunCaptcha, type AliyunCaptchaConfig } from '../utils/aliyun-captcha';
import { formatNumber } from '../utils/clipboard';
import Icon from './Icon.vue';

const props = defineProps<{ channelMeta: any; accounts: any[]; config: any }>();
const emit = defineEmits<{ (e: 'refresh'): void; (e: 'notify', msg: string): void }>();

type ViewMode = 'todo-overview' | 'account-detail';
type OverviewFilter = 'all' | 'pending-today' | 'has-failed' | 'done-today';
type DetailStatusFilter = 'all' | 'done-today' | 'pending-today' | 'failed';

interface LatestActivityRecord {
  id?: number;
  accountId: string;
  accountName: string;
  activityId: string;
  activityName: string;
  success: boolean;
  alreadyCompleted: boolean;
  rewardSummary: string | null;
  message: string;
  rawDetail: Record<string, any> | null;
  createdAt: number;
  isToday: boolean;
}

interface ActivityPreviewRecord {
  activityId: string;
  status: 'claimable' | 'completed' | 'ineligible' | 'unknown' | 'error';
  label: string;
  detail: string;
  rewardHint?: string;
  items?: Array<{ name: string; passed: boolean; status: string; detail: string }>;
  checkedAt: number;
}

const viewMode = ref<ViewMode>('todo-overview');
const overviewFilter = ref<OverviewFilter>('all');
const accountSearch = ref('');
const selectedAccountId = ref<string>('');
const detailStatusFilter = ref<DetailStatusFilter>('all');

const showScheduleDrawer = ref(false);
const expandedCardDetail = ref<Record<string, string>>({});
const expandedParamIds = ref<Set<string>>(new Set());
const expandedJsonIds = ref<Set<string>>(new Set());

const latestByAccount = ref<Record<string, Record<string, LatestActivityRecord>>>({});
const previewsByAccount = ref<Record<string, Record<string, ActivityPreviewRecord>>>({});
const supportsPreview = ref(false);
const previewingKey = ref<string>('');
const loadingLatest = ref(false);
const runningKey = ref<string>('');
const batchProgress = ref<string>('');
const captchaPoolStats = ref<any>(null);
const captchaBusy = ref(false);

const activities = computed<any[]>(() => props.channelMeta.activities || []);

function isProbeActivity(act: any): boolean {
  return (
    act.category === 'quota' ||
    act.category === 'maintenance' ||
    act.id.includes('probe_balance') ||
    act.id.includes('get_activity_status') ||
    act.id.includes('preview_plans') ||
    act.id.includes('user_profile') ||
    act.id.includes('get_captcha_config')
  );
}

/** Actionable daily/growth/claim activities ("today's tasks that need to be DONE") */
const actionableActivities = computed(() => {
  const list = activities.value.filter((a) => !isProbeActivity(a));
  return list.length > 0 ? list : activities.value;
});

/** Read-only status / balance / quota probes */
const probeActivities = computed(() => activities.value.filter(isProbeActivity));

const isZCode = computed(
  () => props.channelMeta.id === 'zcode-cn' || props.channelMeta.id === 'zcode-intl'
);
const hasClaimActivity = computed(() =>
  activities.value.some((a: any) => a.category === 'claim')
);

const categoryLabel: Record<string, { label: string; cls: string }> = {
  checkin: { label: '签到', cls: 'green' },
  claim: { label: '领取', cls: 'amber' },
  growth: { label: '成长', cls: 'purple' },
  quota: { label: '探测/余额', cls: 'blue' },
  maintenance: { label: '配置', cls: '' },
};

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

watch(
  () => props.accounts,
  (accs) => {
    if (!accs.length) {
      selectedAccountId.value = '';
      return;
    }
    if (!accs.some((a) => a.id === selectedAccountId.value)) {
      selectedAccountId.value = (accs.find((a) => a.enabled) || accs[0]).id;
    }
  },
  { immediate: true }
);

function getRecord(accountId: string, activityId: string): LatestActivityRecord | null {
  return latestByAccount.value[accountId]?.[activityId] ?? null;
}

function getPreview(accountId: string, activityId: string): ActivityPreviewRecord | null {
  return previewsByAccount.value[accountId]?.[activityId] ?? null;
}

/**
 * Exact Today status for actionable activities (merges Beijing-today execution log + live read-only eligibility preview):
 * - 'done-today': succeeded TODAY or upstream preview confirms already completed
 * - 'claimable': upstream read-only preview confirms claimable/actionable right now!
 * - 'ineligible': upstream read-only preview confirms ended / in-transit / not unlocked (skip!)
 * - 'failed-today': attempted TODAY and failed
 * - 'not-done-today': never run today & not yet previewed as completed/ineligible
 */
function getActionTodayState(
  accountId: string,
  activityId: string
): 'done-today' | 'claimable' | 'ineligible' | 'failed-today' | 'not-done-today' {
  const rec = getRecord(accountId, activityId);
  const pv = getPreview(accountId, activityId);
  const pvNewerThanRec = Boolean(pv && (!rec || !rec.isToday || pv.checkedAt >= rec.createdAt));

  if (pv && pvNewerThanRec) {
    if (pv.status === 'completed') return 'done-today';
    if (pv.status === 'claimable') return 'claimable';
    if (pv.status === 'ineligible') return 'ineligible';
  }
  if (!rec || !rec.isToday) return 'not-done-today';
  return rec.success ? 'done-today' : 'failed-today';
}

/** For probe activities (quota/status), show latest pass/fail/untested */
function getProbeState(accountId: string, activityId: string): 'passed' | 'failed' | 'untested' {
  const rec = getRecord(accountId, activityId);
  if (!rec) return 'untested';
  return rec.success ? 'passed' : 'failed';
}

function extractSubItems(rec: LatestActivityRecord | null, pv?: ActivityPreviewRecord | null): Array<{
  name: string;
  passed: boolean;
  status: string;
  detail?: string;
}> {
  if (pv && Array.isArray(pv.items) && pv.items.length > 0 && (!rec || pv.checkedAt >= rec.createdAt)) {
    return pv.items.filter((x: any) => x && typeof x.name === 'string');
  }
  const raw = rec?.rawDetail;
  if (!raw || !Array.isArray(raw.items)) return [];
  return raw.items.filter((x: any) => x && typeof x.name === 'string');
}

function getAccountTodayProgress(accountId: string) {
  const doneActs: any[] = [];
  const claimableActs: any[] = [];
  const ineligibleActs: any[] = [];
  const failedActs: any[] = [];
  const notDoneActs: any[] = [];

  for (const act of actionableActivities.value) {
    const st = getActionTodayState(accountId, act.id);
    if (st === 'done-today') doneActs.push(act);
    else if (st === 'claimable') claimableActs.push(act);
    else if (st === 'ineligible') ineligibleActs.push(act);
    else if (st === 'failed-today') failedActs.push(act);
    else notDoneActs.push(act);
  }
  const missingActs = [...failedActs, ...claimableActs, ...notDoneActs];
  return {
    total: actionableActivities.value.length,
    doneActs,
    claimableActs,
    ineligibleActs,
    failedActs,
    notDoneActs,
    missingActs,
    allDoneToday: actionableActivities.value.length > 0 && missingActs.length === 0,
  };
}

/** Accounts sorted so accounts WITH undone/failed activities today ALWAYS appear FIRST! */
const accountsWithProgress = computed(() => {
  return props.accounts
    .map((acc) => ({
      acc,
      progress: getAccountTodayProgress(acc.id),
    }))
    .sort((a, b) => {
      // Failed first, then undone today, then done today
      const rankA = a.progress.failedActs.length > 0 ? 0 : a.progress.missingActs.length > 0 ? 1 : 2;
      const rankB = b.progress.failedActs.length > 0 ? 0 : b.progress.missingActs.length > 0 ? 1 : 2;
      if (rankA !== rankB) return rankA - rankB;
      return b.progress.missingActs.length - a.progress.missingActs.length;
    });
});

const channelTodaySummary = computed(() => {
  let doneAccounts = 0;
  let pendingAccounts = 0;
  let failedAccounts = 0;
  let totalMissingItems = 0;
  let totalFailedItems = 0;

  for (const item of accountsWithProgress.value) {
    if (item.progress.allDoneToday) doneAccounts++;
    else pendingAccounts++;
    if (item.progress.failedActs.length > 0) failedAccounts++;
    totalMissingItems += item.progress.missingActs.length;
    totalFailedItems += item.progress.failedActs.length;
  }
  return {
    totalAccounts: props.accounts.length,
    doneAccounts,
    pendingAccounts,
    failedAccounts,
    totalMissingItems,
    totalFailedItems,
  };
});

const filteredOverviewAccounts = computed(() => {
  const q = accountSearch.value.trim().toLowerCase();
  return accountsWithProgress.value.filter(({ acc, progress }) => {
    if (q && !String(acc.name || '').toLowerCase().includes(q) && !String(acc.id || '').toLowerCase().includes(q)) {
      return false;
    }
    if (overviewFilter.value === 'pending-today') return progress.missingActs.length > 0;
    if (overviewFilter.value === 'has-failed') return progress.failedActs.length > 0;
    if (overviewFilter.value === 'done-today') return progress.allDoneToday;
    return true;
  });
});

const selectedAccount = computed(
  () => props.accounts.find((a) => a.id === selectedAccountId.value) || props.accounts[0] || null
);

const selectedAccountProgress = computed(() =>
  selectedAccount.value
    ? getAccountTodayProgress(selectedAccount.value.id)
    : {
        total: 0,
        doneActs: [],
        claimableActs: [],
        ineligibleActs: [],
        failedActs: [],
        notDoneActs: [],
        missingActs: [],
        allDoneToday: false,
      }
);

const filteredDetailActivities = computed(() => {
  const acc = selectedAccount.value;
  if (!acc) return activities.value;
  return activities.value.filter((act) => {
    if (detailStatusFilter.value === 'all') return true;
    const rec = getRecord(acc.id, act.id);
    if (isProbeActivity(act)) {
      if (detailStatusFilter.value === 'done-today') return Boolean(rec?.success);
      if (detailStatusFilter.value === 'failed') return Boolean(rec && !rec.success);
      return !rec;
    }
    const st = getActionTodayState(acc.id, act.id);
    if (detailStatusFilter.value === 'done-today') return st === 'done-today';
    if (detailStatusFilter.value === 'failed') return st === 'failed-today';
    return st !== 'done-today';
  });
});

function fmtShortTime(ms?: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  const hhmm = d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `今日 ${hhmm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
}

function toggleSetItem(setRef: typeof expandedParamIds, key: string) {
  const next = new Set(setRef.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  setRef.value = next;
}

function toggleCardActivityDetail(accountId: string, activityId: string) {
  if (expandedCardDetail.value[accountId] === activityId) {
    const next = { ...expandedCardDetail.value };
    delete next[accountId];
    expandedCardDetail.value = next;
  } else {
    expandedCardDetail.value = { ...expandedCardDetail.value, [accountId]: activityId };
  }
}

function openAccountDetail(accountId: string) {
  selectedAccountId.value = accountId;
  viewMode.value = 'account-detail';
}

async function loadLatestActivities() {
  loadingLatest.value = true;
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/activities`);
    latestByAccount.value = res.latestByAccount || {};
    previewsByAccount.value = res.previewsByAccount || {};
    supportsPreview.value = Boolean(res.supportsPreview);
  } catch {
    // ignore
  } finally {
    loadingLatest.value = false;
  }
}

async function runPreviewEligibility(accountId?: string) {
  if (previewingKey.value || runningKey.value) return;
  previewingKey.value = accountId || 'all';
  try {
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/activities/preview`, {
      method: 'POST',
      body: JSON.stringify(accountId ? { accountId } : {}),
    });
    previewsByAccount.value = res.previewsByAccount || {};
    supportsPreview.value = Boolean(res.supportsPreview);
    const updated: Record<string, Record<string, ActivityPreviewRecord>> = res.updatedPreviews || {};
    let claimable = 0;
    let completed = 0;
    let ineligible = 0;
    for (const accMap of Object.values(updated)) {
      for (const pv of Object.values(accMap || {})) {
        if (pv.status === 'claimable') claimable++;
        else if (pv.status === 'completed') completed++;
        else if (pv.status === 'ineligible') ineligible++;
      }
    }
    emit(
      'notify',
      `可领状态探测完成（只查不领）：可领 ${claimable} 项 · 已领完 ${completed} 项 · 暂不可领/已结束 ${ineligible} 项`
    );
  } catch (err: any) {
    emit('notify', `探测可领状态失败：${err.message}`);
  } finally {
    previewingKey.value = '';
  }
}

async function loadCaptchaPool() {
  if (!isZCode.value) return;
  try {
    const region = props.channelMeta.region === 'intl' ? 'intl' : 'cn';
    captchaPoolStats.value = await apiFetch(`/api/zcode/captcha?region=${region}`);
  } catch {
    // ignore
  }
}

async function resolveCaptchaConfig(accountId?: string | null): Promise<AliyunCaptchaConfig> {
  if (captchaPoolStats.value?.config?.prefix && captchaPoolStats.value?.config?.sceneId) {
    return captchaPoolStats.value.config;
  }
  const aid = accountId || selectedAccount.value?.id || props.accounts[0]?.id;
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
  return {
    enabled: true,
    prefix: d.prefix,
    sceneId: d.sceneId,
    region: d.region || (props.channelMeta.region === 'intl' ? 'ga' : 'cn'),
  };
}

async function mintCaptchaToPool() {
  captchaBusy.value = true;
  try {
    const cfg = await resolveCaptchaConfig();
    emit('notify', '正在拉起阿里云滑块验证码，请在弹窗中完成验证…');
    const verified = await triggerAliyunCaptcha(cfg);
    await apiFetch('/api/zcode/captcha', {
      method: 'POST',
      body: JSON.stringify({
        param: verified.param,
        region: verified.region,
        bucket: props.channelMeta.region === 'intl' ? 'intl' : 'cn',
      }),
    });
    await loadCaptchaPool();
    emit('notify', '滑块验证通过！已写入对应区域 ZCode 验证码池（有效期 120 秒）');
  } catch (err: any) {
    emit('notify', `验证码获取失败：${err.message}`);
  } finally {
    captchaBusy.value = false;
  }
}

function recordLocalResult(accountId: string, act: any, result: any) {
  const acc = props.accounts.find((a) => a.id === accountId);
  const nextAccMap = { ...(latestByAccount.value[accountId] || {}) };
  nextAccMap[act.id] = {
    accountId,
    accountName: acc?.name || accountId,
    activityId: act.id,
    activityName: act.name,
    success: Boolean(result?.success),
    alreadyCompleted: Boolean(result?.alreadyCompleted),
    rewardSummary: result?.rewardSummary || null,
    message: result?.message || (result?.success ? '执行成功' : '执行失败'),
    rawDetail: result?.data || null,
    createdAt: Date.now(),
    isToday: true,
  };
  latestByAccount.value = {
    ...latestByAccount.value,
    [accountId]: nextAccMap,
  };
}

async function runSingle(
  accountId: string,
  act: any,
  overrideParams?: Record<string, string>,
  silentNotify = false
): Promise<boolean> {
  runningKey.value = `${accountId}:${act.id}`;
  try {
    const mergedParams = {
      ...(paramValues.value[act.id] || {}),
      ...(overrideParams || {}),
    };
    const res = await apiFetch(`/api/channels/${props.channelMeta.id}/activities/${act.id}/run`, {
      method: 'POST',
      body: JSON.stringify({ accountId, params: mergedParams }),
    });

    if (res.result?.data?.code === 3007 && isZCode.value && !overrideParams?.captchaVerifyParam) {
      emit('notify', '上游返回 3007 需要阿里云滑块验证，正在自动弹出验证窗口…');
      const cfg: AliyunCaptchaConfig = res.result.data.captchaConfig?.prefix
        ? res.result.data.captchaConfig
        : await resolveCaptchaConfig(accountId);
      const verified = await triggerAliyunCaptcha(cfg);
      if (paramValues.value[act.id]) {
        paramValues.value[act.id].captchaVerifyParam = '';
        paramValues.value[act.id].captchaRegion = verified.region;
      }
      return await runSingle(
        accountId,
        act,
        {
          ...(res.result.data.planId ? { planId: String(res.result.data.planId) } : {}),
          captchaVerifyParam: verified.param,
          captchaRegion: verified.region,
        },
        silentNotify
      );
    }

    if (isZCode.value && paramValues.value[act.id]?.captchaVerifyParam) {
      paramValues.value[act.id].captchaVerifyParam = '';
    }

    recordLocalResult(accountId, act, res.result);
    if (!silentNotify) {
      const accName = props.accounts.find((a) => a.id === accountId)?.name || accountId;
      emit('notify', `[${accName}] ${act.name}：${res.result?.message || '已完成'}`);
    }
    return Boolean(res.result?.success);
  } catch (err: any) {
    recordLocalResult(accountId, act, { success: false, message: err.message || '请求失败' });
    if (!silentNotify) emit('notify', `${act.name} 失败：${err.message}`);
    return false;
  } finally {
    runningKey.value = '';
  }
}

async function runAccountMissingToday(acc: any) {
  if (runningKey.value) return;
  const missing = getAccountTodayProgress(acc.id).missingActs;
  if (!missing.length) {
    emit('notify', `[${acc.name}] 今日活动已全部完成`);
    return;
  }
  let ok = 0;
  let fail = 0;
  for (let i = 0; i < missing.length; i++) {
    const act = missing[i];
    batchProgress.value = `[${acc.name}] 补做未完成活动 (${i + 1}/${missing.length})：${act.name}`;
    const res = await runSingle(acc.id, act, undefined, true);
    if (res) ok++;
    else fail++;
  }
  batchProgress.value = '';
  if (isZCode.value) await loadCaptchaPool();
  await loadLatestActivities();
  emit('refresh');
  emit('notify', `[${acc.name}] 今日补做完成：✓ 成功 ${ok} 项，✗ 未过 ${fail} 项`);
}

async function runAccountProbes(acc: any) {
  if (runningKey.value) return;
  const list = probeActivities.value.length ? probeActivities.value : activities.value.slice(0, 1);
  let ok = 0;
  let fail = 0;
  for (let i = 0; i < list.length; i++) {
    const act = list[i];
    batchProgress.value = `[${acc.name}] 探测中 (${i + 1}/${list.length})：${act.name}`;
    const res = await runSingle(acc.id, act, undefined, true);
    if (res) ok++;
    else fail++;
  }
  batchProgress.value = '';
  await loadLatestActivities();
  emit('refresh');
  emit('notify', `[${acc.name}] 探测完成：✓ 通过 ${ok} 项，✗ 未过 ${fail} 项`);
}

/** One-click catch up ALL undone/failed activities across ALL enabled accounts in this channel */
async function runAllMissingAcrossChannel() {
  if (runningKey.value) return;
  const jobs: Array<{ acc: any; act: any }> = [];
  for (const { acc, progress } of accountsWithProgress.value) {
    if (!acc.enabled) continue;
    for (const act of progress.missingActs) {
      jobs.push({ acc, act });
    }
  }
  if (!jobs.length) {
    emit('notify', '所有启用账号今日活动已全部完成，无需补跑');
    return;
  }
  let ok = 0;
  let fail = 0;
  for (let i = 0; i < jobs.length; i++) {
    const { acc, act } = jobs[i];
    batchProgress.value = `全号补做 (${i + 1}/${jobs.length})：${acc.name} · ${act.name}`;
    const res = await runSingle(acc.id, act, undefined, true);
    if (res) ok++;
    else fail++;
  }
  batchProgress.value = '';
  if (isZCode.value) await loadCaptchaPool();
  await loadLatestActivities();
  emit('refresh');
  emit('notify', `全号补做完成：✓ 通过 ${ok} 项，✗ 失败 ${fail} 项`);
}

async function runAllProbesAcrossChannel() {
  if (runningKey.value) return;
  const targets = props.accounts.filter((a) => a.enabled);
  const accList = targets.length ? targets : props.accounts;
  const probes = probeActivities.value.length ? probeActivities.value : activities.value.slice(0, 1);
  const jobs: Array<{ acc: any; act: any }> = [];
  for (const acc of accList) {
    for (const act of probes) jobs.push({ acc, act });
  }
  if (!jobs.length) return;
  let ok = 0;
  let fail = 0;
  for (let i = 0; i < jobs.length; i++) {
    const { acc, act } = jobs[i];
    batchProgress.value = `全号探测 (${i + 1}/${jobs.length})：${acc.name} · ${act.name}`;
    const res = await runSingle(acc.id, act, undefined, true);
    if (res) ok++;
    else fail++;
  }
  batchProgress.value = '';
  await loadLatestActivities();
  emit('refresh');
  emit('notify', `全号探测完成：✓ 通过 ${ok} 项，✗ 未过 ${fail} 项`);
}

function addExtraSchedule() {
  const firstAct = activities.value[0]?.id || '';
  scheduleForm.value.extraSchedules.push({
    activityId: firstAct,
    cron: '15 9 * * *',
    enabled: true,
  });
}

function removeExtraSchedule(idx: number) {
  scheduleForm.value.extraSchedules.splice(idx, 1);
}

async function saveSchedule() {
  try {
    await apiFetch(`/api/channels/${props.channelMeta.id}/config`, {
      method: 'PATCH',
      body: JSON.stringify(scheduleForm.value),
    });
    emit('notify', `${props.channelMeta.name} 定时排程已保存（北京时间）`);
    emit('refresh');
    showScheduleDrawer.value = false;
  } catch (err: any) {
    emit('notify', err.message);
  }
}

onMounted(() => {
  void loadLatestActivities();
  void loadCaptchaPool();
});
</script>

<template>
  <div>
    <!-- Compact Control Header -->
    <section class="panel" style="margin-bottom: 12px">
      <div class="panel-header" style="flex-wrap: wrap; gap: 10px">
        <div class="row" style="gap: 10px; flex-wrap: wrap">
          <div class="segmented" role="tablist">
            <button
              type="button"
              class="seg-btn"
              :class="{ active: viewMode === 'todo-overview' }"
              @click="viewMode = 'todo-overview'"
            >
              <Icon name="check" :size="13" />
              <span>今日待办清单（按账号）</span>
              <span
                class="seg-count"
                :style="channelTodaySummary.pendingAccounts > 0 ? 'color: var(--amber)' : 'color: var(--emerald)'"
              >
                {{ channelTodaySummary.pendingAccounts > 0 ? `${channelTodaySummary.pendingAccounts}号未做完` : '全完成' }}
              </span>
            </button>
            <button
              type="button"
              class="seg-btn"
              :class="{ active: viewMode === 'account-detail' }"
              @click="viewMode = 'account-detail'"
            >
              <Icon name="users" :size="13" />
              <span>单号详情与参数</span>
            </button>
          </div>

          <span v-if="batchProgress" class="pill blue" style="font-size: 12px">
            {{ batchProgress }}
          </span>
        </div>

        <div class="row" style="gap: 6px; flex-wrap: wrap">
          <button
            type="button"
            class="btn sm"
            :class="{ primary: showScheduleDrawer }"
            @click="showScheduleDrawer = !showScheduleDrawer"
          >
            <Icon name="clock" :size="12" />
            <span>{{ scheduleForm.autoCheckinEnabled ? `定时 ${scheduleForm.checkinCron}` : '定时排程' }}</span>
          </button>

          <template v-if="isZCode">
            <span class="pill" :class="(captchaPoolStats?.ready || 0) > 0 ? 'green' : 'amber'">
              滑块池：{{ captchaPoolStats?.ready ?? 0 }}
            </span>
            <button type="button" class="btn sm" :disabled="captchaBusy" @click="mintCaptchaToPool">
              {{ captchaBusy ? '拉起滑块...' : '+1 滑块码' }}
            </button>
          </template>

          <button type="button" class="btn sm" :disabled="loadingLatest" @click="loadLatestActivities">
            <Icon name="refresh" :size="12" />
            刷新
          </button>
        </div>
      </div>

      <!-- Collapsible Schedule Configuration -->
      <div v-if="showScheduleDrawer" class="panel-body" style="border-top: 1px solid var(--border)">
        <div class="row" style="justify-content: space-between; margin-bottom: 10px">
          <div style="font-size: 13px; font-weight: 600; color: var(--ink)">
            {{ channelMeta.name }} 独立定时排程（北京时间，走各账号绑定代理并带随机抖动）
          </div>
          <button class="btn primary sm" @click="saveSchedule">保存定时配置</button>
        </div>
        <div :class="hasClaimActivity ? 'grid-2' : ''">
          <div class="sub-card">
            <div class="row" style="justify-content: space-between">
              <label class="row" style="cursor: pointer; font-weight: 600; color: var(--ink)">
                <input type="checkbox" v-model="scheduleForm.autoCheckinEnabled" />
                <span>自动签到</span>
              </label>
              <input v-model="scheduleForm.checkinCron" class="input mono" style="width: 135px; padding: 4px 8px" />
            </div>
            <div class="row" style="margin-top: 6px">
              <span style="font-size: 11px; color: var(--muted)">预设：</span>
              <button class="btn sm" @click="scheduleForm.checkinCron = '5 9 * * *'">09:05</button>
              <button class="btn sm" @click="scheduleForm.checkinCron = '1 19 * * *'">19:01</button>
              <button class="btn sm" @click="scheduleForm.checkinCron = '5 0 * * *'">00:05</button>
            </div>
          </div>

          <div v-if="hasClaimActivity" class="sub-card">
            <div class="row" style="justify-content: space-between">
              <label class="row" style="cursor: pointer; font-weight: 600; color: var(--ink)">
                <input type="checkbox" v-model="scheduleForm.autoClaimEnabled" />
                <span>自动每日 / 活动领取</span>
              </label>
              <input v-model="scheduleForm.claimCron" class="input mono" style="width: 135px; padding: 4px 8px" />
            </div>
            <div class="row" style="margin-top: 6px">
              <span style="font-size: 11px; color: var(--muted)">预设：</span>
              <button class="btn sm" @click="scheduleForm.claimCron = '10 9 * * *'">09:10</button>
              <button class="btn sm" @click="scheduleForm.claimCron = '5 19 * * *'">19:05</button>
              <button class="btn sm" @click="scheduleForm.claimCron = '0 */12 * * *'">每12h</button>
            </div>
          </div>
        </div>

        <div style="margin-top: 10px">
          <div class="row" style="justify-content: space-between; margin-bottom: 6px">
            <span style="font-size: 12px; color: var(--muted)">自定义扩展排程</span>
            <button type="button" class="btn sm" @click="addExtraSchedule">
              <Icon name="plus" :size="12" />
              新增扩展任务
            </button>
          </div>
          <div
            v-for="(ex, idx) in scheduleForm.extraSchedules"
            :key="idx"
            class="row"
            style="margin-bottom: 6px; padding: 6px 10px; background: var(--surface-subtle); border: 1px solid var(--border); border-radius: 8px"
          >
            <input type="checkbox" v-model="ex.enabled" />
            <select v-model="ex.activityId" class="select" style="width: 220px; padding: 4px 8px; font-size: 12px">
              <option v-for="act in activities" :key="act.id" :value="act.id">{{ act.name }}</option>
            </select>
            <input v-model="ex.cron" class="input mono" style="width: 135px; padding: 4px 8px" placeholder="15 9 * * *" />
            <button type="button" class="btn sm danger" @click="removeExtraSchedule(idx)">删</button>
          </div>
        </div>
      </div>
    </section>

    <section v-if="accounts.length === 0" class="panel">
      <div class="empty-state">
        <div class="empty-icon"><Icon name="users" :size="20" /></div>
        <div class="empty-title">{{ channelMeta.name }} 暂无账号</div>
        <div class="empty-desc">请先前往「账号与代理」标签页添加并绑定代理账号。</div>
      </div>
    </section>

    <!-- ══════════════════════════════════════════════════════════════════ -->
    <!-- VIEW 1 (DEFAULT): TODAY TODO BY ACCOUNT — 一眼看清哪个号、具体哪项没做 -->
    <!-- ══════════════════════════════════════════════════════════════════ -->
    <template v-else-if="viewMode === 'todo-overview'">
      <!-- Today Actionable Radar Banner -->
      <section class="panel" style="margin-bottom: 12px">
        <div
          class="panel-body"
          style="display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding: 12px 16px"
        >
          <div class="row" style="gap: 10px; flex-wrap: wrap">
            <span
              class="pill"
              style="font-size: 12px; padding: 4px 10px"
              :class="channelTodaySummary.pendingAccounts > 0 ? 'amber' : 'green'"
            >
              {{
                channelTodaySummary.pendingAccounts > 0
                  ? `今日还有 ${channelTodaySummary.pendingAccounts} 个号未做完（共缺 ${channelTodaySummary.totalMissingItems} 项）`
                  : `全部 ${channelTodaySummary.totalAccounts} 个号今日活动已做完`
              }}
            </span>
            <span class="pill green" style="font-size: 12px">
              ✓ 已全做：{{ channelTodaySummary.doneAccounts }} 号
            </span>
            <span
              v-if="channelTodaySummary.totalFailedItems > 0"
              class="pill red"
              style="font-size: 12px"
            >
              ✗ 今日失败：{{ channelTodaySummary.totalFailedItems }} 项
            </span>
          </div>

          <div class="row" style="gap: 8px; flex-wrap: wrap">
            <button
              v-if="supportsPreview"
              type="button"
              class="btn success sm"
              :disabled="runningKey !== '' || previewingKey !== ''"
              @click="runPreviewEligibility()"
            >
              <Icon name="search" :size="12" />
              {{ previewingKey === 'all' ? '探测可领状态中...' : '探测可领状态（只查不领）' }}
            </button>
            <button
              v-if="probeActivities.length > 0"
              type="button"
              class="btn sm"
              :disabled="runningKey !== '' || previewingKey !== ''"
              @click="runAllProbesAcrossChannel"
            >
              <Icon name="refresh" :size="12" />
              全号探测余额
            </button>
            <button
              type="button"
              class="btn primary sm"
              :disabled="runningKey !== '' || previewingKey !== '' || channelTodaySummary.totalMissingItems === 0"
              @click="runAllMissingAcrossChannel"
            >
              <Icon name="zap" :size="12" />
              一键补做所有未完成 ({{ channelTodaySummary.totalMissingItems }})
            </button>
          </div>
        </div>

        <!-- Account Status Filter Bar -->
        <div class="toolbar" style="flex-wrap: wrap; gap: 8px; padding: 8px 16px; border-top: 1px solid var(--border)">
          <div class="segmented">
            <button
              type="button"
              class="seg-btn"
              :class="{ active: overviewFilter === 'all' }"
              @click="overviewFilter = 'all'"
            >
              <span>全部账号</span>
              <span class="seg-count">{{ accounts.length }}</span>
            </button>
            <button
              type="button"
              class="seg-btn"
              :class="{ active: overviewFilter === 'pending-today' }"
              @click="overviewFilter = 'pending-today'"
            >
              <span>今日未做完</span>
              <span class="seg-count" style="color: var(--amber)">{{ channelTodaySummary.pendingAccounts }}</span>
            </button>
            <button
              type="button"
              class="seg-btn"
              :class="{ active: overviewFilter === 'has-failed' }"
              @click="overviewFilter = 'has-failed'"
            >
              <span>有失败项</span>
              <span class="seg-count" style="color: var(--rose)">{{ channelTodaySummary.failedAccounts }}</span>
            </button>
            <button
              type="button"
              class="seg-btn"
              :class="{ active: overviewFilter === 'done-today' }"
              @click="overviewFilter = 'done-today'"
            >
              <span>今日已全做</span>
              <span class="seg-count" style="color: var(--emerald)">{{ channelTodaySummary.doneAccounts }}</span>
            </button>
          </div>

          <input
            v-model="accountSearch"
            class="input"
            style="width: 190px; font-size: 12px; padding: 5px 9px"
            placeholder="搜索账号名..."
          />
        </div>
      </section>

      <!-- Per-Account Todo Cards (Undone accounts automatically sorted to top!) -->
      <div v-if="filteredOverviewAccounts.length === 0" class="panel">
        <div class="empty-state">
          <div class="empty-title">当前筛选条件下无匹配账号</div>
        </div>
      </div>

      <section
        v-for="{ acc, progress } in filteredOverviewAccounts"
        :key="acc.id"
        class="panel"
        style="margin-bottom: 10px"
        :style="
          progress.failedActs.length > 0
            ? 'border-color: rgba(225, 29, 72, 0.35);'
            : progress.missingActs.length > 0
            ? 'border-color: rgba(217, 119, 6, 0.35);'
            : 'border-color: rgba(16, 185, 129, 0.3);'
        "
      >
        <!-- Account Card Header -->
        <div class="panel-header" style="padding: 10px 14px; flex-wrap: wrap; gap: 8px">
          <div style="flex: 1; min-width: 240px">
            <div class="row" style="gap: 7px; flex-wrap: wrap">
              <strong style="font-size: 14px; color: var(--ink)">{{ acc.name }}</strong>
              <span v-if="!acc.enabled" class="pill red" style="font-size: 10px">已停用</span>
              <span class="pill" style="font-size: 10px" :class="acc.proxyMode === 'bound' ? 'green' : 'amber'">
                {{ acc.proxyMode === 'bound' ? '强绑代理' : '直连' }}
              </span>
              <span v-if="acc.remainCredits != null" class="pill blue tabular" style="font-size: 11px">
                余额 {{ formatNumber(acc.remainCredits) }}
              </span>
              <span
                class="pill"
                style="font-size: 11px"
                :class="
                  progress.allDoneToday
                    ? 'green'
                    : progress.failedActs.length > 0
                    ? 'red'
                    : 'amber'
                "
              >
                {{
                  progress.allDoneToday
                    ? `✓ 今日全完成 (${progress.doneActs.length}/${progress.total})`
                    : `今日还差 ${progress.missingActs.length} 项未做 (${progress.doneActs.length}/${progress.total})`
                }}
              </span>
            </div>

            <!-- Explicit Plain-Text Claimable / Missing / Ineligible Summary -->
            <div
              v-if="progress.claimableActs.length > 0"
              style="font-size: 12px; margin-top: 4px; color: #0369a1"
            >
              <strong>实时可领：</strong>
              <span>
                {{
                  progress.claimableActs
                    .map((a) => {
                      const pv = getPreview(acc.id, a.id);
                      return pv?.label ? `${a.name}(${pv.label})` : a.name;
                    })
                    .join('、')
                }}
              </span>
            </div>
            <div
              v-if="progress.failedActs.length > 0 || progress.notDoneActs.length > 0"
              style="font-size: 12px; margin-top: 3px; color: #b45309"
            >
              <strong>今日未做：</strong>
              <span>{{ [...progress.failedActs, ...progress.notDoneActs].map((a) => a.name).join('、') }}</span>
            </div>
            <div
              v-if="progress.ineligibleActs.length > 0"
              style="font-size: 11.5px; margin-top: 2px; color: var(--muted)"
            >
              <strong>暂不可领/已结束：</strong>
              <span>
                {{
                  progress.ineligibleActs
                    .map((a) => `${a.name}(${getPreview(acc.id, a.id)?.label || '不可领'})`)
                    .join('、')
                }}
              </span>
            </div>
            <div
              v-if="progress.missingActs.length === 0"
              style="font-size: 12px; margin-top: 4px; color: var(--emerald)"
            >
              该账号今日所有可参与活动均已完成（无待领项）
            </div>
          </div>

          <div class="row" style="gap: 6px; flex-wrap: wrap">
            <button
              v-if="supportsPreview"
              type="button"
              class="btn success sm"
              :disabled="runningKey !== '' || previewingKey !== ''"
              title="只调用上游只读状态接口，查看各项活动和礼包是否能领，不触发领取"
              @click="runPreviewEligibility(acc.id)"
            >
              <Icon name="search" :size="12" />
              {{ previewingKey === acc.id ? '探测中...' : '查可领' }}
            </button>
            <button
              v-if="progress.missingActs.length > 0"
              type="button"
              class="btn primary sm"
              :disabled="runningKey !== '' || previewingKey !== ''"
              @click="runAccountMissingToday(acc)"
            >
              <Icon name="zap" :size="12" />
              补做未完成 ({{ progress.missingActs.length }})
            </button>
            <button
              v-if="probeActivities.length > 0"
              type="button"
              class="btn sm"
              :disabled="runningKey !== '' || previewingKey !== ''"
              @click="runAccountProbes(acc)"
            >
              <Icon name="refresh" :size="12" />
              刷余额
            </button>
            <button type="button" class="btn ghost sm" @click="openAccountDetail(acc.id)">
              详情 ▸
            </button>
          </div>
        </div>

        <!-- Account Card Body: Concrete Activity Status Chips + Probe Chips -->
        <div style="padding: 10px 14px 12px; border-top: 1px solid var(--border)">
          <!-- Row 1: Actionable Activities (Click any undone/failed chip to execute immediately!) -->
          <div style="margin-bottom: 8px">
            <div style="font-size: 11px; font-weight: 600; color: var(--muted); margin-bottom: 6px">
              今日活动项（蓝色 = 实时可领，橙色 = 未探测/未做，灰色 = 暂不可领/已结束，红色 = 失败，绿色 = 已完成；点击标签直接执行，点「明细」看子项）
            </div>
            <div class="act-chip-row">
              <div
                v-for="act in actionableActivities"
                :key="act.id"
                class="act-chip"
                :class="getActionTodayState(acc.id, act.id)"
              >
                <button
                  type="button"
                  class="act-chip-main"
                  :disabled="runningKey !== '' || previewingKey !== ''"
                  :title="
                    getPreview(acc.id, act.id)?.detail ||
                    getRecord(acc.id, act.id)?.message ||
                    act.description
                  "
                  @click="
                    runSingle(acc.id, act).then(() => {
                      if (isZCode) loadCaptchaPool();
                      emit('refresh');
                    })
                  "
                >
                  <span class="act-chip-icon">
                    {{
                      runningKey === `${acc.id}:${act.id}`
                        ? '⏳'
                        : getActionTodayState(acc.id, act.id) === 'done-today'
                        ? '✓'
                        : getActionTodayState(acc.id, act.id) === 'claimable'
                        ? '★'
                        : getActionTodayState(acc.id, act.id) === 'ineligible'
                        ? '—'
                        : getActionTodayState(acc.id, act.id) === 'failed-today'
                        ? '✗'
                        : '○'
                    }}
                  </span>
                  <span class="act-chip-name">{{ act.name }}</span>
                  <span class="act-chip-meta">
                    <template v-if="runningKey === `${acc.id}:${act.id}`">执行中...</template>
                    <template v-else-if="getActionTodayState(acc.id, act.id) === 'claimable'">
                      {{ getPreview(acc.id, act.id)?.label || '可领取 · 点执行' }}
                    </template>
                    <template v-else-if="getActionTodayState(acc.id, act.id) === 'ineligible'">
                      {{ getPreview(acc.id, act.id)?.label || '暂不可领' }}
                    </template>
                    <template v-else-if="getActionTodayState(acc.id, act.id) === 'done-today'">
                      {{
                        getRecord(acc.id, act.id)?.isToday
                          ? getRecord(acc.id, act.id)?.rewardSummary || fmtShortTime(getRecord(acc.id, act.id)?.createdAt)
                          : getPreview(acc.id, act.id)?.label || '今日已完成'
                      }}
                    </template>
                    <template v-else-if="getActionTodayState(acc.id, act.id) === 'failed-today'">
                      失败 · 点重试
                    </template>
                    <template v-else>
                      {{ getPreview(acc.id, act.id)?.label || (getRecord(acc.id, act.id) ? '今日未做' : '未做 · 点执行') }}
                    </template>
                  </span>
                </button>
                <button
                  v-if="getRecord(acc.id, act.id) || getPreview(acc.id, act.id)"
                  type="button"
                  class="act-chip-info"
                  title="展开可领资格探测与子项过/未过明细"
                  @click="toggleCardActivityDetail(acc.id, act.id)"
                >
                  明细
                </button>
              </div>
            </div>
          </div>

          <!-- Row 2: Probe / Quota Status Strip -->
          <div
            v-if="probeActivities.length > 0"
            style="padding-top: 8px; border-top: 1px dashed var(--border)"
          >
            <div class="row" style="gap: 6px; flex-wrap: wrap; align-items: center">
              <span style="font-size: 11px; font-weight: 600; color: var(--muted)">探测项：</span>
              <div
                v-for="act in probeActivities"
                :key="act.id"
                class="probe-chip"
                :class="getProbeState(acc.id, act.id)"
              >
                <button
                  type="button"
                  class="probe-chip-btn"
                  :disabled="runningKey !== ''"
                  :title="getRecord(acc.id, act.id)?.message || '点击探测'"
                  @click="
                    runSingle(acc.id, act).then(() => {
                      emit('refresh');
                    })
                  "
                >
                  <span>
                    {{
                      runningKey === `${acc.id}:${act.id}`
                        ? '⏳'
                        : getProbeState(acc.id, act.id) === 'passed'
                        ? '✓'
                        : getProbeState(acc.id, act.id) === 'failed'
                        ? '✗'
                        : '○'
                    }}
                  </span>
                  <strong>{{ act.name }}</strong>
                  <span class="probe-chip-sub">
                    {{
                      getProbeState(acc.id, act.id) === 'passed'
                        ? getRecord(acc.id, act.id)?.rewardSummary || '已通过'
                        : getProbeState(acc.id, act.id) === 'failed'
                        ? '未通过'
                        : '未测'
                    }}
                  </span>
                </button>
                <button
                  v-if="getRecord(acc.id, act.id)"
                  type="button"
                  class="act-chip-info"
                  @click="toggleCardActivityDetail(acc.id, act.id)"
                >
                  明细
                </button>
              </div>
            </div>
          </div>

          <!-- Inline Expanded Detail Drawer for Any Clicked Activity/Probe on This Account -->
          <div
            v-if="
              expandedCardDetail[acc.id] &&
              (getRecord(acc.id, expandedCardDetail[acc.id]) || getPreview(acc.id, expandedCardDetail[acc.id]))
            "
            style="
              margin-top: 10px;
              padding: 10px 12px;
              border-radius: 8px;
              background: var(--surface-subtle);
              border: 1px solid var(--border);
            "
          >
            <div class="row" style="justify-content: space-between; margin-bottom: 6px; gap: 8px; flex-wrap: wrap">
              <div class="row" style="gap: 6px">
                <strong style="font-size: 12px; color: var(--ink)">
                  {{
                    activities.find((a) => a.id === expandedCardDetail[acc.id])?.name ||
                    getRecord(acc.id, expandedCardDetail[acc.id])?.activityName
                  }}
                </strong>
                <span
                  v-if="getPreview(acc.id, expandedCardDetail[acc.id])"
                  class="pill"
                  :class="
                    getPreview(acc.id, expandedCardDetail[acc.id])?.status === 'claimable'
                      ? 'blue'
                      : getPreview(acc.id, expandedCardDetail[acc.id])?.status === 'completed'
                      ? 'green'
                      : getPreview(acc.id, expandedCardDetail[acc.id])?.status === 'error'
                      ? 'red'
                      : ''
                  "
                >
                  探测：{{ getPreview(acc.id, expandedCardDetail[acc.id])?.label }}
                </span>
                <span
                  v-if="getRecord(acc.id, expandedCardDetail[acc.id])"
                  class="pill"
                  :class="getRecord(acc.id, expandedCardDetail[acc.id])?.success ? 'green' : 'red'"
                >
                  最近执行：{{ getRecord(acc.id, expandedCardDetail[acc.id])?.success ? '已通过' : '未通过' }}
                </span>
                <span class="mono text-muted" style="font-size: 11px">
                  {{
                    fmtShortTime(
                      getPreview(acc.id, expandedCardDetail[acc.id])?.checkedAt ||
                        getRecord(acc.id, expandedCardDetail[acc.id])?.createdAt
                    )
                  }}
                </span>
              </div>
              <button
                type="button"
                class="btn ghost sm"
                style="height: 22px; padding: 0 6px; font-size: 11px"
                @click="toggleCardActivityDetail(acc.id, expandedCardDetail[acc.id])"
              >
                收起
              </button>
            </div>
            <div
              v-if="getPreview(acc.id, expandedCardDetail[acc.id])?.detail"
              style="font-size: 12px; color: var(--ink)"
            >
              <strong>可领探测：</strong>{{ getPreview(acc.id, expandedCardDetail[acc.id])?.detail }}
            </div>
            <div
              v-if="getRecord(acc.id, expandedCardDetail[acc.id])?.message"
              style="font-size: 12px; margin-top: 3px"
              :style="getRecord(acc.id, expandedCardDetail[acc.id])?.success ? 'color: var(--ink-secondary)' : 'color: var(--rose)'"
            >
              <strong>执行回执：</strong>{{ getRecord(acc.id, expandedCardDetail[acc.id])?.message }}
            </div>
            <div
              v-if="extractSubItems(getRecord(acc.id, expandedCardDetail[acc.id]), getPreview(acc.id, expandedCardDetail[acc.id])).length > 0"
              style="margin-top: 8px"
            >
              <div style="font-size: 11px; font-weight: 600; color: var(--muted); margin-bottom: 4px">
                子项探测明细（已过
                <span class="text-emerald">
                  {{ extractSubItems(getRecord(acc.id, expandedCardDetail[acc.id]), getPreview(acc.id, expandedCardDetail[acc.id])).filter((i) => i.passed).length }}
                </span>
                / 未过
                <span class="text-rose">
                  {{ extractSubItems(getRecord(acc.id, expandedCardDetail[acc.id]), getPreview(acc.id, expandedCardDetail[acc.id])).filter((i) => !i.passed).length }}
                </span>
                ）：
              </div>
              <div class="row" style="gap: 5px; flex-wrap: wrap">
                <span
                  v-for="(item, iIdx) in extractSubItems(getRecord(acc.id, expandedCardDetail[acc.id]), getPreview(acc.id, expandedCardDetail[acc.id]))"
                  :key="iIdx"
                  class="pill"
                  style="font-size: 11px"
                  :class="item.passed ? 'green' : 'red'"
                  :title="item.detail || item.status"
                >
                  {{ item.passed ? '✓' : '✗' }} {{ item.name }} · {{ item.status }}
                </span>
              </div>
            </div>
          </div>
        </div>
      </section>
    </template>

    <!-- ══════════════════════════════════════════════════════════════════ -->
    <!-- VIEW 2: SINGLE ACCOUNT DETAIL WORKSPACE (精细参数 / 子项 / JSON)   -->
    <!-- ══════════════════════════════════════════════════════════════════ -->
    <div v-else class="activities-split">
      <!-- Left Column: Accounts Sorted by Undone First -->
      <section class="panel activities-account-rail">
        <div class="panel-header" style="padding: 12px 14px">
          <div style="font-size: 13px; font-weight: 700; color: var(--ink)">按账号切换 ({{ accounts.length }})</div>
        </div>
        <div style="padding: 8px 10px; border-bottom: 1px solid var(--border)">
          <input
            v-model="accountSearch"
            class="input"
            style="width: 100%; font-size: 12px; padding: 5px 9px"
            placeholder="搜索账号名..."
          />
        </div>
        <div style="max-height: 68vh; overflow-y: auto; padding: 8px">
          <button
            v-for="{ acc, progress } in filteredOverviewAccounts"
            :key="acc.id"
            type="button"
            style="
              width: 100%;
              text-align: left;
              padding: 9px 10px;
              margin-bottom: 6px;
              border-radius: 8px;
              border: 1px solid;
              cursor: pointer;
              display: block;
            "
            :style="
              selectedAccount?.id === acc.id
                ? 'background: var(--accent-soft); border-color: var(--accent);'
                : 'background: var(--surface); border-color: var(--border);'
            "
            @click="selectedAccountId = acc.id"
          >
            <div class="row" style="justify-content: space-between; gap: 6px; margin-bottom: 3px">
              <strong style="font-size: 13px; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap">
                {{ acc.name }}
              </strong>
              <span
                class="pill"
                style="font-size: 10px; padding: 1px 5px"
                :class="progress.allDoneToday ? 'green' : progress.failedActs.length > 0 ? 'red' : 'amber'"
              >
                {{ progress.allDoneToday ? '今日已完' : `缺 ${progress.missingActs.length} 项` }}
              </span>
            </div>
            <div
              v-if="progress.missingActs.length > 0"
              style="font-size: 11px; color: #b45309; overflow: hidden; text-overflow: ellipsis; white-space: nowrap"
              :title="progress.missingActs.map((a) => a.name).join('、')"
            >
              未做：{{ progress.missingActs.map((a) => a.name).join('、') }}
            </div>
            <div v-else class="text-emerald" style="font-size: 11px">今日全部活动已完成</div>
          </button>
        </div>
      </section>

      <!-- Right Column: Selected Account Detailed Activity List -->
      <section v-if="selectedAccount" class="panel">
        <div class="panel-header" style="flex-wrap: wrap; gap: 10px">
          <div>
            <div class="row" style="gap: 8px; flex-wrap: wrap">
              <div class="panel-title">{{ selectedAccount.name }}</div>
              <span
                class="pill"
                :class="selectedAccountProgress.allDoneToday ? 'green' : 'amber'"
              >
                {{
                  selectedAccountProgress.allDoneToday
                    ? '今日活动已全做'
                    : `今日未做 ${selectedAccountProgress.missingActs.length} 项`
                }}
              </span>
            </div>
            <div
              v-if="selectedAccountProgress.missingActs.length > 0"
              style="font-size: 12px; color: #b45309; margin-top: 3px"
            >
              待完成：{{ selectedAccountProgress.missingActs.map((a) => a.name).join('、') }}
            </div>
          </div>

          <div class="row" style="gap: 6px">
            <button
              v-if="selectedAccountProgress.missingActs.length > 0"
              type="button"
              class="btn primary sm"
              :disabled="runningKey !== ''"
              @click="runAccountMissingToday(selectedAccount)"
            >
              <Icon name="zap" :size="12" />
              一键补做未完成 ({{ selectedAccountProgress.missingActs.length }})
            </button>
            <button
              v-if="probeActivities.length > 0"
              type="button"
              class="btn sm"
              :disabled="runningKey !== ''"
              @click="runAccountProbes(selectedAccount)"
            >
              <Icon name="search" :size="12" />
              探测余额/状态
            </button>
          </div>
        </div>

        <div class="toolbar" style="padding: 8px 14px">
          <div class="segmented">
            <button type="button" class="seg-btn" :class="{ active: detailStatusFilter === 'all' }" @click="detailStatusFilter = 'all'">
              全部 ({{ activities.length }})
            </button>
            <button type="button" class="seg-btn" :class="{ active: detailStatusFilter === 'pending-today' }" @click="detailStatusFilter = 'pending-today'">
              今日未做
            </button>
            <button type="button" class="seg-btn" :class="{ active: detailStatusFilter === 'failed' }" @click="detailStatusFilter = 'failed'">
              失败项
            </button>
            <button type="button" class="seg-btn" :class="{ active: detailStatusFilter === 'done-today' }" @click="detailStatusFilter = 'done-today'">
              已通过
            </button>
          </div>
        </div>

        <div style="padding: 8px 14px 14px">
          <div
            v-for="act in filteredDetailActivities"
            :key="act.id"
            style="padding: 10px 12px; margin-bottom: 8px; border-radius: 10px; border: 1px solid var(--border); background: var(--surface)"
          >
            <div class="row" style="justify-content: space-between; gap: 10px; align-items: flex-start; flex-wrap: wrap">
              <div style="flex: 1; min-width: 220px">
                <div class="row" style="gap: 6px; flex-wrap: wrap; margin-bottom: 3px">
                  <span
                    class="pill"
                    :class="
                      isProbeActivity(act)
                        ? getProbeState(selectedAccount.id, act.id) === 'passed'
                          ? 'green'
                          : getProbeState(selectedAccount.id, act.id) === 'failed'
                          ? 'red'
                          : ''
                        : getActionTodayState(selectedAccount.id, act.id) === 'done-today'
                        ? 'green'
                        : getActionTodayState(selectedAccount.id, act.id) === 'failed-today'
                        ? 'red'
                        : 'amber'
                    "
                  >
                    <template v-if="isProbeActivity(act)">
                      {{
                        getProbeState(selectedAccount.id, act.id) === 'passed'
                          ? '✓ 已通过'
                          : getProbeState(selectedAccount.id, act.id) === 'failed'
                          ? '✗ 未通过'
                          : '○ 未探测'
                      }}
                    </template>
                    <template v-else>
                      {{
                        getActionTodayState(selectedAccount.id, act.id) === 'done-today'
                          ? '✓ 今日已做'
                          : getActionTodayState(selectedAccount.id, act.id) === 'failed-today'
                          ? '✗ 今日失败'
                          : '○ 今日未做'
                      }}
                    </template>
                  </span>
                  <strong style="font-size: 13px; color: var(--ink)">{{ act.name }}</strong>
                  <span class="pill" style="font-size: 10px" :class="categoryLabel[act.category]?.cls || 'blue'">
                    {{ categoryLabel[act.category]?.label || act.category }}
                  </span>
                  <span v-if="getRecord(selectedAccount.id, act.id)?.rewardSummary" class="pill amber" style="font-size: 10px">
                    {{ getRecord(selectedAccount.id, act.id)?.rewardSummary }}
                  </span>
                  <span v-if="getRecord(selectedAccount.id, act.id)?.createdAt" class="mono text-muted" style="font-size: 11px">
                    {{ fmtShortTime(getRecord(selectedAccount.id, act.id)?.createdAt) }}
                  </span>
                </div>

                <div style="font-size: 12px; color: var(--muted)">
                  {{ getRecord(selectedAccount.id, act.id)?.message || act.description }}
                </div>

                <div
                  v-if="extractSubItems(getRecord(selectedAccount.id, act.id)).length > 0"
                  style="margin-top: 7px; padding: 7px 9px; background: var(--surface-subtle); border-radius: 8px; border: 1px solid var(--border)"
                >
                  <div class="row" style="gap: 5px; flex-wrap: wrap">
                    <span
                      v-for="(item, iIdx) in extractSubItems(getRecord(selectedAccount.id, act.id))"
                      :key="iIdx"
                      class="pill"
                      style="font-size: 11px"
                      :class="item.passed ? 'green' : 'red'"
                      :title="item.detail || item.status"
                    >
                      {{ item.passed ? '✓' : '✗' }} {{ item.name }} · {{ item.status }}
                    </span>
                  </div>
                </div>
              </div>

              <div class="row" style="gap: 5px">
                <button
                  v-if="act.parameters?.length"
                  type="button"
                  class="btn ghost sm"
                  @click="toggleSetItem(expandedParamIds, act.id)"
                >
                  参数
                </button>
                <button
                  v-if="getRecord(selectedAccount.id, act.id)?.rawDetail"
                  type="button"
                  class="btn ghost sm"
                  @click="toggleSetItem(expandedJsonIds, `${selectedAccount.id}:${act.id}`)"
                >
                  JSON
                </button>
                <button
                  type="button"
                  class="btn sm primary"
                  :disabled="runningKey !== ''"
                  @click="
                    runSingle(selectedAccount.id, act).then(() => {
                      if (isZCode) loadCaptchaPool();
                      emit('refresh');
                    })
                  "
                >
                  {{ runningKey === `${selectedAccount.id}:${act.id}` ? '运行中...' : isProbeActivity(act) ? '探测' : '执行' }}
                </button>
              </div>
            </div>

            <div
              v-if="act.parameters?.length && expandedParamIds.has(act.id)"
              class="grid-2"
              style="margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--border)"
            >
              <div v-for="p in act.parameters" :key="p.key" class="field" style="margin-bottom: 4px">
                <label style="font-size: 11px">{{ p.label }}</label>
                <input v-model="paramValues[act.id][p.key]" class="input mono" style="font-size: 12px; padding: 4px 8px" :placeholder="p.placeholder || ''" />
              </div>
            </div>

            <pre
              v-if="
                getRecord(selectedAccount.id, act.id)?.rawDetail &&
                expandedJsonIds.has(`${selectedAccount.id}:${act.id}`)
              "
              class="code-block"
              style="margin-top: 8px; max-height: 220px; overflow: auto; font-size: 11px"
            >{{ JSON.stringify(getRecord(selectedAccount.id, act.id)?.rawDetail, null, 2) }}</pre>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.act-chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.act-chip {
  display: inline-flex;
  align-items: stretch;
  border-radius: 9px;
  border: 1.5px solid var(--border);
  overflow: hidden;
  background: var(--surface);
}
.act-chip.done-today {
  border-color: rgba(16, 185, 129, 0.45);
  background: rgba(16, 185, 129, 0.08);
}
.act-chip.not-done-today {
  border-color: rgba(217, 119, 6, 0.55);
  border-style: dashed;
  background: rgba(245, 158, 11, 0.08);
}
.act-chip.failed-today {
  border-color: rgba(225, 29, 72, 0.55);
  background: rgba(225, 29, 72, 0.08);
}
.act-chip-main {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  background: none;
  border: none;
  cursor: pointer;
  font-size: 12px;
  color: var(--ink);
}
.act-chip-main:hover:not(:disabled) {
  filter: brightness(0.95);
}
.act-chip-icon {
  font-weight: 700;
}
.act-chip.done-today .act-chip-icon {
  color: #059669;
}
.act-chip.claimable {
  border-color: rgba(2, 132, 199, 0.55);
  background: rgba(2, 132, 199, 0.08);
}
.act-chip.claimable .act-chip-icon {
  color: #0284c7;
}
.act-chip.claimable .act-chip-meta {
  color: #0369a1;
  font-weight: 600;
}
.act-chip.ineligible {
  border-color: rgba(148, 163, 184, 0.45);
  background: rgba(148, 163, 184, 0.08);
  opacity: 0.78;
}
.act-chip.ineligible .act-chip-icon {
  color: #64748b;
}
.act-chip.not-done-today .act-chip-icon {
  color: #d97706;
}
.act-chip.failed-today .act-chip-icon {
  color: #e11d48;
}
.act-chip-name {
  font-weight: 600;
}
.act-chip-meta {
  font-size: 11px;
  color: var(--muted);
}
.act-chip.not-done-today .act-chip-meta {
  color: #b45309;
}
.act-chip.failed-today .act-chip-meta {
  color: #be123c;
}
.act-chip-info {
  padding: 0 8px;
  border: none;
  border-left: 1px solid rgba(100, 116, 139, 0.2);
  background: rgba(100, 116, 139, 0.06);
  font-size: 11px;
  color: var(--accent);
  cursor: pointer;
}
.act-chip-info:hover {
  background: rgba(59, 130, 246, 0.14);
}
.probe-chip {
  display: inline-flex;
  align-items: stretch;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  overflow: hidden;
}
.probe-chip.passed {
  border-color: rgba(16, 185, 129, 0.35);
  background: rgba(16, 185, 129, 0.06);
}
.probe-chip.failed {
  border-color: rgba(225, 29, 72, 0.4);
  background: rgba(225, 29, 72, 0.06);
}
.probe-chip-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  background: none;
  border: none;
  cursor: pointer;
  font-size: 11px;
  color: var(--ink);
}
.probe-chip-sub {
  color: var(--muted);
}
.probe-chip.passed .probe-chip-sub {
  color: #059669;
}
.probe-chip.failed .probe-chip-sub {
  color: #e11d48;
}
.activities-split {
  display: grid;
  grid-template-columns: minmax(230px, 275px) minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}
.activities-account-rail {
  position: sticky;
  top: 12px;
}
@media (max-width: 860px) {
  .activities-split {
    grid-template-columns: 1fr;
  }
  .activities-account-rail {
    position: static;
  }
}
</style>
