/* ZYAPI Lifecycle-Driven Activities & Tasks Workbench (v2.1)
 * Different task mechanisms per activity lifecycle:
 *   1) Daily tasks         -> daily 00:00 reset, staggered daily cron, catch-up & failed-only retry
 *   2) Long-term/Windowed  -> weekly / periodic / event-window independent schedules with date windows
 *   3) One-time gifts      -> permanent per-account archive, auto-claim on new account add, NO daily cron
 *   4) Query / Utility     -> compact on-demand ops toolbar
 */

const WEEKDAYS_CN = [
  { v: 1, s: '一', full: '周一' },
  { v: 2, s: '二', full: '周二' },
  { v: 3, s: '三', full: '周三' },
  { v: 4, s: '四', full: '周四' },
  { v: 5, s: '五', full: '周五' },
  { v: 6, s: '六', full: '周六' },
  { v: 0, s: '日', full: '周日' },
];

const CRON_PRESETS_DAILY = [
  { label: '每天 09:05', cron: '5 9 * * *' },
  { label: '每天 09:20', cron: '20 9 * * *' },
  { label: '每天 19:05', cron: '5 19 * * *' },
  { label: '每 12 小时', cron: '15 */12 * * *' },
];

const CRON_PRESETS_RECURRING = [
  { label: '每周一 19:10', cron: '10 19 * * 1' },
  { label: '每周一、四 09:20', cron: '20 9 * * 1,4' },
  { label: '每天 09:30', cron: '30 9 * * *' },
  { label: '每 6 小时', cron: '10 */6 * * *' },
  { label: '每月 1 日 09:10', cron: '10 9 1 * *' },
];

function pad2(n) {
  return String(Math.max(0, Number(n || 0))).padStart(2, '0');
}

function classifyActLocal(act) {
  if (act && act.scheduleKind) return act.scheduleKind;
  if (!act) return 'query';
  if (act.category === 'quota' || act.category === 'maintenance' || /get_activity_status|preview_plans|probe_balance|user_profile|caller_identity|get_captcha_config/.test(act.id || '')) return 'query';
  if (act.category === 'checkin') return 'daily_checkin';
  if (/first_login|claim_rewards|newbie|one_time/i.test(act.id || '')) return 'one_time';
  return 'scheduled_recurring';
}

export function describeCronZh(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return '无效 Cron 表达式';
  const [min, hr, dom, mon, dow] = parts;
  const minNum = /^\d+$/.test(min) ? Number(min) : null;
  const hrNum = /^\d+$/.test(hr) ? Number(hr) : null;
  if (dom === '*' && mon === '*' && dow === '*') {
    if (hr.startsWith('*/') && minNum !== null) {
      const step = Number(hr.slice(2));
      if (step > 0) return `每隔 ${step} 小时（第 ${pad2(minNum)} 分）`;
    }
    if (min.startsWith('*/') && hr === '*') {
      const step = Number(min.slice(2));
      if (step > 0) return `每隔 ${step} 分钟`;
    }
    if (hrNum !== null && minNum !== null) return `每天 ${pad2(hrNum)}:${pad2(minNum)}`;
    if (/^\d+(,\d+)*$/.test(hr) && /^\d+(,\d+)*$/.test(min)) {
      const hrs = hr.split(',').map((h) => pad2(Number(h)));
      const mins = min.split(',').map((m) => pad2(Number(m)));
      const slots = [];
      for (const hh of hrs) {
        for (const mm of mins) slots.push(`${hh}:${mm}`);
      }
      if (slots.length <= 8) return `每天 ${slots.join(' / ')}`;
    }
  }
  if (dom === '*' && mon === '*' && dow !== '*' && hrNum !== null && minNum !== null) {
    const names = dow.split(',').map((d) => {
      const v = Number(d) === 7 ? 0 : Number(d);
      const hit = WEEKDAYS_CN.find((w) => w.v === v);
      return hit ? hit.full : d;
    });
    return `每${names.join('、')} ${pad2(hrNum)}:${pad2(minNum)}`;
  }
  if (dom !== '*' && mon === '*' && dow === '*' && hrNum !== null && minNum !== null) {
    return `每月 ${dom} 日 ${pad2(hrNum)}:${pad2(minNum)}`;
  }
  return `自定义 Cron (${expr.trim()})`;
}

function parseCronFieldLocal(field, min, max, isDow = false) {
  const out = new Set();
  for (const rawPart of String(field || '*').trim().split(',')) {
    const part = rawPart.trim();
    if (!part) return null;
    let step = 1;
    let range = part;
    if (part.includes('/')) {
      const sp = part.split('/');
      if (sp.length !== 2) return null;
      range = sp[0];
      step = Number(sp[1]);
      if (!Number.isInteger(step) || step <= 0) return null;
    }
    let start = min;
    let end = max;
    if (range === '*' || range === '?') {
      start = min;
      end = max;
    } else if (range.includes('-')) {
      const rp = range.split('-');
      if (rp.length !== 2) return null;
      start = Number(rp[0]);
      end = Number(rp[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) return null;
    } else {
      const n = Number(range);
      if (!Number.isInteger(n)) return null;
      start = n;
      end = part.includes('/') ? max : n;
    }
    for (let v = start; v <= end; v += step) {
      const norm = isDow && v === 7 ? 0 : v;
      if (norm < min || norm > (isDow ? 6 : max)) return null;
      out.add(norm);
    }
  }
  return out.size > 0 ? out : null;
}

export function previewNextCronRuns(expr, count = 3) {
  const fields = String(expr || '').trim().split(/\s+/);
  if (fields.length !== 5) return { valid: false, runs: [] };
  const mins = parseCronFieldLocal(fields[0], 0, 59);
  const hrs = parseCronFieldLocal(fields[1], 0, 23);
  const doms = parseCronFieldLocal(fields[2], 1, 31);
  const mons = parseCronFieldLocal(fields[3], 1, 12);
  const dows = parseCronFieldLocal(fields[4], 0, 7, true);
  if (!mins || !hrs || !doms || !mons || !dows) return { valid: false, runs: [] };
  const domAny = fields[2].trim() === '*' || fields[2].trim() === '?';
  const dowAny = fields[4].trim() === '*' || fields[4].trim() === '?';
  const BJ = 8 * 3600_000;
  let cursor = Math.floor((Date.now() + BJ) / 60_000) * 60_000 + 60_000;
  const maxLimit = cursor + 366 * 86400_000;
  const runs = [];
  let guard = 0;
  while (runs.length < count && cursor <= maxLimit && guard < 400_000) {
    guard++;
    const d = new Date(cursor);
    const mon = d.getUTCMonth() + 1;
    if (!mons.has(mon)) { cursor = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0); continue; }
    const dom = d.getUTCDate();
    const dow = d.getUTCDay();
    const dayOk = (!domAny && !dowAny) ? (doms.has(dom) || dows.has(dow)) : (doms.has(dom) && dows.has(dow));
    if (!dayOk) { cursor = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), dom + 1, 0, 0, 0); continue; }
    const hr = d.getUTCHours();
    if (!hrs.has(hr)) { cursor = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), dom, hr + 1, 0, 0); continue; }
    if (mins.has(d.getUTCMinutes())) runs.push(cursor - BJ);
    cursor += 60_000;
  }
  return { valid: true, runs };
}

function parseCronToVisual(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return { mode: 'cron', freq: 'daily', hour: 9, minute: 10, intervalHours: 6, weekdays: [1], monthDay: 1 };
  const [min, hr, dom, mon, dow] = parts;
  const minNum = /^\d+$/.test(min) ? Number(min) : null;
  const hrNum = /^\d+$/.test(hr) ? Number(hr) : null;
  if (dom === '*' && mon === '*' && dow === '*' && hrNum !== null && minNum !== null) {
    return { mode: 'simple', freq: 'daily', hour: hrNum, minute: minNum, intervalHours: 6, weekdays: [1], monthDay: 1 };
  }
  if (dom === '*' && mon === '*' && dow === '*' && /^\*\/\d+$/.test(hr) && minNum !== null) {
    return { mode: 'simple', freq: 'interval', hour: 9, minute: minNum, intervalHours: Math.max(1, Math.min(24, Number(hr.slice(2)))), weekdays: [1], monthDay: 1 };
  }
  if (dom === '*' && mon === '*' && /^[0-7](,[0-7])*$/.test(dow) && hrNum !== null && minNum !== null) {
    const wds = Array.from(new Set(dow.split(',').map((x) => (Number(x) === 7 ? 0 : Number(x)))));
    return { mode: 'simple', freq: 'weekly', hour: hrNum, minute: minNum, intervalHours: 6, weekdays: wds, monthDay: 1 };
  }
  if (/^\d+$/.test(dom) && mon === '*' && dow === '*' && hrNum !== null && minNum !== null) {
    return { mode: 'simple', freq: 'monthly', hour: hrNum, minute: minNum, intervalHours: 6, weekdays: [1], monthDay: Number(dom) };
  }
  return { mode: 'cron', freq: 'daily', hour: 9, minute: 10, intervalHours: 6, weekdays: [1], monthDay: 1 };
}

function buildCronFromVisual(v) {
  const m = Math.max(0, Math.min(59, Math.round(Number(v.minute || 0))));
  const h = Math.max(0, Math.min(23, Math.round(Number(v.hour || 0))));
  if (v.freq === 'interval') {
    const step = Math.max(1, Math.min(23, Math.round(Number(v.intervalHours || 6))));
    return `${m} */${step} * * *`;
  }
  if (v.freq === 'weekly') {
    const wds = (v.weekdays && v.weekdays.length ? v.weekdays : [1]).join(',');
    return `${m} ${h} * * ${wds}`;
  }
  if (v.freq === 'monthly') {
    const day = Math.max(1, Math.min(28, Math.round(Number(v.monthDay || 1))));
    return `${m} ${h} ${day} * *`;
  }
  return `${m} ${h} * * *`;
}

function fmtBjClock(ts) {
  if (!ts) return '—';
  const BJ = 8 * 3600_000;
  const d = new Date(ts + BJ);
  const now = new Date(Date.now() + BJ);
  const hm = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  const sameDay = d.getUTCFullYear() === now.getUTCFullYear() && d.getUTCMonth() === now.getUTCMonth() && d.getUTCDate() === now.getUTCDate();
  const tom = new Date(Date.now() + 86400_000 + BJ);
  const isTom = d.getUTCFullYear() === tom.getUTCFullYear() && d.getUTCMonth() === tom.getUTCMonth() && d.getUTCDate() === tom.getUTCDate();
  if (sameDay) return `今日 ${hm}`;
  if (isTom) return `明日 ${hm}`;
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${hm}`;
}

function fmtCountdown(ts) {
  if (!ts) return '';
  const diff = ts - Date.now();
  if (diff <= 0) return '即将触发';
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return `${mins} 分钟后`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 48) return remM > 0 ? `${hrs} 小时 ${remM} 分后` : `${hrs} 小时后`;
  return `${Math.floor(hrs / 24)} 天后`;
}

export function create_ActivitiesTabProV2() {
  const R = globalThis.__CPH_RUNTIME__;
  const { defineComponent, ref, computed, watch, onMounted, createVNode: h, normalizeClass: wt } = R.vue;
  const api = R.apiFetch;
  const Icon = R.Icon;
  const fmtNum = R.formatNumber || ((v) => String(v ?? '—'));

  return defineComponent({
    __name: 'ActivitiesTabProV2',
    props: { channelMeta: Object, accounts: Array, config: Object },
    emits: ['refresh', 'notify'],
    setup(props, { emit }) {
      const activeView = ref('tracks'); // 'tracks' | 'matrix' | 'logs'
      const loading = ref(false);
      const probing = ref(false);
      const runningKey = ref('');
      const savingSched = ref(false);
      const applyingRec = ref(false);

      const latestByAcc = ref({});
      const previewsByAcc = ref({});
      const recentLogs = ref([]);
      const supportsPreview = ref(false);
      const scheduleStatus = ref({ jobs: [], running: [], pendingRetries: [], taskPlan: null });

      const cardAccPick = ref({});
      const expandedOneTime = ref({});
      const isZCode = computed(() => props.channelMeta?.id === 'zcode-cn' || props.channelMeta?.id === 'zcode-intl');
      const isRaccoon = computed(() => props.channelMeta?.id === 'raccoon');
      const zcodeRegion = computed(() => (props.channelMeta?.region === 'intl' ? 'intl' : 'cn'));
      const captchaStats = ref(null);
      const solvingCaptcha = ref(false);
      const zcodeManualPlanId = ref('');
      const zcodeTargetAccId = ref('');
      const zcodeDiscoveredPlans = ref([]);
      const zcodeRewardsInfo = ref(null);
      const zcodeClaimProgress = ref('');
      const zcodeProbingGifts = ref(false);
      const zcodeLoadingRewards = ref(false);

      // Logs filters
      const logStatusFilter = ref('all');
      const logActFilter = ref('all');
      const logAccFilter = ref('all');
      const expandedLogId = ref(null);

      // Visual Schedule Editor Modal
      const schedModalOpen = ref(false);
      const schedEditor = ref({
        targetKind: 'extra', // 'checkin' | 'claim-suite' | 'extra'
        extraIndex: -1,
        activityId: '',
        activityName: '',
        isEventWindow: false,
        enabled: true,
        editMode: 'simple',
        freq: 'daily',
        hour: 9,
        minute: 15,
        intervalHours: 6,
        weekdays: [1],
        monthDay: 1,
        rawCron: '15 9 * * *',
        windowStart: '',
        windowEnd: '',
        label: '',
      });

      const allActs = computed(() => (props.channelMeta?.activities || []).map((a) => ({ ...a, _kind: classifyActLocal(a) })));
      const actById = computed(() => {
        const m = new Map();
        for (const a of allActs.value) m.set(a.id, a);
        return m;
      });
      const enabledAccounts = computed(() => (props.accounts || []).filter((a) => a.enabled));
      const actionableActs = computed(() => allActs.value.filter((a) => a._kind !== 'query'));
      const primaryCheckin = computed(() => allActs.value.find((a) => a.isPrimaryCheckin) || allActs.value.find((a) => a._kind === 'daily_checkin') || null);

      /* Fallback local taskPlan if backend hasn't populated yet */
      const taskPlan = computed(() => {
        if (scheduleStatus.value?.taskPlan) return scheduleStatus.value.taskPlan;
        const plan = { daily: [], recurring: [], oneTime: [], query: [], unconfiguredRecommendedCount: 0 };
        for (const a of allActs.value) {
          if (a._kind === 'one_time') {
            plan.oneTime.push({ activityId: a.id, name: a.name, description: a.description || '', windowHint: a.windowHint || '', policyLabel: '单号仅领一次 · 新号入库自动领 · 领完永久归档', totalEnabled: enabledAccounts.value.length, claimedCount: 0, unclaimedCount: enabledAccounts.value.length, allClaimed: false, claimedAccounts: [], unclaimedAccounts: [] });
          } else if (a._kind === 'query') {
            plan.query.push({ activityId: a.id, name: a.name, description: a.description || '', frequencyLabel: a.frequencyLabel || '按需查询', policyLabel: '只读运维探测', extras: [] });
          } else if (a._kind === 'daily_checkin' || a.frequency === 'daily') {
            plan.daily.push({ activityId: a.id, name: a.name, description: a.description || '', frequency: a.frequency || 'daily', frequencyLabel: a.frequencyLabel || '每日任务', windowHint: a.windowHint || '', recommendedCron: a.recommendedCron || '10 9 * * *', isPrimaryCheckin: Boolean(a.isPrimaryCheckin), includedInPrimaryCheckin: Boolean(a.includedInPrimaryCheckin), inDailySuite: false, policyLabel: '每日固定时段执行', boundJob: null, extras: [], active: false });
          } else {
            plan.recurring.push({ activityId: a.id, name: a.name, description: a.description || '', frequency: a.frequency || 'weekly', frequencyLabel: a.frequencyLabel || '周期活动', windowHint: a.windowHint || '', recommendedCron: a.recommendedCron || '10 19 * * 1', isEventWindow: a.frequency === 'event', policyLabel: '长期周期 / 固定时段独立调度', boundJob: null, extras: [], active: false });
          }
        }
        return plan;
      });

      const suiteJob = computed(() => (scheduleStatus.value.jobs || []).find((j) => j.kind === 'claim-suite') || null);

      function accountStatusFor(accId, act) {
        const last = latestByAcc.value?.[accId]?.[act.id] || null;
        const prev = previewsByAcc.value?.[accId]?.[act.id] || null;
        if (act._kind === 'one_time') {
          if (last && (last.everSucceeded || last.success)) {
            return { state: 'done', short: '永久已领', label: '已永久领取', cls: 'green', detail: last.rewardSummary || last.message || fmtBjClock(last.lastSuccessAt || last.createdAt), ts: last.lastSuccessAt || last.createdAt };
          }
          if (prev?.status === 'completed') return { state: 'done', short: '永久已领', label: '已永久领取', cls: 'green', detail: prev.detail || prev.label, ts: prev.checkedAt };
          if (prev?.status === 'claimable') return { state: 'pending', short: '可领', label: '可领取', cls: 'amber', detail: prev.detail || prev.label, ts: prev.checkedAt };
          if (prev?.status === 'ineligible') return { state: 'ineligible', short: '不满足', label: prev.label || '不满足条件', cls: '', detail: prev.detail || '', ts: prev.checkedAt };
          if (last && !last.success) return { state: 'failed', short: '失败', label: '上次失败', cls: 'red', detail: last.message, ts: last.createdAt };
          return { state: 'pending', short: '未领', label: '未领取', cls: 'amber', detail: '尚未领取', ts: null };
        }
        if (act._kind === 'query') {
          if (!last) return { state: 'idle', short: '未查', label: '未执行', cls: '', detail: '', ts: null };
          return last.success
            ? { state: 'done', short: fmtBjClock(last.createdAt).replace('今日 ', ''), label: '正常', cls: 'green', detail: last.rewardSummary || last.message, ts: last.createdAt }
            : { state: 'failed', short: '失败', label: '失败', cls: 'red', detail: last.message, ts: last.createdAt };
        }
        if (last?.isToday && last.rawDetail?.windowNotOpen) {
          return { state: 'window_closed', short: '暂未开窗', label: '今日暂未开窗（等待下次探测）', cls: '', detail: last.message, ts: last.createdAt };
        }
        if (last?.isToday && (last.skipped || last.rawDetail?.skipped || ['网页态跳过', '无活动'].includes(last.rewardSummary))) return { state: 'ineligible', short: '跳过', label: last.rewardSummary || '暂不可签', cls: '', detail: last.message, ts: last.createdAt };
        const todayAlreadySucceeded = Boolean(last && (last.isTodaySuccess || (last.isToday && last.success)));
        if (prev && prev.checkedAt && (!last || !last.isToday || prev.checkedAt >= last.createdAt)) {
          if (prev.status === 'completed') return { state: 'done', short: '已完成', label: prev.label || '今日已完成', cls: 'green', detail: prev.detail || '', ts: prev.checkedAt };
          if (prev.status === 'claimable') return { state: 'pending', short: '待领', label: prev.label || '可领取', cls: 'amber', detail: prev.detail || '', ts: prev.checkedAt };
          if (prev.status === 'ineligible' && !todayAlreadySucceeded) return { state: 'ineligible', short: '未开窗', label: prev.label || '暂未开窗', cls: '', detail: prev.detail || '', ts: prev.checkedAt };
        }
        if (todayAlreadySucceeded) {
          return { state: 'done', short: fmtBjClock(last.createdAt).replace('今日 ', ''), label: '今日已完成', cls: 'green', detail: last.rewardSummary || last.message, ts: last.createdAt };
        }
        if (last && last.isToday && !last.success) {
          if (/暂无可领取|未开放新的|暂不支持|暂不满足|FREE_REWARD_REJECTED|Free 套餐|未开启签到|活动未开始|活动已结束|ineligible/i.test(String(last.message || ''))) {
            return { state: 'ineligible', short: '暂不可领', label: '暂不可领', cls: '', detail: last.message, ts: last.createdAt };
          }
          return { state: 'failed', short: '失败', label: '今日失败', cls: 'red', detail: last.message, ts: last.createdAt };
        }
        return { state: 'pending', short: '待签', label: '今日待执行', cls: 'amber', detail: last ? `上次 ${fmtBjClock(last.createdAt)}` : '尚未执行', ts: last?.createdAt || null };
      }

      function summarizeAct(act) {
        let done = 0; let pending = 0; let failed = 0; let ineligible = 0;
        const failedIds = [];
        for (const acc of enabledAccounts.value) {
          const st = accountStatusFor(acc.id, act);
          if (st.state === 'done') done++;
          else if (st.state === 'failed') { failed++; pending++; failedIds.push(acc.id); }
          else if (st.state === 'ineligible') ineligible++;
          else pending++;
        }
        return { total: enabledAccounts.value.length, done, pending, failed, ineligible, failedIds };
      }

      const todayFailures = computed(() => {
        const list = [];
        for (const act of actionableActs.value) {
          for (const acc of enabledAccounts.value) {
            const st = accountStatusFor(acc.id, act);
            if (st.state === 'failed') list.push({ acc, act, detail: st.detail || '执行失败', ts: st.ts });
          }
        }
        return list;
      });

      const nextScheduledJob = computed(() => {
        const mounted = (scheduleStatus.value.jobs || []).filter((j) => j.enabled && j.nextRunAt);
        if (!mounted.length) return null;
        return [...mounted].sort((a, b) => a.nextRunAt - b.nextRunAt)[0];
      });

      const editorCron = computed(() => {
        const e = schedEditor.value;
        return e.editMode === 'simple' ? buildCronFromVisual(e) : String(e.rawCron || '').trim();
      });
      const editorPreview = computed(() => previewNextCronRuns(editorCron.value, 3));

      const filteredLogs = computed(() => (recentLogs.value || []).filter((lg) => {
        if (lg.skipped && ['ok', 'fail'].includes(logStatusFilter.value)) return false;
        if (logStatusFilter.value === 'ok' && !lg.success) return false;
        if (logStatusFilter.value === 'fail' && lg.success) return false;
        if (logActFilter.value !== 'all' && lg.activityId !== logActFilter.value) return false;
        if (logAccFilter.value !== 'all' && lg.accountId !== logAccFilter.value) return false;
        return true;
      }));

      async function loadActivities() {
        const cid = props.channelMeta?.id;
        if (!cid) return;
        loading.value = true;
        try {
          const res = await api(`/api/channels/${cid}/activities`);
          latestByAcc.value = res.latestByAccount || {};
          previewsByAcc.value = res.previewsByAccount || {};
          recentLogs.value = res.recentLogs || [];
          supportsPreview.value = Boolean(res.supportsPreview);
          if (res.scheduleStatus) scheduleStatus.value = res.scheduleStatus;
          if (isZCode.value) {
            captchaStats.value = await api(`/api/zcode/captcha?region=${zcodeRegion.value}`).catch(() => captchaStats.value);
          }
        } catch (err) {
          emit('notify', err?.message || '加载签到与任务数据失败', 'error');
        } finally {
          loading.value = false;
        }
      }

      async function applyRecommendedPlan() {
        if (applyingRec.value) return;
        applyingRec.value = true;
        try {
          const res = await api(`/api/channels/${props.channelMeta.id}/activities/apply-recommended`, { method: 'POST', body: '{}' });
          const summary = (res.appliedSummary || []).join('、');
          emit('notify', summary ? `已按活动类型配齐推荐任务：${summary}` : '当前所有每日与周期任务均已按推荐策略配置');
          if (res.scheduleStatus) scheduleStatus.value = res.scheduleStatus;
          emit('refresh');
          await loadActivities();
        } catch (err) {
          emit('notify', err?.message || '应用推荐任务方案失败', 'error');
        } finally {
          applyingRec.value = false;
        }
      }

      async function probeAll(accountId = null) {
        if (probing.value || !props.channelMeta?.id) return;
        probing.value = true;
        try {
          const res = await api(`/api/channels/${props.channelMeta.id}/activities/preview`, {
            method: 'POST',
            body: JSON.stringify(accountId ? { accountId } : {}),
            timeoutMs: 90000,
          });
          previewsByAcc.value = res.previewsByAccount || {};
          emit('notify', `实时探测完成：已检查 ${res.probedAccounts || 0} 个启用账号`);
        } catch (err) {
          emit('notify', err?.message || '探测失败', 'error');
        } finally {
          probing.value = false;
        }
      }

      async function resolveZCodeCaptchaCfg(preferredAccId) {
        if (captchaStats.value?.config?.prefix && captchaStats.value?.config?.sceneId) {
          return captchaStats.value.config;
        }
        const accId = preferredAccId || enabledAccounts.value[0]?.id || (props.accounts || [])[0]?.id;
        if (!accId) throw new Error('请先添加至少一个 ZCode 账号以获取验证码配置');
        const cfgRes = await api(`/api/channels/${props.channelMeta.id}/activities/get_captcha_config/run`, {
          method: 'POST',
          body: JSON.stringify({ accountId: accId }),
        });
        const d = cfgRes?.result?.data || {};
        if (!d.prefix || !d.sceneId) throw new Error('上游未返回有效的阿里云滑块配置');
        return { enabled: true, prefix: d.prefix, sceneId: d.sceneId, region: d.region || 'sgp' };
      }

      async function probeZCodeGifts() {
        if (zcodeProbingGifts.value || !isZCode.value) return;
        const accId = zcodeTargetAccId.value || enabledAccounts.value[0]?.id || (props.accounts || [])[0]?.id;
        if (!accId) {
          emit('notify', '请先添加至少一个 ZCode 账号', 'warn');
          return;
        }
        zcodeProbingGifts.value = true;
        try {
          const res = await api(`/api/channels/${props.channelMeta.id}/activities/preview_plans/run`, {
            method: 'POST',
            body: JSON.stringify({ accountId: accId }),
            timeoutMs: 45000,
          });
          const plans = Array.isArray(res?.result?.data?.plans) ? res.result.data.plans : [];
          zcodeDiscoveredPlans.value = plans;
          emit('notify', res?.result?.message || (plans.length ? `探测到 ${plans.length} 个可领礼包` : '当前暂无开放可领礼包'), plans.length ? 'success' : 'info');
          await loadActivities();
        } catch (err) {
          emit('notify', `探测礼包失败：${err?.message || err}`, 'error');
        } finally {
          zcodeProbingGifts.value = false;
        }
      }

      async function checkZCodeRewards() {
        if (zcodeLoadingRewards.value || !isZCode.value) return;
        const accId = zcodeTargetAccId.value || enabledAccounts.value[0]?.id || (props.accounts || [])[0]?.id;
        if (!accId) {
          emit('notify', '请先添加至少一个 ZCode 账号', 'warn');
          return;
        }
        zcodeLoadingRewards.value = true;
        try {
          const res = await api(`/api/channels/${props.channelMeta.id}/activities/rewards_summary/run`, {
            method: 'POST',
            body: JSON.stringify({ accountId: accId }),
            timeoutMs: 30000,
          });
          if (res?.result?.success) {
            zcodeRewardsInfo.value = res.result.data || null;
            emit('notify', res.result.message || '奖励中心状态已刷新', 'success');
          } else {
            emit('notify', res?.result?.message || '查询奖励中心失败', 'warn');
          }
        } catch (err) {
          emit('notify', `查询奖励中心失败：${err?.message || err}`, 'error');
        } finally {
          zcodeLoadingRewards.value = false;
        }
      }

      async function solveZCodeCaptchaLoop(opts = {}) {
        if (solvingCaptcha.value) return;
        if (typeof R.openAliyunCaptcha !== 'function') {
          emit('notify', '当前页面未就绪阿里云安全验证组件，请强刷页面重试', 'error');
          return;
        }
        solvingCaptcha.value = true;
        zcodeClaimProgress.value = '';
        try {
          const cfg = await resolveZCodeCaptchaCfg(opts.accountIds?.[0]);
          let totalDone = 0;
          let totalOk = 0;
          const queueAccs = Array.isArray(opts.accountIds) && opts.accountIds.length > 0 ? [...opts.accountIds] : null;
          const maxRounds = queueAccs ? queueAccs.length : Math.max(1, (captchaStats.value?.pendingClaims || []).reduce((s, p) => s + Number(p.accountCount || 0), 0));
          for (let round = 0; round < maxRounds; round++) {
            const latestPending = captchaStats.value?.pendingClaims || [];
            const activePending = opts.planId
              ? (latestPending.find((p) => p.planId === opts.planId) || latestPending[0])
              : latestPending[0];
            const nextAccId = queueAccs ? queueAccs[round] : activePending?.accountIds?.[0];
            const targetPlanId = opts.planId || activePending?.planId;
            const targetActId = opts.activityId || activePending?.activityId || 'daily_claim';
            const targetCampaignId = opts.campaignId || activePending?.campaignId || '';
            if (!nextAccId && !targetPlanId) break;
            const accObj = (props.accounts || []).find((a) => a.id === nextAccId);
            zcodeClaimProgress.value = `验证领取中 (${round + 1}/${maxRounds})${accObj ? ` · ${accObj.name}` : ''}`;
            const solved = await R.openAliyunCaptcha({ ...cfg, tryTraceless: true });
            const pushRes = await api('/api/zcode/captcha', {
              method: 'POST',
              body: JSON.stringify({
                param: solved.param,
                region: solved.region,
                bucket: zcodeRegion.value,
                autoClaim: true,
                ...(targetPlanId ? { planId: targetPlanId } : {}),
                ...(targetActId ? { activityId: targetActId } : {}),
                ...(targetCampaignId ? { campaignId: targetCampaignId } : {}),
                ...(nextAccId ? { accountIds: [nextAccId] } : {}),
              }),
              timeoutMs: 60000,
            });
            captchaStats.value = pushRes;
            const resList = Array.isArray(pushRes?.autoClaim?.results) ? pushRes.autoClaim.results : [];
            totalDone += resList.length || 1;
            totalOk += resList.filter((x) => x.success).length;
            if (!queueAccs && (!pushRes?.pendingClaims || pushRes.pendingClaims.length === 0)) break;
          }
          emit('notify', `连续验证补领完成：成功 ${totalOk}/${totalDone}`, totalOk > 0 ? 'success' : 'warn');
          await loadActivities();
          emit('refresh');
        } catch (err) {
          const msg = err?.message || String(err);
          emit('notify', msg.includes('取消') ? '已中止连续验证补领' : `安全验证失败：${msg}`, msg.includes('取消') ? 'info' : 'error');
          await loadActivities();
        } finally {
          zcodeClaimProgress.value = '';
          solvingCaptcha.value = false;
        }
      }

      async function claimZCodeDirect(overridePlanId = '', overrideCampaignId = '') {
        if (!isZCode.value || runningKey.value) return;
        const planId = String(overridePlanId || zcodeManualPlanId.value || '').trim();
        const actObj = actById.value.get('daily_claim') || { id: 'daily_claim', name: '每日领取（礼包）', supportsBatch: true };
        const params = {};
        if (planId) params.planId = planId;
        if (overrideCampaignId) params.campaignId = overrideCampaignId;
        const targetAcc = zcodeTargetAccId.value;
        await runActivity(actObj, {
          ...(targetAcc ? { accountId: targetAcc } : { onlyPending: !planId }),
          ...(Object.keys(params).length > 0 ? { params } : {}),
        });
      }

      async function clearZCodePendingClaims() {
        try {
          captchaStats.value = await api(`/api/zcode/captcha/pending?region=${zcodeRegion.value}`, { method: 'DELETE' });
          emit('notify', '已清空待验证礼包队列');
        } catch (err) {
          emit('notify', err?.message || '清空失败', 'error');
        }
      }

      async function solveZCodeCaptchaAction(autoClaimNow = false) {
        if (solvingCaptcha.value) return;
        if (typeof R.openAliyunCaptcha !== 'function') {
          emit('notify', '当前页面未就绪阿里云滑块组件，请强刷页面重试', 'error');
          return;
        }
        const pending = captchaStats.value?.pendingClaims || [];
        if (autoClaimNow || pending.length > 0) {
          return solveZCodeCaptchaLoop({});
        }
        solvingCaptcha.value = true;
        try {
          const cfg = await resolveZCodeCaptchaCfg();
          emit('notify', '正在执行阿里云无痕/滑块验证…');
          const solved = await R.openAliyunCaptcha({ ...cfg, tryTraceless: true });
          const pushRes = await api('/api/zcode/captcha', {
            method: 'POST',
            body: JSON.stringify({
              param: solved.param,
              region: solved.region,
              bucket: zcodeRegion.value,
              autoClaim: false,
            }),
          });
          captchaStats.value = pushRes;
          emit('notify', '安全验证通过！已写入对应区域验证池（有效期 120 秒）');
        } catch (err) {
          emit('notify', `安全验证失败：${err?.message || err}`, 'error');
        } finally {
          solvingCaptcha.value = false;
        }
      }

      async function runActivity(act, opts = {}) {
        const key = `${act.id}:${opts.accountId || (opts.accountIds ? 'subset' : opts.onlyPending ? 'pending' : 'all')}`;
        if (runningKey.value && !opts._isCaptchaRetry) return;
        runningKey.value = key;
        try {
          const body = {};
          if (opts.accountId) body.accountId = opts.accountId;
          if (opts.accountIds && opts.accountIds.length) body.accountIds = opts.accountIds;
          if (opts.onlyPending) body.onlyPending = true;
          if (opts.params) body.params = opts.params;
          const res = await api(`/api/channels/${props.channelMeta.id}/activities/${act.id}/run`, {
            method: 'POST',
            body: JSON.stringify(body),
            timeoutMs: 120000,
          });
          if (!res.batch && res.result?.data?.code === 3007 && isZCode.value && !opts._isCaptchaRetry && typeof R.openAliyunCaptcha === 'function') {
            emit('notify', `领取 [${res.result.data.planName || res.result.data.planId || act.name}] 需要阿里云安全验证 (3007)，正在启动无痕/滑块验证…`, 'warn');
            const cfg = res.result.data.captchaConfig?.prefix ? res.result.data.captchaConfig : await resolveZCodeCaptchaCfg(opts.accountId);
            const solved = await R.openAliyunCaptcha({ ...cfg, tryTraceless: true });
            return await runActivity(act, {
              ...opts,
              _isCaptchaRetry: true,
              params: {
                ...(opts.params || {}),
                ...(res.result.data.planId ? { planId: String(res.result.data.planId) } : {}),
                ...(res.result.data.campaignId ? { campaignId: String(res.result.data.campaignId) } : {}),
                captchaVerifyParam: solved.param,
                captchaRegion: solved.region,
              },
            });
          }
          if (!res.batch && res.result?.data?.captchaRequired && res.result?.data?.captchaConfig?.prefix && !isZCode.value && !opts._isCaptchaRetry && typeof R.openAliyunCaptcha === 'function') {
            emit('notify', `[${act.name}] 需要完成官方阿里云滑块核验，请在弹出窗口滑动验证…`, 'warn');
            const capOutcome = await R.openAliyunCaptcha({
              ...res.result.data.captchaConfig,
              tryTraceless: false,
              verify: async (param) => {
                const retryRes = await api(`/api/channels/${props.channelMeta.id}/activities/${act.id}/run`, {
                  method: 'POST',
                  body: JSON.stringify({
                    accountId: opts.accountId,
                    params: {
                      ...(opts.params || {}),
                      captchaVerifyParam: param,
                      captchaRegion: res.result.data.captchaConfig?.region || 'cn',
                    },
                  }),
                  timeoutMs: 120000,
                });
                const rr = retryRes?.result || {};
                if (rr.success) return { ok: true, result: rr };
                if (rr.data?.captchaRequired || Number(rr.data?.code) === 1000201) {
                  return { ok: false, captchaFailed: true, error: rr.message || '滑块验证未通过，请重试' };
                }
                return { ok: false, error: rr.message || '领取失败' };
              },
            });
            const rr = capOutcome?.result || {};
            emit('notify', `[${act.name}] ${rr.message || '滑块核验领取成功'}`, rr.success !== false ? 'success' : 'error');
            await loadActivities();
            emit('refresh');
            return;
          }
          if (res.batch) {
            const list = Array.isArray(res.results) ? res.results : [];
            const ok = list.filter((x) => x.success).length;
            const skipped = list.filter(x => x.skipped).length;
            const fail = list.length - ok - skipped;
            const capRows = list.filter((x) => x.data?.code === 3007);
            const cap3007 = capRows.length;
            const genericCapRows = !isZCode.value ? list.filter((x) => x.data?.captchaRequired && x.data?.captchaConfig?.prefix) : [];
            if (list.length === 0) emit('notify', `[${act.name}] 本次未执行，请核对已签、跳过或暂缓状态`);
            else if (cap3007 > 0 && isZCode.value && typeof R.openAliyunCaptcha === 'function') {
              const firstCap = capRows[0].data || {};
              emit('notify', `[${act.name}] 发现可领礼包 [${firstCap.planName || firstCap.planId || ''}]，${cap3007} 个账号需验证，正在启动连续无痕/滑块补领…`, 'warn');
              await loadActivities();
              runningKey.value = '';
              await solveZCodeCaptchaLoop({
                planId: firstCap.planId || opts.params?.planId,
                activityId: firstCap.activityId || act.id,
                campaignId: firstCap.campaignId || opts.params?.campaignId,
                accountIds: capRows.map((x) => x.accountId).filter(Boolean),
              });
              return;
            }
            else if (genericCapRows.length > 0 && typeof R.openAliyunCaptcha === 'function') {
              let capOk = 0;
              for (let idx = 0; idx < genericCapRows.length; idx++) {
                const row = genericCapRows[idx];
                emit('notify', `[${act.name}] 第 ${idx + 1}/${genericCapRows.length} 个账号（${row.accountName || row.accountId}）请滑动官方阿里云验证码…`, 'warn');
                try {
                  const capOutcome = await R.openAliyunCaptcha({
                    ...row.data.captchaConfig,
                    tryTraceless: false,
                    verify: async (param) => {
                      const singleRes = await api(`/api/channels/${props.channelMeta.id}/activities/${act.id}/run`, {
                        method: 'POST',
                        body: JSON.stringify({
                          accountId: row.accountId,
                          params: {
                            ...(opts.params || {}),
                            captchaVerifyParam: param,
                            captchaRegion: row.data.captchaConfig?.region || 'cn',
                          },
                        }),
                        timeoutMs: 120000,
                      });
                      const rr = singleRes?.result || {};
                      if (rr.success) return { ok: true, result: rr };
                      if (rr.data?.captchaRequired || Number(rr.data?.code) === 1000201) {
                        return { ok: false, captchaFailed: true, error: rr.message || '滑块验证未通过，请重试' };
                      }
                      return { ok: false, error: rr.message || '领取失败' };
                    },
                  });
                  if (capOutcome?.result?.success) capOk++;
                } catch (capErr) {
                  emit('notify', `滑块核验已中止 (${capOk}/${genericCapRows.length} 成功): ${capErr?.message || capErr}`, 'warn');
                  break;
                }
              }
              emit('notify', `[${act.name}] 滑块领取完成：成功 ${ok + capOk} / ${list.length}`, capOk > 0 ? 'success' : 'warn');
            }
            else if (cap3007 > 0) emit('notify', `[${act.name}] 发现可领礼包，${cap3007} 个账号需完成安全验证 (3007)，请点击上方「连续验证补领全部」`, 'warn');
            else if (skipped === list.length && list.some((x) => x.data?.windowNotOpen)) emit('notify', `[${act.name}] 上游当前暂未开窗（不锁当天后续定时窗口，开窗后将自动探测领取）`);
            else if (skipped === list.length && list.some((x) => x.data?.inProgress)) emit('notify', `[${act.name}] 当前进行中（到站或达标后下次定时自动领奖）`);
            else emit('notify', `[${act.name}] 执行完成：成功 ${ok} / 跳过 ${skipped} / 失败 ${fail}`, fail > 0 ? 'warn' : 'success');
          } else {
            const r = res.result || {};
            emit('notify', `[${act.name}] ${r.message || (r.success ? '执行成功' : '执行失败')}`, r.success ? 'success' : 'error');
          }
          await loadActivities();
          emit('refresh');
        } catch (err) {
          emit('notify', err?.message || '执行活动失败', 'error');
        } finally {
          if (!opts._isCaptchaRetry || runningKey.value === key) {
            runningKey.value = '';
          }
        }
      }

      async function runDailyAllNow() {
        if (runningKey.value) return;
        runningKey.value = '__daily_all__';
        try {
          const res = await api(`/api/channels/${props.channelMeta.id}/activities/run-daily-all`, {
            method: 'POST',
            body: JSON.stringify({ onlyPending: true }),
            timeoutMs: 180000,
          });
          const steps = res.steps || [];
          const totalRuns = steps.reduce((s, x) => s + (x.results?.length || 0), 0);
          const okRuns = steps.reduce((s, x) => s + (x.results || []).filter((r) => r.success).length, 0);
          const skippedRuns = steps.reduce((s, x) => s + (x.results || []).filter((r) => r.skipped).length, 0);
          emit('notify', `一站式签到领礼包完成：${steps.length} 项任务，成功 ${okRuns}/${totalRuns}${skippedRuns ? `（跳过 ${skippedRuns}）` : ''}`);
          await loadActivities();
          emit('refresh');
        } catch (err) {
          emit('notify', err?.message || '一键签到领礼包失败', 'error');
        } finally {
          runningKey.value = '';
        }
      }

      async function runDailySuiteNow() {
        if (runningKey.value) return;
        runningKey.value = '__daily_suite__';
        try {
          const res = await api(`/api/channels/${props.channelMeta.id}/activities/run-suite`, { method: 'POST', body: '{}', timeoutMs: 180000 });
          const steps = res.steps || [];
          const totalRuns = steps.reduce((s, x) => s + (x.results?.length || 0), 0);
          const okRuns = steps.reduce((s, x) => s + (x.results || []).filter((r) => r.success).length, 0);
          emit('notify', `每日日常套件完成：${steps.length} 项活动，成功 ${okRuns}/${totalRuns}`);
          await loadActivities();
          emit('refresh');
        } catch (err) {
          emit('notify', err?.message || '执行日常套件失败', 'error');
        } finally {
          runningKey.value = '';
        }
      }

      async function toggleJob(job) {
        if (!job || savingSched.value) return;
        savingSched.value = true;
        try {
          const nextEn = !job.enabled;
          if (job.kind === 'checkin') {
            await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ autoCheckinEnabled: nextEn }) });
          } else if (job.kind === 'claim-suite') {
            await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ autoClaimEnabled: nextEn }) });
          } else {
            const list = [...(props.config?.extraSchedules || [])];
            if (list[job.extraIndex]) list[job.extraIndex] = { ...list[job.extraIndex], enabled: nextEn };
            await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ extraSchedules: list }) });
          }
          emit('notify', `${job.label || job.activityName} 已${nextEn ? '启用并热挂载' : '暂停'}`);
          emit('refresh');
          await loadActivities();
        } catch (err) {
          emit('notify', err?.message || '切换定时失败', 'error');
        } finally {
          savingSched.value = false;
        }
      }

      async function enableRecurringQuick(item) {
        if (savingSched.value) return;
        savingSched.value = true;
        try {
          const list = [...(props.config?.extraSchedules || [])];
          const existingIdx = list.findIndex((x) => x && x.activityId === item.activityId);
          if (existingIdx >= 0) {
            list[existingIdx] = { ...list[existingIdx], enabled: true };
          } else {
            list.push({
              activityId: item.activityId,
              cron: item.recommendedCron || '10 19 * * 1',
              enabled: true,
              label: `${item.name}（推荐周期）`,
            });
          }
          await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ extraSchedules: list }) });
          emit('notify', `已按推荐策略开启「${item.name}」（${describeCronZh(item.recommendedCron)}）`);
          emit('refresh');
          await loadActivities();
        } catch (err) {
          emit('notify', err?.message || '开启周期任务失败', 'error');
        } finally {
          savingSched.value = false;
        }
      }

      async function removeExtraJob(job) {
        if (savingSched.value || !job || job.kind !== 'extra') return;
        if (!window.confirm(`确定移除独立定时「${job.label || job.activityName}」吗？`)) return;
        savingSched.value = true;
        try {
          const list = (props.config?.extraSchedules || []).filter((_, i) => i !== job.extraIndex);
          await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ extraSchedules: list }) });
          emit('notify', '已移除该独立定时');
          emit('refresh');
          await loadActivities();
        } catch (err) {
          emit('notify', err?.message || '移除失败', 'error');
        } finally {
          savingSched.value = false;
        }
      }

      function openEditorForJob(job, extraMeta = {}) {
        const cronStr = job?.cron || extraMeta.recommendedCron || '15 9 * * *';
        const vis = parseCronToVisual(cronStr);
        schedEditor.value = {
          targetKind: job ? job.kind : 'extra',
          extraIndex: job && job.kind === 'extra' ? job.extraIndex : -1,
          activityId: job ? job.activityId : (extraMeta.activityId || ''),
          activityName: job ? job.activityName : (extraMeta.name || ''),
          isEventWindow: Boolean(extraMeta.isEventWindow),
          enabled: job ? Boolean(job.enabled) : true,
          editMode: vis.mode,
          freq: vis.freq,
          hour: vis.hour,
          minute: vis.minute,
          intervalHours: vis.intervalHours,
          weekdays: [...vis.weekdays],
          monthDay: vis.monthDay,
          rawCron: cronStr,
          windowStart: (job?.windowStart || '').slice(0, 10),
          windowEnd: (job?.windowEnd || '').slice(0, 10),
          label: job?.label || extraMeta.defaultLabel || '',
        };
        schedModalOpen.value = true;
      }

      function applyPresetToEditor(cronStr) {
        const vis = parseCronToVisual(cronStr);
        schedEditor.value.rawCron = cronStr;
        schedEditor.value.editMode = vis.mode;
        schedEditor.value.freq = vis.freq;
        schedEditor.value.hour = vis.hour;
        schedEditor.value.minute = vis.minute;
        schedEditor.value.intervalHours = vis.intervalHours;
        schedEditor.value.weekdays = [...vis.weekdays];
        schedEditor.value.monthDay = vis.monthDay;
      }

      async function saveScheduleModal() {
        if (savingSched.value) return;
        const e = schedEditor.value;
        const cronStr = editorCron.value;
        if (!editorPreview.value.valid) { emit('notify', 'Cron 格式无效', 'error'); return; }
        savingSched.value = true;
        try {
          if (e.targetKind === 'checkin') {
            await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ autoCheckinEnabled: Boolean(e.enabled), checkinCron: cronStr }) });
          } else if (e.targetKind === 'claim-suite') {
            await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ autoClaimEnabled: Boolean(e.enabled), claimCron: cronStr }) });
          } else {
            const list = [...(props.config?.extraSchedules || [])];
            const item = {
              activityId: e.activityId,
              cron: cronStr,
              enabled: Boolean(e.enabled),
              ...(e.label.trim() ? { label: e.label.trim() } : {}),
              ...(e.windowStart.trim() ? { windowStart: e.windowStart.trim() } : {}),
              ...(e.windowEnd.trim() ? { windowEnd: e.windowEnd.trim() } : {}),
            };
            if (e.extraIndex >= 0 && e.extraIndex < list.length) list[e.extraIndex] = item;
            else list.push(item);
            await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ extraSchedules: list }) });
          }
          schedModalOpen.value = false;
          emit('notify', `任务定时已保存并热生效（${describeCronZh(cronStr)}）`);
          emit('refresh');
          await loadActivities();
        } catch (err) {
          emit('notify', err?.message || '保存失败', 'error');
        } finally {
          savingSched.value = false;
        }
      }

      watch(() => props.channelMeta?.id, () => { loadActivities(); }, { immediate: true });
      watch(() => props.accounts, (list) => {
        const firstId = (list || []).find((a) => a.enabled)?.id || (list || [])[0]?.id || '';
        const next = { ...cardAccPick.value };
        for (const a of allActs.value) { if (!next[a.id] && firstId) next[a.id] = firstId; }
        cardAccPick.value = next;
      }, { immediate: true });
      onMounted(() => { loadActivities(); });

      return () => {
        const plan = taskPlan.value;
        const pAct = primaryCheckin.value;
        const pSum = pAct ? summarizeAct(pAct) : { total: enabledAccounts.value.length, done: 0, pending: 0, failed: 0, failedIds: [] };
        const pPct = pSum.total > 0 ? Math.round((pSum.done / pSum.total) * 100) : 0;
        const nxt = nextScheduledJob.value;
        const runningList = scheduleStatus.value.running || [];
        const retryList = scheduleStatus.value.pendingRetries || [];
        const recurringActive = plan.recurring.filter((x) => x.active).length;
        const oneTimeUnclaimed = plan.oneTime.reduce((s, x) => s + Number(x.unclaimedCount || 0), 0);
        const oneTimeTotalEnabled = plan.oneTime.reduce((s, x) => s + Number(x.totalEnabled || 0), 0);
        const uncfgCount = Number(plan.unconfiguredRecommendedCount || 0);

        return h('div', { class: 'cph-av2-root' }, [
          /* ── 1. Compact Lifecycle Summary & Action Bar ── */
          h('section', { class: 'panel cph-av2-hero-strip' }, [
            h('div', { class: 'cph-av2-hero-left' }, [
              pAct
                ? h('div', { class: 'cph-av2-prog-block' }, [
                    h('div', { class: 'cph-av2-prog-head' }, [
                      h('strong', { style: { 'font-size': '13.5px', color: 'var(--ink)' } }, '今日签到'),
                      h('span', { class: wt(['pill tabular', pSum.pending === 0 && pSum.total > 0 ? 'green' : pSum.failed > 0 ? 'red' : 'amber']) }, `${pSum.done} / ${pSum.total}`),
                      nxt ? h('span', { class: 'text-muted mono', style: { 'font-size': '11px' } }, `下次 ${fmtBjClock(nxt.nextRunAt)}`) : null,
                    ]),
                    h('div', { class: 'cph-av2-prog-track' }, [
                      h('div', { class: wt(['cph-av2-prog-fill', pSum.failed > 0 ? 'warn' : 'ok']), style: { width: `${pPct}%` } }),
                    ]),
                  ])
                : null,
              /* Lifecycle Track Pills (only render tracks that exist for this channel!) */
              h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                plan.daily.length > 0 ? h('span', { class: 'pill green' }, `每日任务 ${plan.daily.length} 项`) : null,
                plan.recurring.length > 0 ? h('span', { class: wt(['pill', recurringActive > 0 ? 'blue' : 'amber']) }, `长期/周期 ${recurringActive}/${plan.recurring.length} 运行`) : null,
                plan.oneTime.length > 0 ? h('span', { class: wt(['pill', oneTimeTotalEnabled === 0 ? '' : oneTimeUnclaimed > 0 ? 'purple' : 'green']) }, oneTimeTotalEnabled === 0 ? '一次性 · 暂无账号' : oneTimeUnclaimed > 0 ? `一次性待领 ${oneTimeUnclaimed} 号` : '一次性已领完') : null,
              ]),
            ]),
            h('div', { class: 'cph-av2-hero-actions' }, [
              uncfgCount > 0
                ? h('button', { type: 'button', class: 'btn primary sm', disabled: applyingRec.value, onClick: applyRecommendedPlan }, [h(Icon, { name: 'zap', size: 13 }), applyingRec.value ? ' 配置中...' : ` 一键按类型配齐推荐定时 (${uncfgCount})`])
                : null,
              pAct && !isZCode.value && (suiteJob.value || plan.daily.length > 1)
                ? h('button', { type: 'button', class: uncfgCount > 0 ? 'btn sm' : 'btn primary sm', disabled: Boolean(runningKey.value) || pSum.total === 0, onClick: runDailyAllNow }, [h(Icon, { name: 'check', size: 13 }), runningKey.value === '__daily_all__' ? ' 签到领礼包中...' : ' 一键签到领礼包'])
                : (pAct && pSum.pending > 0
                    ? h('button', { type: 'button', class: uncfgCount > 0 ? 'btn sm' : 'btn primary sm', disabled: Boolean(runningKey.value) || pSum.total === 0, onClick: () => runActivity(pAct, { onlyPending: true }) }, [h(Icon, { name: 'check', size: 13 }), runningKey.value === `${pAct.id}:pending` ? ' 执行中...' : (isZCode.value ? ` 一键签到领礼包 (${pSum.pending})` : ` 补签今日 (${pSum.pending})`)])
                    : null),
              pAct && pSum.failedIds.length > 0
                ? h('button', { type: 'button', class: 'btn danger sm', disabled: Boolean(runningKey.value), onClick: () => runActivity(pAct, { accountIds: pSum.failedIds }) }, `重试失败 (${pSum.failedIds.length})`)
                : null,
              supportsPreview.value
                ? h('button', { type: 'button', class: 'btn sm', disabled: probing.value, onClick: () => probeAll(null) }, [h(Icon, { name: 'search', size: 13 }), probing.value ? ' 探测中...' : ' 探测活动'])
                : null,
              h('button', { type: 'button', class: 'btn sm', disabled: loading.value, onClick: loadActivities }, [h(Icon, { name: 'refresh', size: 13 }), ' 刷新']),
            ]),
          ]),

          /* ZCode Gift Direct-Claim, Aliyun Traceless/Slider Pool & Rewards Bar */
          isZCode.value
            ? (() => {
                const st = captchaStats.value || {};
                const pending = Array.isArray(st.pendingClaims) ? st.pendingClaims : [];
                const pendingTotalAccs = pending.reduce((s, p) => s + Number(p.accountCount || 0), 0);
                const readyCnt = Number(st.ready || 0);
                const cfgRegion = st.config?.region || 'sgp';
                const discovered = Array.isArray(zcodeDiscoveredPlans.value) ? zcodeDiscoveredPlans.value : [];
                const rw = zcodeRewardsInfo.value;
                return h('div', {
                  class: 'panel',
                  style: {
                    padding: '10px 14px',
                    'margin-bottom': '10px',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '8px',
                    ...(pending.length > 0 ? { 'border-color': 'rgba(217, 119, 6, 0.55)', background: 'rgba(254, 243, 199, 0.2)' } : {}),
                  },
                }, [
                  /* Row 1: Captcha Pool + Pending 3007 Queue */
                  h('div', { class: 'row', style: { 'justify-content': 'space-between', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' } }, [
                    h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                      h('strong', { style: { 'font-size': '12.5px', color: 'var(--ink)' } }, 'ZCode 礼包直领与验证池'),
                      h('span', { class: wt(['pill', readyCnt > 0 ? 'green' : 'slate']), style: { 'font-size': '11px' } }, `验证池 ${readyCnt} 枚 · ${cfgRegion}`),
                      pending.length > 0
                        ? h('span', { class: 'pill red', style: { 'font-size': '11px' } }, `待验证礼包：${pending.map((p) => `${p.planName || p.planId} (${p.accountCount}号)`).join('、')}`)
                        : h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '签到日活 + 每日/活动/周末礼包已合一，按多窗口自动探测领取；待领队列持久化防重启丢失'),
                      zcodeClaimProgress.value
                        ? h('span', { class: 'pill blue', style: { 'font-size': '11px' } }, zcodeClaimProgress.value)
                        : null,
                    ]),
                    h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                      pending.length > 0
                        ? h('button', { type: 'button', class: 'btn primary sm', disabled: solvingCaptcha.value, onClick: () => solveZCodeCaptchaLoop({}) }, solvingCaptcha.value ? (zcodeClaimProgress.value || '验证补领中...') : `连续验证补领全部 (${pendingTotalAccs}号)`)
                        : null,
                      pending.length > 0
                        ? h('button', { type: 'button', class: 'btn ghost sm', disabled: solvingCaptcha.value, onClick: clearZCodePendingClaims }, '清空待领')
                        : null,
                      h('button', { type: 'button', class: 'btn sm', disabled: solvingCaptcha.value, onClick: () => solveZCodeCaptchaAction(false) }, solvingCaptcha.value ? '验证中...' : '+1 预存验证'),
                      h('button', { type: 'button', class: 'btn sm', disabled: zcodeLoadingRewards.value || enabledAccounts.value.length === 0, onClick: checkZCodeRewards }, zcodeLoadingRewards.value ? '查询中...' : '查奖励中心'),
                    ]),
                  ]),
                  /* Row 2: Manual planId Direct Claim Bar */
                  h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                    h('input', {
                      type: 'text',
                      class: 'input',
                      style: { flex: '1', 'min-width': '200px', height: '28px', 'font-size': '12px' },
                      placeholder: '可选：输入官方活动礼包 planId（留空则自动探测 billing/preview 与 marketing/touch）',
                      value: zcodeManualPlanId.value,
                      onInput: (ev) => { zcodeManualPlanId.value = ev.target.value; },
                    }),
                    h('select', {
                      class: 'input',
                      style: { width: '160px', height: '28px', 'font-size': '12px' },
                      value: zcodeTargetAccId.value,
                      onChange: (ev) => { zcodeTargetAccId.value = ev.target.value; },
                    }, [
                      h('option', { value: '' }, `全部启用账号 (${enabledAccounts.value.length})`),
                      ...enabledAccounts.value.map((a) => h('option', { key: a.id, value: a.id }, a.name)),
                    ]),
                    h('button', {
                      type: 'button',
                      class: 'btn sm',
                      disabled: zcodeProbingGifts.value || enabledAccounts.value.length === 0,
                      onClick: probeZCodeGifts,
                    }, zcodeProbingGifts.value ? '探测中...' : '探测可领礼包'),
                    h('button', {
                      type: 'button',
                      class: 'btn primary sm',
                      disabled: Boolean(runningKey.value) || solvingCaptcha.value || enabledAccounts.value.length === 0,
                      onClick: () => claimZCodeDirect(),
                    }, runningKey.value.startsWith('daily_claim:') ? '领取中...' : (zcodeManualPlanId.value.trim() ? '按 ID 领取礼包' : '立即探测并领取')),
                  ]),
                  /* Row 3: Discovered live claimable gifts */
                  discovered.length > 0
                    ? h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap', 'padding-top': '4px', 'border-top': '1px solid var(--border)' } }, [
                        h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '发现可领礼包：'),
                        ...discovered.map((p) => h('div', {
                          key: p.planId,
                          class: 'row',
                          style: { gap: '6px', padding: '3px 8px', border: '1px solid var(--border)', 'border-radius': '6px', background: 'var(--surface)', 'font-size': '11.5px' },
                        }, [
                          h('strong', null, p.name || p.planId),
                          h('span', { class: 'mono text-muted' }, p.planId),
                          h('button', {
                            type: 'button',
                            class: 'btn primary sm',
                            style: { height: '22px', padding: '0 8px', 'font-size': '11px' },
                            disabled: Boolean(runningKey.value) || solvingCaptcha.value,
                            onClick: () => claimZCodeDirect(p.planId, p.campaignId || ''),
                          }, '全号领取'),
                        ])),
                      ])
                    : null,
                  /* Row 4: Rewards Center Summary (on demand) */
                  rw
                    ? h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'padding-top': '4px', 'border-top': '1px solid var(--border)', 'font-size': '11.5px' } }, [
                        h('span', { class: wt(['pill', rw.online ? 'green' : 'slate']) }, rw.online ? '奖励中心在线' : '奖励中心未开活动'),
                        rw.inviteCode ? h('span', { class: 'mono' }, `邀请码：${rw.inviteCode}`) : null,
                        h('span', { class: 'text-muted' }, `奖励任务 ${rw.taskCount ?? 0} 项 · 累计奖励记录 ${rw.recordsCount ?? 0} 条`),
                      ])
                    : null,
                ]);
              })()
            : null,

          /* Raccoon Daily Claim Human-in-the-Loop Slider Bar (official Aliyun Captcha v2) */
          isRaccoon.value && pAct
            ? h('div', {
                class: 'panel',
                style: {
                  padding: '10px 14px',
                  'margin-bottom': '10px',
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  gap: '10px',
                  'flex-wrap': 'wrap',
                  ...(pSum.pending > 0 ? { 'border-color': 'rgba(217, 119, 6, 0.5)', background: 'rgba(254, 243, 199, 0.18)' } : {}),
                },
              }, [
                h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                  h('strong', { style: { 'font-size': '12.5px', color: 'var(--ink)' } }, '小浣熊每日积分滑块直领'),
                  pSum.pending > 0
                    ? h('span', { class: 'pill amber', style: { 'font-size': '11px' } }, `今日待验证领取 ${pSum.pending} / ${pSum.total} 号`)
                    : h('span', { class: 'pill green', style: { 'font-size': '11px' } }, `今日全部已领取 (${pSum.done}/${pSum.total})`),
                  h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '商汤上游已将每日 +500/+300 积分升级为官方阿里云滑块核验，定时任务每日自动探活余额并标记待领，点击右侧按钮逐号弹出官方滑块即刻到账'),
                ]),
                pSum.pending > 0
                  ? h('button', {
                      type: 'button',
                      class: 'btn primary sm',
                      disabled: Boolean(runningKey.value) || pSum.total === 0,
                      onClick: () => runActivity(pAct, { onlyPending: true }),
                    }, runningKey.value.startsWith(`${pAct.id}:`) ? '滑块核验领取中...' : `弹出官方滑块逐号领取 (${pSum.pending}号)`)
                  : null,
              ])
            : null,

          /* Live Running / Retry Banner */
          h('div', { class: 'text-muted', style: { 'font-size': '11.5px', 'margin-bottom': '6px' } },
            '全天容错策略：超时/网络/5xx 立即重试 1 次 + 7 轮递进退避（5m → 4h，跨午夜前 23:40 末次补签）+ 每日 12:30 / 16:30 / 20:30 / 22:30 自动兜底补签；每 10 分钟核对漏签和重新登录的账号' +
            (scheduleStatus.value.catchup ? ` · 最近兜底 ${fmtBjClock(scheduleStatus.value.catchup.at)} (${scheduleStatus.value.catchup.activityId} ${scheduleStatus.value.catchup.ok}/${scheduleStatus.value.catchup.attempted})` : '')),
          scheduleStatus.value.recovery ? h('div',{class:'text-muted'},`重启补签 ${fmtBjClock(scheduleStatus.value.recovery.at)} · ${scheduleStatus.value.recovery.activityId} · 成功 ${scheduleStatus.value.recovery.ok}/${scheduleStatus.value.recovery.attempted}`) : null,
          scheduleStatus.value.review?.length ? h('div',{class:'cph-av2-live-banner'},
            scheduleStatus.value.review.map((e,i) => h('span',{key:i},`${e.activityId} · ${e.accountName || ""} · ${fmtBjClock(e.at)} · ${{captcha_required:'等待人工验证',auth_required:'登录失效，更新凭据后自动补签',running:'中断待核对',uncertain:'结果未知，请核对后再执行',failed:'执行失败',expired:'重试窗口已结束',exhausted:'重试已用尽'}[e.state] || '待核对'}`))) : null,
          runningList.length > 0 || retryList.length > 0
            ? h('div', { class: 'cph-av2-live-banner' }, [
                runningList.length > 0 ? h('span', { class: 'pill blue' }, `后台执行中：${runningList.join(', ')}`) : null,
                ...retryList.map((r) => h('span', { key: `${r.activityId}:${r.dueAt}`, class: 'pill amber' }, `退避重试队列：${r.activityId} (${r.accountCount} 号) · ${r.round ? `第 ${r.round} 次` : `等待空闲`} · ${fmtBjClock(r.dueAt)}`)),
              ])
            : null,

          /* ── 2. Clean 3-View Switcher ── */
          h('div', { class: 'cph-av2-nav-row' }, [
            h('div', { class: 'segmented', role: 'tablist' }, [
              h('button', { type: 'button', class: wt(['seg-btn', { active: activeView.value === 'tracks' }]), onClick: () => { activeView.value = 'tracks'; } }, [
                h('span', null, '分轨任务方案'), h('span', { class: 'seg-count' }, String(allActs.value.length)),
              ]),
              h('button', { type: 'button', class: wt(['seg-btn', { active: activeView.value === 'matrix' }]), onClick: () => { activeView.value = 'matrix'; } }, [
                h('span', null, '账号打卡矩阵'), h('span', { class: 'seg-count' }, String(enabledAccounts.value.length)),
              ]),
              h('button', { type: 'button', class: wt(['seg-btn', { active: activeView.value === 'logs' }]), onClick: () => { activeView.value = 'logs'; } }, [
                h('span', null, '执行流水'), h('span', { class: 'seg-count' }, String(recentLogs.value.length)),
              ]),
            ]),
            todayFailures.value.length > 0
              ? h('span', { class: 'pill red' }, `今日有 ${todayFailures.value.length} 项执行失败`)
              : null,
          ]),

          /* ── VIEW 1: 4-Track Lifecycle Task Board ── */
          activeView.value === 'tracks'
            ? h('div', { class: 'cph-av2-stack' }, [
                /* Failure Highlight Strip */
                todayFailures.value.length > 0
                  ? h('div', { class: 'cph-av2-fail-box' }, [
                      h('div', { class: 'cph-av2-fail-head' }, [
                        h('strong', null, `今日失败提醒（${todayFailures.value.length} 条）`),
                        h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '可直接单条重试'),
                      ]),
                      ...todayFailures.value.slice(0, 6).map((f, idx) => h('div', { key: idx, class: 'cph-av2-fail-row' }, [
                        h('span', { style: { 'font-weight': '600', 'white-space': 'nowrap' } }, f.acc.name),
                        h('span', { class: 'pill', style: { 'font-size': '10.5px' } }, f.act.name),
                        h('span', { class: 'cph-av2-fail-msg' }, f.detail),
                        h('button', { type: 'button', class: 'btn sm', disabled: Boolean(runningKey.value), onClick: () => runActivity(f.act, { accountId: f.acc.id }) }, '重试'),
                      ])),
                    ])
                  : null,

                /* ── TRACK A: Daily Tasks (00:00 Beijing reset · daily cron) ── */
                plan.daily.length > 0
                  ? h('section', { class: 'panel cph-av2-track-panel' }, [
                      h('div', { class: 'panel-header' }, [
                        h('div', null, [
                          h('div', { class: 'row', style: { gap: '7px' } }, [
                            h('span', { class: 'pill green' }, '每日任务'),
                            h('span', { class: 'panel-title' }, '每日打卡与日常任务'),
                          ]),
                          h('div', { class: 'panel-subtitle' }, '每天 00:00（北京时间）自动重置；适合固定时刻定时执行，已完成的账号自动跳过'),
                        ]),
                        /* If channel has a daily suite of secondary daily tasks, expose suite timer right in the header! */
                        suiteJob.value
                          ? h('div', { class: 'cph-av2-suite-chip' }, [
                              h('label', { class: 'cph-st-switch', title: '开启/暂停每日日常套件统一巡检' }, [
                                h('input', { type: 'checkbox', checked: Boolean(suiteJob.value.enabled), disabled: savingSched.value, onChange: () => toggleJob(suiteJob.value) }),
                                h('span', { class: 'cph-st-slider' }),
                              ]),
                              h('div', { style: { 'font-size': '11.5px', 'line-height': '1.3' } }, [
                                h('div', { style: { 'font-weight': '600', color: 'var(--ink)' } }, `日常套件 ${describeCronZh(suiteJob.value.cron)}`),
                                h('div', { class: 'text-muted' }, suiteJob.value.enabled && suiteJob.value.nextRunAt ? `下次 ${fmtBjClock(suiteJob.value.nextRunAt)}` : '已暂停'),
                              ]),
                              h('button', { type: 'button', class: 'btn ghost sm', onClick: () => openEditorForJob(suiteJob.value) }, '改时'),
                              h('button', { type: 'button', class: 'btn sm', disabled: Boolean(runningKey.value), onClick: runDailySuiteNow }, runningKey.value === '__daily_suite__' ? '运行中' : '试跑套件'),
                            ])
                          : null,
                      ]),
                      h('div', { class: 'cph-av2-job-list' }, plan.daily.map((item) => {
                        const actObj = actById.value.get(item.activityId) || { id: item.activityId, name: item.name, _kind: 'daily_checkin', supportsBatch: true };
                        const sm = summarizeAct(actObj);
                        const job = item.boundJob;
                        const canDirectToggle = item.isPrimaryCheckin || (job && job.kind === 'extra');
                        const pickId = cardAccPick.value[item.activityId] || enabledAccounts.value[0]?.id || '';
                        return h('div', { key: item.activityId, class: 'cph-av2-track-row' }, [
                          h('div', { class: 'cph-av2-track-left' }, [
                            h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                              h('strong', { style: { 'font-size': '13.5px', color: 'var(--ink)' } }, item.name),
                              item.isPrimaryCheckin ? h('span', { class: 'pill blue', style: { 'font-size': '10px' } }, '主签到') : null,
                              item.includedInPrimaryCheckin ? h('span', { class: 'pill', style: { 'font-size': '10px' } }, '随主签到自动跑') : null,
                              !item.isPrimaryCheckin && !item.includedInPrimaryCheckin && item.inDailySuite ? h('span', { class: 'pill', style: { 'font-size': '10px' } }, '已入日常套件') : null,
                              h('span', { class: wt(['pill tabular', sm.pending === 0 && sm.total > 0 ? 'green' : sm.failed > 0 ? 'red' : 'amber']), style: { 'font-size': '10.5px' } }, `今日 ${sm.done}/${sm.total}`),
                            ]),
                            h('div', { class: 'text-muted', style: { 'font-size': '12px', 'margin-top': '2px' } }, item.description || item.windowHint),
                          ]),
                          /* Schedule control column */
                          h('div', { class: 'cph-av2-track-sched' }, item.includedInPrimaryCheckin
                            ? [h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '无需单独定时（主签到已包含）')]
                            : [
                                canDirectToggle && job
                                  ? h('label', { class: 'cph-st-switch', title: job.enabled ? '暂停定时' : '开启定时' }, [
                                      h('input', { type: 'checkbox', checked: Boolean(job.enabled), disabled: savingSched.value, onChange: () => toggleJob(job) }),
                                      h('span', { class: 'cph-st-slider' }),
                                    ])
                                  : null,
                                h('div', { class: 'cph-av2-sched-info' }, [
                                  h('div', { style: { 'font-size': '12px', 'font-weight': '600', color: job?.enabled ? 'var(--ink)' : 'var(--muted)' } }, job ? `${describeCronZh(job.cron)}${job.kind === 'claim-suite' ? ' (套件)' : ''}` : `建议 ${describeCronZh(item.recommendedCron)}`),
                                  h('div', { class: 'tabular', style: { 'font-size': '11px', color: job?.enabled ? 'var(--emerald)' : 'var(--muted)' } }, job?.enabled && job.nextRunAt ? `下次 ${fmtBjClock(job.nextRunAt)} · ${fmtCountdown(job.nextRunAt)}` : '定时未开启'),
                                ]),
                                h('button', {
                                  type: 'button',
                                  class: 'btn ghost sm',
                                  onClick: () => openEditorForJob(item.isPrimaryCheckin ? job : (job && job.kind === 'extra' ? job : null), { activityId: item.activityId, name: item.name, recommendedCron: item.recommendedCron }),
                                }, [h(Icon, { name: 'clock', size: 12 }), ' 改时']),
                              ]),
                          /* Execution controls */
                          h('div', { class: 'cph-av2-track-ops' }, [
                            h('button', { type: 'button', class: 'btn primary sm', disabled: Boolean(runningKey.value) || sm.total === 0, onClick: () => runActivity(actObj, { onlyPending: true }) }, runningKey.value === `${item.activityId}:pending` ? '执行中' : `补签 (${sm.pending})`),
                            sm.failedIds.length > 0
                              ? h('button', { type: 'button', class: 'btn danger sm', disabled: Boolean(runningKey.value), onClick: () => runActivity(actObj, { accountIds: sm.failedIds }) }, `重试 (${sm.failedIds.length})`)
                              : h('button', { type: 'button', class: 'btn sm', disabled: Boolean(runningKey.value) || sm.total === 0, onClick: () => runActivity(actObj, { onlyPending: false }) }, '全量'),
                            enabledAccounts.value.length > 0
                              ? h('select', {
                                  class: 'input cph-av2-mini-sel',
                                  value: pickId,
                                  title: '选择单号立即执行',
                                  onChange: (e) => {
                                    const id = e.target.value;
                                    cardAccPick.value = { ...cardAccPick.value, [item.activityId]: id };
                                    if (id) runActivity(actObj, { accountId: id });
                                  },
                                }, [
                                  h('option', { value: '' }, '单号执行…'),
                                  ...enabledAccounts.value.map((a) => h('option', { key: a.id, value: a.id }, a.name)),
                                ])
                              : null,
                          ]),
                        ]);
                      })),
                    ])
                  : null,

                /* ── TRACK B: Long-Term Periodic & Event-Window Tasks ── */
                plan.recurring.length > 0
                  ? h('section', { class: 'panel cph-av2-track-panel' }, [
                      h('div', { class: 'panel-header' }, [
                        h('div', null, [
                          h('div', { class: 'row', style: { gap: '7px' } }, [
                            h('span', { class: 'pill amber' }, '长期 / 周期 / 限时'),
                            h('span', { class: 'panel-title' }, '长期周期与固定时段窗口任务'),
                          ]),
                          h('div', { class: 'panel-subtitle' }, '每项活动独立配置每周/周期频率与生效起止日期；限时活动超期后自动休眠，不产生无效请求'),
                        ]),
                        h('span', { class: 'pill tabular' }, `活跃 ${recurringActive} / ${plan.recurring.length}`),
                      ]),
                      h('div', { class: 'cph-av2-job-list' }, plan.recurring.map((item) => {
                        const actObj = actById.value.get(item.activityId) || { id: item.activityId, name: item.name, _kind: 'scheduled_recurring', supportsBatch: true };
                        const sm = summarizeAct(actObj);
                        const job = item.boundJob;
                        const statusPill = !job
                          ? { cls: 'amber', text: '未配置定时' }
                          : !job.enabled
                            ? { cls: '', text: item.isEventWindow ? '已预置（请设窗口后开启）' : '已暂停' }
                            : !job.inWindow
                              ? { cls: 'amber', text: '窗口外已休眠' }
                              : { cls: 'green', text: '周期运行中' };

                        return h('div', { key: item.activityId, class: 'cph-av2-track-row' }, [
                          h('div', { class: 'cph-av2-track-left' }, [
                            h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                              h('strong', { style: { 'font-size': '13.5px', color: 'var(--ink)' } }, item.name),
                              h('span', { class: wt(['pill', item.isEventWindow ? 'amber' : 'blue']), style: { 'font-size': '10px' } }, item.isEventWindow ? '阶段限时窗口' : item.frequencyLabel),
                              h('span', { class: `pill ${statusPill.cls}`, style: { 'font-size': '10px' } }, statusPill.text),
                              h('span', { class: 'pill tabular', style: { 'font-size': '10.5px' } }, `今日 ${sm.done}/${sm.total}`),
                            ]),
                            h('div', { class: 'text-muted', style: { 'font-size': '12px', 'margin-top': '2px' } }, item.windowHint || item.description),
                            job && (job.windowStart || job.windowEnd)
                              ? h('div', { class: 'text-muted mono', style: { 'font-size': '11px', 'margin-top': '3px' } }, `生效窗口：${job.windowStart || '不限'} ~ ${job.windowEnd || '长期'}`)
                              : (item.isEventWindow ? h('div', { style: { 'font-size': '11px', color: 'var(--amber)', 'margin-top': '3px' } }, '提示：阶段性活动建议点击「设周期/窗口」配置起止日期') : null),
                          ]),
                          h('div', { class: 'cph-av2-track-sched' }, job
                            ? [
                                h('label', { class: 'cph-st-switch', title: job.enabled ? '暂停此周期任务' : '启用此周期任务' }, [
                                  h('input', { type: 'checkbox', checked: Boolean(job.enabled), disabled: savingSched.value, onChange: () => toggleJob(job) }),
                                  h('span', { class: 'cph-st-slider' }),
                                ]),
                                h('div', { class: 'cph-av2-sched-info' }, [
                                  h('div', { style: { 'font-size': '12px', 'font-weight': '600', color: job.enabled ? 'var(--ink)' : 'var(--muted)' } }, describeCronZh(job.cron)),
                                  h('div', { class: 'tabular', style: { 'font-size': '11px', color: job.enabled && job.inWindow ? 'var(--emerald)' : 'var(--muted)' } }, job.enabled && job.nextRunAt ? `下次 ${fmtBjClock(job.nextRunAt)} · ${fmtCountdown(job.nextRunAt)}` : '未挂载触发'),
                                ]),
                              ]
                            : [
                                h('div', { class: 'cph-av2-sched-info' }, [
                                  h('div', { style: { 'font-size': '12px', 'font-weight': '600', color: 'var(--ink-secondary)' } }, `推荐：${describeCronZh(item.recommendedCron)}`),
                                  h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, item.isEventWindow ? '可指定活动起止日期' : '尚未挂载独立定时'),
                                ]),
                              ]),
                          h('div', { class: 'cph-av2-track-ops' }, [
                            !job && !item.isEventWindow
                              ? h('button', { type: 'button', class: 'btn primary sm', disabled: savingSched.value, onClick: () => enableRecurringQuick(item) }, '按推荐开启')
                              : null,
                            h('button', {
                              type: 'button',
                              class: !job && item.isEventWindow ? 'btn primary sm' : 'btn sm',
                              onClick: () => openEditorForJob(job, { activityId: item.activityId, name: item.name, recommendedCron: item.recommendedCron, isEventWindow: item.isEventWindow }),
                            }, [h(Icon, { name: 'clock', size: 12 }), job ? ' 编辑周期/窗口' : ' 设周期/窗口']),
                            h('button', { type: 'button', class: 'btn sm', disabled: Boolean(runningKey.value) || sm.total === 0, onClick: () => runActivity(actObj, { onlyPending: true }) }, [h(Icon, { name: 'play', size: 11 }), ' 立即执行']),
                            job ? h('button', { type: 'button', class: 'btn ghost sm text-rose', disabled: savingSched.value, onClick: () => removeExtraJob(job) }, [h(Icon, { name: 'trash', size: 12 })]) : null,
                          ]),
                        ]);
                      })),
                    ])
                  : null,

                /* ── TRACK C: One-Time Gifts (Permanent Archive · NO Daily Cron!) ── */
                plan.oneTime.length > 0
                  ? h('section', { class: 'panel cph-av2-track-panel' }, [
                      h('div', { class: 'panel-header' }, [
                        h('div', null, [
                          h('div', { class: 'row', style: { gap: '7px' } }, [
                            h('span', { class: 'pill purple' }, '一次性任务'),
                            h('span', { class: 'panel-title' }, '一次性新手 / 首登礼包（领完即归档）'),
                          ]),
                          h('div', { class: 'panel-subtitle' }, '单账号永久仅领一次：新号入库/登录时自动补领一次，已领账号永久跳过，绝不挂载每日循环定时'),
                        ]),
                        h('span', { class: 'pill green', style: { 'font-size': '11px' } }, '新号入库自动触发'),
                      ]),
                      h('div', { class: 'cph-av2-job-list' }, plan.oneTime.map((item) => {
                        const actObj = actById.value.get(item.activityId) || { id: item.activityId, name: item.name, _kind: 'one_time', supportsBatch: true };
                        const pct = item.totalEnabled > 0 ? Math.round((item.claimedCount / item.totalEnabled) * 100) : 0;
                        const showDetail = Boolean(expandedOneTime.value[item.activityId]);
                        const unclaimedIds = (item.unclaimedAccounts || []).map((u) => u.id);
                        return h('div', { key: item.activityId, class: 'cph-av2-onetime-row' }, [
                          h('div', { class: 'cph-av2-onetime-top' }, [
                            h('div', { style: { flex: '1', 'min-width': '220px' } }, [
                              h('div', { class: 'row', style: { gap: '7px', 'flex-wrap': 'wrap' } }, [
                                h('strong', { style: { 'font-size': '13.5px', color: 'var(--ink)' } }, item.name),
                                Number(item.totalEnabled || 0) === 0
                                  ? h('span', { class: 'pill' }, '暂无启用账号 · 入库新号后自动补领')
                                  : item.allClaimed
                                    ? h('span', { class: 'pill green' }, `✓ 全员已领完 (${item.claimedCount}/${item.totalEnabled}) · 已归档`)
                                    : h('span', { class: 'pill purple tabular' }, `已永久领 ${item.claimedCount} / ${item.totalEnabled} · 尚有 ${item.unclaimedCount} 号未领`),
                              ]),
                              h('div', { class: 'text-muted', style: { 'font-size': '12px', 'margin-top': '3px' } }, item.windowHint || item.description),
                              h('div', { class: 'cph-av2-prog-track', style: { 'max-width': '340px', 'margin-top': '7px' } }, [
                                h('div', { class: 'cph-av2-prog-fill ok', style: { width: `${pct}%` } }),
                              ]),
                            ]),
                            h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                              !item.allClaimed && unclaimedIds.length > 0
                                ? h('button', {
                                    type: 'button',
                                    class: 'btn primary sm',
                                    disabled: Boolean(runningKey.value),
                                    onClick: () => runActivity(actObj, { accountIds: unclaimedIds, onlyPending: true }),
                                  }, runningKey.value.startsWith(`${item.activityId}:`) ? '补领中...' : `一键仅补领未领账号 (${unclaimedIds.length})`)
                                : null,
                              h('button', {
                                type: 'button',
                                class: 'btn ghost sm',
                                onClick: () => { expandedOneTime.value = { ...expandedOneTime.value, [item.activityId]: !showDetail }; },
                              }, showDetail ? '收起账号明细 ▴' : '查看领取明细 ▾'),
                            ]),
                          ]),
                          /* Unclaimed account badges shown directly if any remain */
                          !item.allClaimed && item.unclaimedAccounts.length > 0
                            ? h('div', { class: 'cph-av2-onetime-unclaimed' }, [
                                h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '待领账号：'),
                                ...item.unclaimedAccounts.map((u) => h('button', {
                                  key: u.id,
                                  type: 'button',
                                  class: wt(['pill', u.lastError ? 'red' : 'amber']),
                                  style: { cursor: 'pointer', 'font-size': '11px' },
                                  title: u.lastError ? `上次失败：${u.lastError}（点击单号补领）` : '点击单号领取',
                                  disabled: Boolean(runningKey.value),
                                  onClick: () => runActivity(actObj, { accountId: u.id }),
                                }, `${u.name}${u.lastError ? ' (上次失败)' : ''}`)),
                              ])
                            : null,
                          showDetail
                            ? h('div', { class: 'cph-av2-onetime-detail' }, (item.claimedAccounts || []).length === 0
                                ? [h('span', { class: 'text-muted', style: { 'font-size': '12px' } }, '尚无已领取账号记录')]
                                : item.claimedAccounts.map((c) => h('span', { key: c.id, class: 'pill green', style: { 'font-size': '11px' } }, `✓ ${c.name} (${fmtBjClock(c.at)}${c.reward ? ' · ' + c.reward : ''})`)))
                            : null,
                        ]);
                      })),
                    ])
                  : null,

                /* ── TRACK D: On-Demand Utility / Query Toolbar ── */
                plan.query.length > 0
                  ? h('section', { class: 'panel cph-av2-utility-bar' }, [
                      h('div', { class: 'cph-av2-utility-left' }, [
                        h('span', { class: 'pill blue' }, '运维探测'),
                        h('span', { style: { 'font-size': '12.5px', 'font-weight': '600', color: 'var(--ink)' } }, '只读余额与身份工具（按需手动，不混入领奖定时）'),
                      ]),
                      h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, plan.query.map((q) => {
                        const actObj = actById.value.get(q.activityId) || { id: q.activityId, name: q.name, _kind: 'query', supportsBatch: true };
                        const busy = runningKey.value === `${q.activityId}:all`;
                        return h('button', {
                          key: q.activityId,
                          type: 'button',
                          class: 'btn sm',
                          title: q.description,
                          disabled: Boolean(runningKey.value) || enabledAccounts.value.length === 0,
                          onClick: () => runActivity(actObj, { onlyPending: false }),
                        }, [h(Icon, { name: 'refresh', size: 12 }), busy ? ' 查询中...' : ` ${q.name}`]);
                      })),
                    ])
                  : null,
              ])

            /* ── VIEW 2: Account × Activity Matrix ── */
            : activeView.value === 'matrix'
              ? h('div', { class: 'cph-av2-stack' }, [
                  actionableActs.value.length > 0 && enabledAccounts.value.length > 0
                    ? h('div', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                        h('div', { class: 'panel-header' }, [
                          h('div', null, [
                            h('div', { class: 'panel-title' }, '账号 × 活动 进度矩阵'),
                            h('div', { class: 'panel-subtitle' }, '列头已按「每日 / 周期 / 一次」区分生命周期；点击单元格可单号执行'),
                          ]),
                          todayFailures.value.length > 0 ? h('span', { class: 'pill red' }, `今日异常 ${todayFailures.value.length}`) : h('span', { class: 'pill green' }, '状态正常'),
                        ]),
                        h('div', { class: 'table-wrap' }, [
                          h('table', { class: 'cph-av2-matrix-table' }, [
                            h('thead', null, [
                              h('tr', null, [
                                h('th', { style: { 'min-width': '155px' } }, `启用账号 (${enabledAccounts.value.length})`),
                                ...actionableActs.value.map((act) => {
                                  const sm = summarizeAct(act);
                                  const tag = act._kind === 'one_time' ? { cls: 'purple', t: '一次' } : (act._kind === 'daily_checkin' || act.frequency === 'daily' ? { cls: 'green', t: '每日' } : { cls: 'amber', t: '周期' });
                                  return h('th', { key: act.id, style: { 'min-width': '130px' } }, [
                                    h('div', { class: 'cph-av2-col-head' }, [
                                      h('div', { class: 'row', style: { gap: '4px' } }, [
                                        h('span', { class: `pill ${tag.cls}`, style: { 'font-size': '9.5px', padding: '0 4px' } }, tag.t),
                                        h('span', { class: 't', title: act.name }, act.name),
                                      ]),
                                      h('div', { class: 'row', style: { gap: '4px', 'margin-top': '3px' } }, [
                                        h('span', { class: wt(['pill tabular', sm.pending === 0 ? 'green' : sm.failed > 0 ? 'red' : 'amber']), style: { 'font-size': '10px', padding: '0 5px' } }, `${sm.done}/${sm.total}`),
                                        act.supportsBatch && sm.pending > 0
                                          ? h('button', { type: 'button', class: 'cph-av2-col-run', disabled: Boolean(runningKey.value), onClick: () => runActivity(act, { onlyPending: true }) }, '补跑')
                                          : null,
                                      ]),
                                    ]),
                                  ]);
                                }),
                              ]),
                            ]),
                            h('tbody', null, enabledAccounts.value.map((acc) => h('tr', { key: acc.id }, [
                              h('td', null, [
                                h('div', { style: { 'font-weight': '600', color: 'var(--ink)', 'font-size': '12.5px' } }, acc.name),
                                h('div', { class: 'text-muted tabular', style: { 'font-size': '11px' } }, typeof acc.remainCredits === 'number' ? `余 ${fmtNum(acc.remainCredits)}` : (acc.proxyMode === 'bound' ? '代理强绑' : '直连')),
                              ]),
                              ...actionableActs.value.map((act) => {
                                const st = accountStatusFor(acc.id, act);
                                const busy = runningKey.value === `${act.id}:${acc.id}`;
                                return h('td', { key: act.id }, [
                                  h('button', {
                                    type: 'button',
                                    class: wt(['cph-av2-cell-btn', st.state]),
                                    title: `${acc.name} · ${act.name}：${st.label}${st.detail ? '\n' + st.detail : ''}`,
                                    disabled: Boolean(runningKey.value),
                                    onClick: () => runActivity(act, { accountId: acc.id }),
                                  }, busy ? '执行中…' : (st.state === 'done' ? `✓ ${st.short}` : st.state === 'failed' ? `✕ ${st.short}` : st.short)),
                                ]);
                              }),
                            ]))),
                          ]),
                        ]),
                      ])
                    : h('div', { class: 'panel' }, [h('div', { class: 'empty-state' }, [h('div', { class: 'empty-title' }, '暂无可打卡活动或启用账号')])]),
                ])

              /* ── VIEW 3: Filterable Execution Logs ── */
              : h('div', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                  h('div', { class: 'panel-header' }, [
                    h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                      h('div', { class: 'panel-title' }, `执行流水 (${filteredLogs.value.length}/${recentLogs.value.length})`),
                      h('div', { class: 'cph-seg-sm' }, [
                        h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: logStatusFilter.value === 'all' }]), onClick: () => { logStatusFilter.value = 'all'; } }, '全部'),
                        h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: logStatusFilter.value === 'ok' }]), onClick: () => { logStatusFilter.value = 'ok'; } }, '成功'),
                        h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: logStatusFilter.value === 'fail' }]), onClick: () => { logStatusFilter.value = 'fail'; } }, '仅失败'),
                      ]),
                    ]),
                    h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                      h('select', { class: 'input', style: { width: '150px', height: '30px', 'font-size': '12px' }, value: logActFilter.value, onChange: (e) => { logActFilter.value = e.target.value; } }, [
                        h('option', { value: 'all' }, '全部活动'),
                        ...allActs.value.map((a) => h('option', { key: a.id, value: a.id }, a.name)),
                      ]),
                      h('select', { class: 'input', style: { width: '150px', height: '30px', 'font-size': '12px' }, value: logAccFilter.value, onChange: (e) => { logAccFilter.value = e.target.value; } }, [
                        h('option', { value: 'all' }, '全部账号'),
                        ...(props.accounts || []).map((a) => h('option', { key: a.id, value: a.id }, a.name)),
                      ]),
                    ]),
                  ]),
                  h('div', { class: 'table-wrap' }, [
                    h('table', null, [
                      h('thead', null, [h('tr', null, [h('th', null, '时间'), h('th', null, '账号'), h('th', null, '活动'), h('th', null, '状态'), h('th', null, '奖励与详情'), h('th', null, '操作')])]),
                      h('tbody', null, filteredLogs.value.length === 0
                        ? [h('tr', null, [h('td', { colspan: '6', class: 'text-muted', style: { 'text-align': 'center', padding: '22px' } }, '暂无符合筛选条件的记录')])]
                        : filteredLogs.value.map((lg) => {
                            const actObj = actById.value.get(lg.activityId);
                            const expanded = expandedLogId.value === lg.id;
                            return h('tr', { key: lg.id }, [
                              h('td', { class: 'tabular text-muted', style: { 'font-size': '11.5px', 'white-space': 'nowrap' } }, fmtBjClock(lg.createdAt)),
                              h('td', { style: { 'font-weight': '600', 'font-size': '12.5px', 'white-space': 'nowrap' } }, lg.accountName || lg.accountId),
                              h('td', { style: { 'font-size': '12px', 'white-space': 'nowrap' } }, lg.activityName || lg.activityId),
                              h('td', null, [h('span', { class: `pill ${lg.rawDetail?.inProgress ? 'blue' : lg.rawDetail?.windowNotOpen ? 'amber' : lg.skipped ? '' : lg.success ? 'green' : 'red'}` }, lg.rawDetail?.inProgress ? '进行中' : lg.rawDetail?.windowNotOpen ? '待开窗' : lg.skipped ? '跳过' : lg.success ? ((lg.alreadyCompleted ?? lg.already_completed) ? '已签跳过' : '成功') : '失败')]),
                              h('td', { style: { 'max-width': '420px', 'font-size': '12px', color: 'var(--ink-secondary)', cursor: 'pointer' }, onClick: () => { expandedLogId.value = expanded ? null : lg.id; } }, [
                                lg.rewardSummary ? h('span', { class: 'pill green', style: { 'font-size': '10.5px', 'margin-right': '6px' } }, lg.rewardSummary) : null,
                                h('span', { style: expanded ? { 'white-space': 'pre-wrap', 'word-break': 'break-word' } : {} }, expanded ? (lg.message || '') : String(lg.message || '').slice(0, 90) + (String(lg.message || '').length > 90 ? '…' : '')),
                              ]),
                              h('td', null, [actObj ? h('button', { type: 'button', class: 'btn ghost sm', disabled: Boolean(runningKey.value), onClick: () => runActivity(actObj, { accountId: lg.accountId }) }, '重试') : null]),
                            ]);
                          })),
                    ]),
                  ]),
                ]),

          /* ── Visual Schedule / Window Editor Modal ── */
          schedModalOpen.value
            ? h('div', { class: 'modal-mask', onClick: (e) => { if (e.target === e.currentTarget) schedModalOpen.value = false; } }, [
                h('div', { class: 'modal-box cph-st-modal-lg' }, [
                  h('div', { class: 'cph-st-modal-head' }, [
                    h('div', null, [
                      h('h3', { class: 'cph-st-modal-title' }, schedEditor.value.targetKind === 'checkin' ? '配置每日主签到时间' : schedEditor.value.targetKind === 'claim-suite' ? '配置每日日常套件时间' : `配置独立周期任务：${schedEditor.value.activityName || schedEditor.value.activityId}`),
                      h('p', { class: 'cph-st-modal-sub' }, schedEditor.value.isEventWindow ? '阶段性限时活动：建议同时指定生效开始与结束日期，到期自动休眠' : '基于北京时间（UTC+8），保存后即刻热挂载'),
                    ]),
                    h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { schedModalOpen.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
                  ]),
                  h('div', { class: 'cph-av2-ed-bar' }, [
                    h('div', { class: 'cph-seg-sm' }, [
                      h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: schedEditor.value.editMode === 'simple' }]), onClick: () => { schedEditor.value.editMode = 'simple'; } }, '可视化时间'),
                      h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: schedEditor.value.editMode === 'cron' }]), onClick: () => { schedEditor.value.rawCron = editorCron.value; schedEditor.value.editMode = 'cron'; } }, '高级 Cron'),
                    ]),
                    h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12.5px', 'font-weight': '600' } }, [
                      h('input', { type: 'checkbox', checked: schedEditor.value.enabled, onChange: (e) => { schedEditor.value.enabled = e.target.checked; } }),
                      '保存后立即启用',
                    ]),
                  ]),
                  h('div', { class: 'cph-av2-presets' }, [
                    h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, '常用预设：'),
                    ...(schedEditor.value.targetKind === 'extra' ? CRON_PRESETS_RECURRING : CRON_PRESETS_DAILY).map((pr) => h('button', {
                      key: pr.cron,
                      type: 'button',
                      class: wt(['cph-av2-preset-chip', { active: editorCron.value === pr.cron }]),
                      onClick: () => applyPresetToEditor(pr.cron),
                    }, pr.label)),
                  ]),
                  schedEditor.value.editMode === 'simple'
                    ? h('div', { class: 'cph-av2-visual-box' }, [
                        h('div', { class: 'cph-st-form-grid' }, [
                          h('div', { class: 'field' }, [
                            h('label', null, '执行频率'),
                            h('select', { class: 'input', value: schedEditor.value.freq, onChange: (e) => { schedEditor.value.freq = e.target.value; } }, [
                              h('option', { value: 'daily' }, '每天固定时间'),
                              h('option', { value: 'weekly' }, '每周指定星期'),
                              h('option', { value: 'interval' }, '每隔 N 小时'),
                              h('option', { value: 'monthly' }, '每月固定日期'),
                            ]),
                          ]),
                          schedEditor.value.freq === 'interval'
                            ? h('div', { class: 'field' }, [
                                h('label', null, '间隔小时与分钟'),
                                h('div', { class: 'row', style: { gap: '6px' } }, [
                                  h('select', { class: 'input', value: schedEditor.value.intervalHours, onChange: (e) => { schedEditor.value.intervalHours = Number(e.target.value); } },
                                    [1, 2, 3, 4, 6, 8, 12].map((n) => h('option', { key: n, value: n }, `每 ${n} 小时`))),
                                  h('input', { type: 'number', min: 0, max: 59, class: 'input', style: { width: '90px' }, value: schedEditor.value.minute, onInput: (e) => { schedEditor.value.minute = Number(e.target.value || 0); } }),
                                ]),
                              ])
                            : h('div', { class: 'field' }, [
                                h('label', null, '触发时刻（北京时间）'),
                                h('div', { class: 'row', style: { gap: '6px' } }, [
                                  h('select', { class: 'input', value: schedEditor.value.hour, onChange: (e) => { schedEditor.value.hour = Number(e.target.value); } },
                                    Array.from({ length: 24 }, (_, hr) => h('option', { key: hr, value: hr }, `${pad2(hr)} 时`))),
                                  h('select', { class: 'input', value: schedEditor.value.minute, onChange: (e) => { schedEditor.value.minute = Number(e.target.value); } },
                                    Array.from({ length: 60 }, (_, mn) => h('option', { key: mn, value: mn }, `${pad2(mn)} 分`))),
                                ]),
                              ]),
                        ]),
                        schedEditor.value.freq === 'weekly'
                          ? h('div', { class: 'field', style: { 'margin-top': '8px', 'margin-bottom': '0' } }, [
                              h('label', null, '选择星期（可多选）'),
                              h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, WEEKDAYS_CN.map((wd) => {
                                const on = schedEditor.value.weekdays.includes(wd.v);
                                return h('button', {
                                  key: wd.v,
                                  type: 'button',
                                  class: wt(['cph-av2-wd-btn', { active: on }]),
                                  onClick: () => {
                                    const cur = schedEditor.value.weekdays;
                                    if (on && cur.length === 1) return;
                                    schedEditor.value.weekdays = on ? cur.filter((x) => x !== wd.v) : [...cur, wd.v].sort();
                                  },
                                }, wd.full);
                              })),
                            ])
                          : null,
                        schedEditor.value.freq === 'monthly'
                          ? h('div', { class: 'field', style: { 'margin-top': '8px', 'margin-bottom': '0' } }, [
                              h('label', null, '每月几号触发（1~28）'),
                              h('input', { type: 'number', min: 1, max: 28, class: 'input', style: { width: '130px' }, value: schedEditor.value.monthDay, onInput: (e) => { schedEditor.value.monthDay = Number(e.target.value || 1); } }),
                            ])
                          : null,
                      ])
                    : h('div', { class: 'field' }, [
                        h('label', null, '5 位 Cron 表达式（分 时 日 月 周）'),
                        h('input', { class: 'input mono', value: schedEditor.value.rawCron, onInput: (e) => { schedEditor.value.rawCron = e.target.value; } }),
                      ]),
                  schedEditor.value.targetKind === 'extra'
                    ? h('div', { class: 'cph-st-form-grid', style: { 'margin-top': '10px' } }, [
                        h('div', { class: 'field' }, [
                          h('label', null, '生效开始日期（可选）'),
                          h('input', { type: 'date', class: 'input', value: schedEditor.value.windowStart, onInput: (e) => { schedEditor.value.windowStart = e.target.value; } }),
                        ]),
                        h('div', { class: 'field' }, [
                          h('label', null, '生效结束日期（过期自动休眠）'),
                          h('input', { type: 'date', class: 'input', value: schedEditor.value.windowEnd, onInput: (e) => { schedEditor.value.windowEnd = e.target.value; } }),
                        ]),
                        h('div', { class: 'field cph-st-col-2' }, [
                          h('label', null, '任务备注（可选）'),
                          h('input', { class: 'input', value: schedEditor.value.label, placeholder: '例如：每周一晚间领周套餐 / 暑期限定转盘', onInput: (e) => { schedEditor.value.label = e.target.value; } }),
                        ]),
                      ])
                    : null,
                  h('div', { class: wt(['cph-av2-preview', editorPreview.value.valid ? 'ok' : 'err']) }, [
                    h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap' } }, [
                      h('strong', null, editorPreview.value.valid ? `规则解读：${describeCronZh(editorCron.value)}` : 'Cron 表达式无效'),
                      h('span', { class: 'mono', style: { 'font-size': '11.5px' } }, editorCron.value),
                    ]),
                    editorPreview.value.valid && editorPreview.value.runs.length
                      ? h('div', { class: 'cph-av2-next3 tabular' }, [
                          h('span', { class: 'text-muted' }, '未来 3 次触发：'),
                          ...editorPreview.value.runs.map((ts, idx) => h('span', { key: idx, class: 'pill', style: { 'font-size': '11px' } }, `${fmtBjClock(ts)} (${fmtCountdown(ts)})`)),
                        ])
                      : null,
                  ]),
                  h('div', { class: 'cph-st-modal-foot' }, [
                    h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '自动注入 3~90s 随机防封抖动，网络异常自动退避重试'),
                    h('div', { class: 'row', style: { gap: '8px' } }, [
                      h('button', { type: 'button', class: 'btn sm', onClick: () => { schedModalOpen.value = false; } }, '取消'),
                      h('button', { type: 'button', class: 'btn primary sm', disabled: savingSched.value || !editorPreview.value.valid, onClick: saveScheduleModal }, savingSched.value ? '保存中...' : '保存并生效'),
                    ]),
                  ]),
                ]),
              ])
            : null,
        ]);
      };
    },
  });
}
