/* ZYAPI Activities & Scheduled Tasks Workbench v2 (Harmonized Light Design System) */
/* Upgrades ActivitiesTabPro across all channel pods with Matrix View, Visual Cron Editor & Live Scheduler Telemetry */

const WEEKDAYS_CN = [
  { v: 1, s: '一', full: '周一' },
  { v: 2, s: '二', full: '周二' },
  { v: 3, s: '三', full: '周三' },
  { v: 4, s: '四', full: '周四' },
  { v: 5, s: '五', full: '周五' },
  { v: 6, s: '六', full: '周六' },
  { v: 0, s: '日', full: '周日' },
];

const CRON_PRESETS = [
  { label: '每天 09:05', cron: '5 9 * * *' },
  { label: '每天 09:20', cron: '20 9 * * *' },
  { label: '每天 19:05', cron: '5 19 * * *' },
  { label: '每 6 小时', cron: '10 */6 * * *' },
  { label: '每 12 小时', cron: '15 */12 * * *' },
  { label: '每周一 19:10', cron: '10 19 * * 1' },
];

const KIND_META = {
  daily_checkin: { label: '每日签到', badge: '每日签到', cls: 'green' },
  scheduled_recurring: { label: '周期活动', badge: '周期/时段', cls: 'amber' },
  one_time: { label: '一次性礼包', badge: '一次性', cls: 'purple' },
  query: { label: '余额与探测', badge: '探测/查询', cls: 'blue' },
};

function pad2(n) {
  return String(Math.max(0, Number(n || 0))).padStart(2, '0');
}

function classifyAct(act) {
  if (act && act.scheduleKind && KIND_META[act.scheduleKind]) return act.scheduleKind;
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
    if (hrNum !== null && minNum !== null) {
      return `每天 ${pad2(hrNum)}:${pad2(minNum)}`;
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
      const activeView = ref('matrix'); // 'matrix' | 'schedules' | 'logs'
      const catFilter = ref('all');
      const loading = ref(false);
      const probing = ref(false);
      const runningKey = ref('');
      const savingSched = ref(false);

      const latestByAcc = ref({});
      const previewsByAcc = ref({});
      const recentLogs = ref([]);
      const supportsPreview = ref(false);
      const scheduleStatus = ref({ jobs: [], running: [], pendingRetries: [] });

      // Single-account quick-run picker per card
      const cardAccPick = ref({});

      // Log filters
      const logStatusFilter = ref('all'); // all | ok | fail
      const logActFilter = ref('all');
      const logAccFilter = ref('all');
      const expandedLogId = ref(null);

      // Visual Schedule Editor Modal
      const schedModalOpen = ref(false);
      const schedEditor = ref({
        targetKind: 'extra', // 'checkin' | 'claim-suite' | 'extra'
        extraIndex: -1, // -1 = create new
        activityId: '',
        enabled: true,
        editMode: 'simple', // 'simple' | 'cron'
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

      const allActs = computed(() => (props.channelMeta?.activities || []).map((a) => ({ ...a, _kind: classifyAct(a) })));
      const enabledAccounts = computed(() => (props.accounts || []).filter((a) => a.enabled));
      const actionableActs = computed(() => allActs.value.filter((a) => a._kind !== 'query'));
      const primaryCheckin = computed(() => allActs.value.find((a) => a.isPrimaryCheckin) || allActs.value.find((a) => a._kind === 'daily_checkin') || null);

      const availableCats = computed(() => {
        const order = ['daily_checkin', 'scheduled_recurring', 'one_time', 'query'];
        return order
          .map((k) => ({ id: k, label: KIND_META[k].label, count: allActs.value.filter((a) => a._kind === k).length }))
          .filter((x) => x.count > 0);
      });

      const filteredActs = computed(() => {
        if (catFilter.value === 'all') return allActs.value;
        return allActs.value.filter((a) => a._kind === catFilter.value);
      });

      function accountStatusFor(accId, act) {
        const last = latestByAcc.value?.[accId]?.[act.id] || null;
        const prev = previewsByAcc.value?.[accId]?.[act.id] || null;
        if (act._kind === 'one_time') {
          if (last && (last.everSucceeded || last.success)) {
            return { state: 'done', short: '永久已领', label: '已永久领取', cls: 'green', detail: last.rewardSummary || last.message || fmtBjClock(last.lastSuccessAt || last.createdAt), ts: last.lastSuccessAt || last.createdAt };
          }
          if (prev?.status === 'completed') return { state: 'done', short: '永久已领', label: '已永久领取', cls: 'green', detail: prev.detail || prev.label, ts: prev.checkedAt };
          if (prev?.status === 'claimable') return { state: 'pending', short: '可领取', label: '可领取', cls: 'amber', detail: prev.detail || prev.label, ts: prev.checkedAt };
          if (prev?.status === 'ineligible') return { state: 'ineligible', short: '暂不满足', label: prev.label || '不满足条件', cls: '', detail: prev.detail || '', ts: prev.checkedAt };
          if (last && !last.success) return { state: 'failed', short: '失败', label: '上次失败', cls: 'red', detail: last.message, ts: last.createdAt };
          return { state: 'pending', short: '未领取', label: '未领取', cls: 'amber', detail: '尚未领取', ts: null };
        }
        if (act._kind === 'query') {
          if (!last) return { state: 'idle', short: '未查询', label: '未执行', cls: '', detail: '', ts: null };
          return last.success
            ? { state: 'done', short: fmtBjClock(last.createdAt).replace('今日 ', ''), label: '正常', cls: 'green', detail: last.rewardSummary || last.message, ts: last.createdAt }
            : { state: 'failed', short: '失败', label: '失败', cls: 'red', detail: last.message, ts: last.createdAt };
        }
        if (prev && prev.checkedAt && (!last || !last.isToday || prev.checkedAt >= last.createdAt)) {
          if (prev.status === 'completed') return { state: 'done', short: '已完成', label: prev.label || '今日已完成', cls: 'green', detail: prev.detail || '', ts: prev.checkedAt };
          if (prev.status === 'claimable') return { state: 'pending', short: '待领取', label: prev.label || '可领取', cls: 'amber', detail: prev.detail || '', ts: prev.checkedAt };
          if (prev.status === 'ineligible') return { state: 'ineligible', short: '未开窗', label: prev.label || '暂未开窗', cls: '', detail: prev.detail || '', ts: prev.checkedAt };
        }
        if (last && (last.isTodaySuccess || (last.isToday && last.success))) {
          return { state: 'done', short: fmtBjClock(last.createdAt).replace('今日 ', ''), label: '今日已完成', cls: 'green', detail: last.rewardSummary || last.message, ts: last.createdAt };
        }
        if (last && last.isToday && !last.success) {
          return { state: 'failed', short: '失败', label: '今日失败', cls: 'red', detail: last.message, ts: last.createdAt };
        }
        return { state: 'pending', short: '待签', label: '今日待执行', cls: 'amber', detail: last ? `上次 ${fmtBjClock(last.createdAt)}` : '尚未执行', ts: last?.createdAt || null };
      }

      function summarizeAct(act) {
        let done = 0; let pending = 0; let failed = 0; let ineligible = 0;
        const failedIds = [];
        const accRows = enabledAccounts.value.map((acc) => {
          const st = accountStatusFor(acc.id, act);
          if (st.state === 'done') done++;
          else if (st.state === 'failed') { failed++; pending++; failedIds.push(acc.id); }
          else if (st.state === 'ineligible') ineligible++;
          else pending++;
          return { acc, st };
        });
        return { total: enabledAccounts.value.length, done, pending, failed, ineligible, failedIds, accRows };
      }

      const todayFailures = computed(() => {
        const list = [];
        for (const act of actionableActs.value) {
          for (const acc of enabledAccounts.value) {
            const st = accountStatusFor(acc.id, act);
            if (st.state === 'failed') {
              list.push({ acc, act, detail: st.detail || '执行失败', ts: st.ts });
            }
          }
        }
        return list;
      });

      const nextScheduledJob = computed(() => {
        const mounted = (scheduleStatus.value.jobs || []).filter((j) => j.enabled && j.nextRunAt);
        if (!mounted.length) return null;
        return [...mounted].sort((a, b) => a.nextRunAt - b.nextRunAt)[0];
      });

      const activeJobsCount = computed(() => (scheduleStatus.value.jobs || []).filter((j) => j.enabled && j.mounted).length);

      const editorCron = computed(() => {
        const e = schedEditor.value;
        return e.editMode === 'simple' ? buildCronFromVisual(e) : String(e.rawCron || '').trim();
      });
      const editorPreview = computed(() => previewNextCronRuns(editorCron.value, 3));

      const filteredLogs = computed(() => {
        return (recentLogs.value || []).filter((lg) => {
          if (logStatusFilter.value === 'ok' && !lg.success) return false;
          if (logStatusFilter.value === 'fail' && lg.success) return false;
          if (logActFilter.value !== 'all' && lg.activityId !== logActFilter.value) return false;
          if (logAccFilter.value !== 'all' && lg.accountId !== logAccFilter.value) return false;
          return true;
        });
      });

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
        } catch (err) {
          emit('notify', err?.message || '加载签到与定时数据失败', 'error');
        } finally {
          loading.value = false;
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

      async function runActivity(act, opts = {}) {
        const key = `${act.id}:${opts.accountId || (opts.accountIds ? 'failed' : opts.onlyPending ? 'pending' : 'all')}`;
        if (runningKey.value) return;
        runningKey.value = key;
        try {
          const body = {};
          if (opts.accountId) body.accountId = opts.accountId;
          if (opts.accountIds && opts.accountIds.length) body.accountIds = opts.accountIds;
          if (opts.onlyPending) body.onlyPending = true;
          const res = await api(`/api/channels/${props.channelMeta.id}/activities/${act.id}/run`, {
            method: 'POST',
            body: JSON.stringify(body),
            timeoutMs: 120000,
          });
          if (res.batch) {
            const list = Array.isArray(res.results) ? res.results : [];
            const ok = list.filter((x) => x.success).length;
            const fail = list.length - ok;
            if (list.length === 0) emit('notify', `[${act.name}] 所有启用账号均已完成，无需重复执行`);
            else emit('notify', `[${act.name}] 完成：成功 ${ok} / 失败 ${fail}`, fail > 0 ? 'warn' : 'success');
          } else {
            const r = res.result || {};
            emit('notify', `[${act.name}] ${r.message || (r.success ? '执行成功' : '执行失败')}`, r.success ? 'success' : 'error');
          }
          await loadActivities();
          emit('refresh');
        } catch (err) {
          emit('notify', err?.message || '执行活动失败', 'error');
        } finally {
          runningKey.value = '';
        }
      }

      async function runDailySuiteNow() {
        if (runningKey.value) return;
        runningKey.value = '__daily_suite__';
        try {
          const res = await api(`/api/channels/${props.channelMeta.id}/activities/run-suite`, {
            method: 'POST',
            body: '{}',
            timeoutMs: 180000,
          });
          const steps = res.steps || [];
          const totalRuns = steps.reduce((s, x) => s + (x.results?.length || 0), 0);
          const okRuns = steps.reduce((s, x) => s + (x.results || []).filter((r) => r.success).length, 0);
          emit('notify', `周期套件执行完成：共 ${steps.length} 项活动，成功 ${okRuns}/${totalRuns}`);
          await loadActivities();
          emit('refresh');
        } catch (err) {
          emit('notify', err?.message || '执行周期套件失败', 'error');
        } finally {
          runningKey.value = '';
        }
      }

      /* Instant toggle for any schedule job — saves immediately & hot-reloads scheduler */
      async function toggleJobEnabled(job) {
        if (savingSched.value) return;
        savingSched.value = true;
        try {
          const nextEnabled = !job.enabled;
          if (job.kind === 'checkin') {
            await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ autoCheckinEnabled: nextEnabled }) });
          } else if (job.kind === 'claim-suite') {
            await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ autoClaimEnabled: nextEnabled }) });
          } else {
            const list = [...(props.config?.extraSchedules || [])];
            if (list[job.extraIndex]) list[job.extraIndex] = { ...list[job.extraIndex], enabled: nextEnabled };
            await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ extraSchedules: list }) });
          }
          emit('notify', `${job.activityName} 定时已${nextEnabled ? '开启并热挂载' : '暂停'}`);
          emit('refresh');
          await loadActivities();
        } catch (err) {
          emit('notify', err?.message || '切换定时失败', 'error');
        } finally {
          savingSched.value = false;
        }
      }

      async function deleteExtraJob(job) {
        if (savingSched.value || job.kind !== 'extra') return;
        if (!window.confirm(`确定删除独立定时「${job.label || job.activityName}」吗？`)) return;
        savingSched.value = true;
        try {
          const list = (props.config?.extraSchedules || []).filter((_, i) => i !== job.extraIndex);
          await api(`/api/channels/${props.channelMeta.id}/config`, { method: 'PATCH', body: JSON.stringify({ extraSchedules: list }) });
          emit('notify', '已移除该独立定时任务');
          emit('refresh');
          await loadActivities();
        } catch (err) {
          emit('notify', err?.message || '删除定时失败', 'error');
        } finally {
          savingSched.value = false;
        }
      }

      function openEditScheduleModal(job) {
        const vis = parseCronToVisual(job.cron || '15 9 * * *');
        schedEditor.value = {
          targetKind: job.kind,
          extraIndex: job.kind === 'extra' ? job.extraIndex : -1,
          activityId: job.activityId,
          enabled: Boolean(job.enabled),
          editMode: vis.mode,
          freq: vis.freq,
          hour: vis.hour,
          minute: vis.minute,
          intervalHours: vis.intervalHours,
          weekdays: [...vis.weekdays],
          monthDay: vis.monthDay,
          rawCron: job.cron || '15 9 * * *',
          windowStart: (job.windowStart || '').slice(0, 10),
          windowEnd: (job.windowEnd || '').slice(0, 10),
          label: job.label || '',
        };
        schedModalOpen.value = true;
      }

      function openNewExtraModal(presetActId = '') {
        const defaultAct = allActs.value.find((a) => a.id === presetActId)
          || allActs.value.find((a) => a._kind === 'scheduled_recurring')
          || allActs.value.find((a) => a._kind === 'query')
          || allActs.value[0];
        const recCron = defaultAct?.recommendedCron || '15 9 * * *';
        const vis = parseCronToVisual(recCron);
        schedEditor.value = {
          targetKind: 'extra',
          extraIndex: -1,
          activityId: defaultAct?.id || '',
          enabled: true,
          editMode: vis.mode,
          freq: vis.freq,
          hour: vis.hour,
          minute: vis.minute,
          intervalHours: vis.intervalHours,
          weekdays: [...vis.weekdays],
          monthDay: vis.monthDay,
          rawCron: recCron,
          windowStart: '',
          windowEnd: '',
          label: '',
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
        if (!editorPreview.value.valid) {
          emit('notify', 'Cron 表达式格式无效，请检查后再保存', 'error');
          return;
        }
        savingSched.value = true;
        try {
          if (e.targetKind === 'checkin') {
            await api(`/api/channels/${props.channelMeta.id}/config`, {
              method: 'PATCH',
              body: JSON.stringify({ autoCheckinEnabled: Boolean(e.enabled), checkinCron: cronStr }),
            });
          } else if (e.targetKind === 'claim-suite') {
            await api(`/api/channels/${props.channelMeta.id}/config`, {
              method: 'PATCH',
              body: JSON.stringify({ autoClaimEnabled: Boolean(e.enabled), claimCron: cronStr }),
            });
          } else {
            if (!e.activityId) { emit('notify', '请选择要定时的活动', 'error'); savingSched.value = false; return; }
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
            await api(`/api/channels/${props.channelMeta.id}/config`, {
              method: 'PATCH',
              body: JSON.stringify({ extraSchedules: list }),
            });
          }
          schedModalOpen.value = false;
          emit('notify', `定时任务已保存并热生效（${describeCronZh(cronStr)}）`);
          emit('refresh');
          await loadActivities();
        } catch (err) {
          emit('notify', err?.message || '保存定时任务失败', 'error');
        } finally {
          savingSched.value = false;
        }
      }

      watch(() => props.channelMeta?.id, () => {
        catFilter.value = 'all';
        loadActivities();
      }, { immediate: true });
      watch(() => props.accounts, (list) => {
        const firstId = (list || []).find((a) => a.enabled)?.id || (list || [])[0]?.id || '';
        const next = { ...cardAccPick.value };
        for (const a of allActs.value) {
          if (!next[a.id] && firstId) next[a.id] = firstId;
        }
        cardAccPick.value = next;
      }, { immediate: true });
      onMounted(() => { loadActivities(); });

      return () => {
        const pAct = primaryCheckin.value;
        const pSum = pAct ? summarizeAct(pAct) : { total: enabledAccounts.value.length, done: 0, pending: 0, failed: 0, failedIds: [] };
        const pPct = pSum.total > 0 ? Math.round((pSum.done / pSum.total) * 100) : 0;
        const nxt = nextScheduledJob.value;
        const jobs = scheduleStatus.value.jobs || [];
        const runningList = scheduleStatus.value.running || [];
        const retryList = scheduleStatus.value.pendingRetries || [];
        const failCount = todayFailures.value.length;

        return h('div', { class: 'cph-av2-root' }, [
          /* ── 1. Compact Command Bar (Progress + Live Next-Run + Primary Actions) ── */
          h('section', { class: 'panel cph-av2-hero-strip' }, [
            h('div', { class: 'cph-av2-hero-left' }, [
              pAct
                ? h('div', { class: 'cph-av2-prog-block' }, [
                    h('div', { class: 'cph-av2-prog-head' }, [
                      h('strong', { style: { 'font-size': '13.5px', color: 'var(--ink)' } }, '今日签到进度'),
                      h('span', { class: wt(['pill tabular', pSum.pending === 0 && pSum.total > 0 ? 'green' : pSum.failed > 0 ? 'red' : 'amber']) }, `${pSum.done} / ${pSum.total} 已完成`),
                      pSum.failed > 0 ? h('span', { class: 'pill red tabular' }, `${pSum.failed} 失败`) : null,
                    ]),
                    h('div', { class: 'cph-av2-prog-track' }, [
                      h('div', { class: wt(['cph-av2-prog-fill', pSum.failed > 0 ? 'warn' : 'ok']), style: { width: `${pPct}%` } }),
                    ]),
                  ])
                : h('div', { class: 'cph-av2-prog-block' }, [
                    h('strong', { style: { 'font-size': '13.5px', color: 'var(--ink)' } }, `${props.channelMeta?.name || ''} 活动与定时`),
                    h('span', { class: 'text-muted', style: { 'font-size': '12px' } }, `共 ${allActs.value.length} 项活动动作 · ${enabledAccounts.value.length} 个启用账号`),
                  ]),
              h('div', { class: 'cph-av2-sched-pill-wrap' }, [
                nxt
                  ? h('button', {
                      type: 'button',
                      class: 'cph-av2-next-pill active',
                      title: '点击前往定时任务编排',
                      onClick: () => { activeView.value = 'schedules'; },
                    }, [
                      h('span', { class: 'cph-av2-dot ok' }),
                      h('span', null, `自动定时运行中 (${activeJobsCount.value})`),
                      h('span', { class: 'sep' }, '·'),
                      h('span', { class: 'mono' }, `下次 ${fmtBjClock(nxt.nextRunAt)}（${fmtCountdown(nxt.nextRunAt)}）`),
                    ])
                  : h('button', {
                      type: 'button',
                      class: 'cph-av2-next-pill',
                      onClick: () => { activeView.value = 'schedules'; },
                    }, [
                      h('span', { class: 'cph-av2-dot idle' }),
                      h('span', null, '自动定时未开启 · 点击配置 →'),
                    ]),
              ]),
            ]),
            h('div', { class: 'cph-av2-hero-actions' }, [
              pAct && pSum.pending > 0
                ? h('button', {
                    type: 'button',
                    class: 'btn primary sm',
                    disabled: Boolean(runningKey.value) || pSum.total === 0,
                    onClick: () => runActivity(pAct, { onlyPending: true }),
                  }, [h(Icon, { name: 'check', size: 13 }), runningKey.value === `${pAct.id}:pending` ? ' 补签中...' : ` 一键补签 (${pSum.pending})`])
                : null,
              pAct && pSum.failedIds.length > 0
                ? h('button', {
                    type: 'button',
                    class: 'btn danger sm',
                    disabled: Boolean(runningKey.value),
                    onClick: () => runActivity(pAct, { accountIds: pSum.failedIds }),
                  }, [h(Icon, { name: 'refresh', size: 13 }), ` 仅重试失败 (${pSum.failedIds.length})`])
                : null,
              supportsPreview.value
                ? h('button', { type: 'button', class: 'btn sm', disabled: probing.value, onClick: () => probeAll(null) }, [h(Icon, { name: 'search', size: 13 }), probing.value ? ' 探测中...' : ' 探测可领活动'])
                : null,
              h('button', { type: 'button', class: 'btn sm', disabled: loading.value, onClick: loadActivities }, [h(Icon, { name: 'refresh', size: 13 }), ' 刷新']),
            ]),
          ]),

          /* ── 2. Clean 3-View Switcher (NO empty 0-count tabs!) ── */
          h('div', { class: 'cph-av2-nav-row' }, [
            h('div', { class: 'segmented', role: 'tablist' }, [
              h('button', { type: 'button', class: wt(['seg-btn', { active: activeView.value === 'matrix' }]), onClick: () => { activeView.value = 'matrix'; } }, [
                h('span', null, '打卡与活动矩阵'), h('span', { class: 'seg-count' }, String(allActs.value.length)),
              ]),
              h('button', { type: 'button', class: wt(['seg-btn', { active: activeView.value === 'schedules' }]), onClick: () => { activeView.value = 'schedules'; } }, [
                h('span', null, '定时任务编排'), h('span', { class: 'seg-count' }, `${activeJobsCount.value}/${jobs.length}`),
              ]),
              h('button', { type: 'button', class: wt(['seg-btn', { active: activeView.value === 'logs' }]), onClick: () => { activeView.value = 'logs'; } }, [
                h('span', null, '执行流水'), h('span', { class: 'seg-count' }, String(recentLogs.value.length)),
              ]),
            ]),
            activeView.value === 'schedules'
              ? h('button', { type: 'button', class: 'btn primary sm', onClick: () => openNewExtraModal('') }, [h(Icon, { name: 'plus', size: 13 }), ' 新增独立活动定时'])
              : null,
          ]),

          /* ── VIEW 1: Account × Activity Matrix + Dynamic Cards ── */
          activeView.value === 'matrix'
            ? h('div', { class: 'cph-av2-stack' }, [
                /* Full Check-in Matrix Table */
                actionableActs.value.length > 0 && enabledAccounts.value.length > 0
                  ? h('div', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                      h('div', { class: 'panel-header' }, [
                        h('div', null, [
                          h('div', { class: 'panel-title' }, '账号 × 活动 打卡矩阵'),
                          h('div', { class: 'panel-subtitle' }, '一眼掌握全号今日打卡与一次性礼包状态，点击任意单元格可单号执行/重跑'),
                        ]),
                        failCount > 0 ? h('span', { class: 'pill red' }, `今日异常 ${failCount} 项`) : h('span', { class: 'pill green' }, '全号无失败项'),
                      ]),
                      h('div', { class: 'table-wrap' }, [
                        h('table', { class: 'cph-av2-matrix-table' }, [
                          h('thead', null, [
                            h('tr', null, [
                              h('th', { style: { 'min-width': '160px' } }, `启用账号 (${enabledAccounts.value.length})`),
                              ...actionableActs.value.map((act) => {
                                const sm = summarizeAct(act);
                                return h('th', { key: act.id, style: { 'min-width': '130px' } }, [
                                  h('div', { class: 'cph-av2-col-head' }, [
                                    h('span', { class: 't', title: act.name }, act.name),
                                    h('div', { class: 'row', style: { gap: '4px', 'margin-top': '3px' } }, [
                                      h('span', { class: wt(['pill tabular', sm.pending === 0 ? 'green' : sm.failed > 0 ? 'red' : 'amber']), style: { 'font-size': '10px', padding: '0 5px' } }, `${sm.done}/${sm.total}`),
                                      act.supportsBatch && sm.pending > 0
                                        ? h('button', {
                                            type: 'button',
                                            class: 'cph-av2-col-run',
                                            title: `一键补签/补领 ${act.name}`,
                                            disabled: Boolean(runningKey.value),
                                            onClick: () => runActivity(act, { onlyPending: true }),
                                          }, '补跑')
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
                                  title: `${acc.name} · ${act.name}：${st.label}${st.detail ? '\n' + st.detail : ''}\n（点击立即单号执行）`,
                                  disabled: Boolean(runningKey.value),
                                  onClick: () => runActivity(act, { accountId: acc.id }),
                                }, [
                                  h('span', { class: 's' }, busy ? '执行中…' : (st.state === 'done' ? `✓ ${st.short}` : st.state === 'failed' ? `✕ ${st.short}` : st.short)),
                                ]),
                              ]);
                            }),
                          ]))),
                        ]),
                      ]),
                    ])
                  : null,

                /* Prominent Failure Summary Strip (no hidden hover tooltips!) */
                todayFailures.value.length > 0
                  ? h('div', { class: 'cph-av2-fail-box' }, [
                      h('div', { class: 'cph-av2-fail-head' }, [
                        h('strong', null, `今日执行失败明细（${todayFailures.value.length} 条）`),
                        h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '直接展示报错原因，可单条重试'),
                      ]),
                      ...todayFailures.value.map((f, idx) => h('div', { key: idx, class: 'cph-av2-fail-row' }, [
                        h('span', { style: { 'font-weight': '600', 'white-space': 'nowrap' } }, f.acc.name),
                        h('span', { class: 'pill', style: { 'font-size': '10.5px' } }, f.act.name),
                        h('span', { class: 'cph-av2-fail-msg' }, f.detail),
                        h('button', {
                          type: 'button',
                          class: 'btn sm',
                          disabled: Boolean(runningKey.value),
                          onClick: () => runActivity(f.act, { accountId: f.acc.id }),
                        }, '重试'),
                      ])),
                    ])
                  : null,

                /* Dynamic Category Filter + Clean Activity Cards */
                h('div', { class: 'cph-av2-cat-bar' }, [
                  h('span', { style: { 'font-size': '13.5px', 'font-weight': '700', color: 'var(--ink)' } }, '全部活动动作'),
                  availableCats.value.length > 1
                    ? h('div', { class: 'cph-seg-sm' }, [
                        h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: catFilter.value === 'all' }]), onClick: () => { catFilter.value = 'all'; } }, `全部 (${allActs.value.length})`),
                        ...availableCats.value.map((c) => h('button', {
                          key: c.id,
                          type: 'button',
                          class: wt(['cph-seg-sm-btn', { active: catFilter.value === c.id }]),
                          onClick: () => { catFilter.value = c.id; },
                        }, `${c.label} (${c.count})`)),
                      ])
                    : null,
                ]),

                h('div', { class: 'cph-av2-card-grid' }, filteredActs.value.map((act) => {
                  const sm = summarizeAct(act);
                  const km = KIND_META[act._kind] || KIND_META.query;
                  const isQuery = act._kind === 'query';
                  const isOneTime = act._kind === 'one_time';
                  const pickId = cardAccPick.value[act.id] || enabledAccounts.value[0]?.id || '';
                  const matchingJobs = jobs.filter((j) => j.activityId === act.id || (j.kind === 'claim-suite' && (j.suiteActivityIds || []).includes(act.id)));
                  const hasActiveJob = matchingJobs.some((j) => j.enabled);
                  const lastLog = recentLogs.value.find((lg) => lg.activityId === act.id);

                  return h('article', { key: act.id, class: 'cph-av2-card' }, [
                    h('div', { class: 'cph-av2-card-head' }, [
                      h('div', { style: { 'min-width': '0', flex: '1' } }, [
                        h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'wrap', 'margin-bottom': '4px' } }, [
                          h('span', { class: `pill ${km.cls}`, style: { 'font-size': '10.5px' } }, act.frequencyLabel || km.badge),
                          act.isPrimaryCheckin ? h('span', { class: 'pill blue', style: { 'font-size': '10px' } }, '主签到') : null,
                          hasActiveJob ? h('span', { class: 'pill green', style: { 'font-size': '10px' } }, '已配定时') : null,
                        ]),
                        h('div', { class: 'cph-av2-card-title' }, act.name),
                      ]),
                      !isQuery
                        ? h('span', { class: wt(['pill tabular', sm.pending === 0 && sm.total > 0 ? 'green' : sm.failed > 0 ? 'red' : 'amber']) }, isOneTime ? `已领 ${sm.done}/${sm.total}` : `${sm.done}/${sm.total}`)
                        : null,
                    ]),
                    h('p', { class: 'cph-av2-card-desc' }, act.description || ''),
                    act.windowHint ? h('div', { class: 'cph-av2-hint' }, act.windowHint) : null,
                    lastLog
                      ? h('div', { class: 'cph-av2-last-line' }, [
                          h('span', { class: wt(['pill', lastLog.success ? 'green' : 'red']), style: { 'font-size': '10px' } }, lastLog.success ? '最近成功' : '最近失败'),
                          h('span', { class: 'text-muted tabular', style: { 'font-size': '11px' } }, `${fmtBjClock(lastLog.createdAt)} · ${lastLog.accountName || ''}`),
                          h('span', { class: 'cph-av2-last-msg', title: lastLog.message }, lastLog.rewardSummary || lastLog.message || ''),
                        ])
                      : null,
                    h('div', { class: 'cph-av2-card-actions' }, [
                      !isQuery && act.supportsBatch
                        ? h('button', {
                            type: 'button',
                            class: 'btn primary sm',
                            disabled: Boolean(runningKey.value) || sm.total === 0,
                            onClick: () => runActivity(act, { onlyPending: true }),
                          }, runningKey.value === `${act.id}:pending` ? '执行中...' : (isOneTime ? `补领 (${sm.pending})` : `补签 (${sm.pending})`))
                        : null,
                      act.supportsBatch
                        ? h('button', {
                            type: 'button',
                            class: isQuery ? 'btn primary sm' : 'btn sm',
                            disabled: Boolean(runningKey.value) || sm.total === 0,
                            onClick: () => runActivity(act, { onlyPending: false }),
                          }, runningKey.value === `${act.id}:all` ? '执行中...' : (isQuery ? '批量查询' : '全量'))
                        : null,
                      sm.failedIds.length > 0
                        ? h('button', {
                            type: 'button',
                            class: 'btn danger sm',
                            disabled: Boolean(runningKey.value),
                            onClick: () => runActivity(act, { accountIds: sm.failedIds }),
                          }, `重试失败 (${sm.failedIds.length})`)
                        : null,
                      h('button', {
                        type: 'button',
                        class: 'btn ghost sm',
                        style: { 'margin-left': 'auto' },
                        title: '为此活动配置独立定时任务',
                        onClick: () => {
                          const existing = jobs.find((j) => j.activityId === act.id);
                          if (existing) openEditScheduleModal(existing);
                          else openNewExtraModal(act.id);
                        },
                      }, [h(Icon, { name: 'clock', size: 12 }), ' 定时']),
                    ]),
                    /* Clean Single-Account Runner (replaces messy 20-pill soup) */
                    enabledAccounts.value.length > 0
                      ? h('div', { class: 'cph-av2-single-run' }, [
                          h('select', {
                            class: 'input cph-av2-single-sel',
                            value: pickId,
                            onChange: (e) => { cardAccPick.value = { ...cardAccPick.value, [act.id]: e.target.value }; },
                          }, enabledAccounts.value.map((a) => {
                            const st = accountStatusFor(a.id, act);
                            return h('option', { key: a.id, value: a.id }, `${a.name} · ${st.label}`);
                          })),
                          h('button', {
                            type: 'button',
                            class: 'btn sm',
                            disabled: Boolean(runningKey.value) || !pickId,
                            onClick: () => runActivity(act, { accountId: pickId }),
                          }, '单号执行'),
                        ])
                      : null,
                  ]);
                })),
              ])

            /* ── VIEW 2: Visual Scheduled Task Manager ── */
            : activeView.value === 'schedules'
              ? h('div', { class: 'cph-av2-stack' }, [
                  /* Live Running / Retry Telemetry Banner */
                  runningList.length > 0 || retryList.length > 0
                    ? h('div', { class: 'cph-av2-live-banner' }, [
                        runningList.length > 0 ? h('span', { class: 'pill blue' }, `运行中：${runningList.join(', ')}`) : null,
                        ...retryList.map((r) => h('span', { key: r.activityId, class: 'pill amber' }, `失败退避重试中：${r.activityId} (${r.accountCount} 号)`)),
                      ])
                    : null,

                  jobs.length === 0
                    ? h('div', { class: 'panel' }, [
                        h('div', { class: 'empty-state' }, [
                          h('div', { class: 'empty-title' }, '当前专区暂无定时任务'),
                          h('div', { class: 'empty-desc' }, '点击右上角「新增独立活动定时」，可用可视化时间选择器为任意活动配置北京时间定时执行。'),
                        ]),
                      ])
                    : h('div', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                        h('div', { class: 'panel-header' }, [
                          h('div', null, [
                            h('div', { class: 'panel-title' }, '已注册的定时调度任务（北京时间 UTC+8）'),
                            h('div', { class: 'panel-subtitle' }, '开关切换即刻热保存并重载调度器；每次自动触发自带 3~90s 随机防封抖动与失败自动退避重试'),
                          ]),
                          h('span', { class: 'pill blue tabular' }, `活跃挂载 ${activeJobsCount.value} / ${jobs.length}`),
                        ]),
                        h('div', { class: 'cph-av2-job-list' }, jobs.map((job) => {
                          const kindLabel = job.kind === 'checkin' ? '每日主签到' : job.kind === 'claim-suite' ? '每日周期套件' : '独立活动定时';
                          const kindCls = job.kind === 'checkin' ? 'green' : job.kind === 'claim-suite' ? 'blue' : 'amber';
                          const statusBadge = !job.validCron
                            ? { cls: 'red', text: 'Cron 无效' }
                            : !job.enabled
                              ? { cls: '', text: '已暂停' }
                              : !job.inWindow
                                ? { cls: 'amber', text: '不在生效窗口' }
                                : job.mounted
                                  ? { cls: 'green', text: '已挂载运行' }
                                  : { cls: 'amber', text: '待挂载' };
                          return h('div', { key: job.key, class: wt(['cph-av2-job-row', { off: !job.enabled }]) }, [
                            h('div', { class: 'cph-av2-job-switch' }, [
                              h('label', { class: 'cph-st-switch', title: job.enabled ? '点击立即暂停' : '点击立即开启' }, [
                                h('input', { type: 'checkbox', checked: Boolean(job.enabled), disabled: savingSched.value, onChange: () => toggleJobEnabled(job) }),
                                h('span', { class: 'cph-st-slider' }),
                              ]),
                            ]),
                            h('div', { class: 'cph-av2-job-main' }, [
                              h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                                h('span', { class: `pill ${kindCls}`, style: { 'font-size': '10.5px' } }, kindLabel),
                                h('strong', { style: { 'font-size': '13.5px', color: 'var(--ink)' } }, job.label || job.activityName),
                                h('span', { class: `pill ${statusBadge.cls}`, style: { 'font-size': '10.5px' } }, statusBadge.text),
                              ]),
                              h('div', { class: 'cph-av2-job-meta' }, [
                                h('span', { style: { 'font-weight': '600', color: 'var(--ink-secondary)' } }, describeCronZh(job.cron)),
                                h('span', { class: 'mono text-muted' }, `(${job.cron})`),
                                job.windowStart || job.windowEnd
                                  ? h('span', { class: 'pill', style: { 'font-size': '10.5px' } }, `窗口: ${job.windowStart || '不限'} ~ ${job.windowEnd || '不限'}`)
                                  : null,
                              ]),
                              job.kind === 'claim-suite' && job.suiteActivityNames?.length
                                ? h('div', { class: 'text-muted', style: { 'font-size': '11.5px', 'margin-top': '2px' } }, `包含：${job.suiteActivityNames.join(' · ')}`)
                                : null,
                            ]),
                            h('div', { class: 'cph-av2-job-next tabular' }, [
                              h('span', { class: 'k' }, '下次触发'),
                              job.enabled && job.nextRunAt
                                ? h('strong', { class: 'v' }, `${fmtBjClock(job.nextRunAt)}`)
                                : h('span', { class: 'text-muted', style: { 'font-size': '12px' } }, '—'),
                              job.enabled && job.nextRunAt
                                ? h('span', { class: 's text-emerald' }, fmtCountdown(job.nextRunAt))
                                : null,
                            ]),
                            h('div', { class: 'cph-av2-job-ops' }, [
                              h('button', {
                                type: 'button',
                                class: 'btn sm',
                                disabled: Boolean(runningKey.value) || enabledAccounts.value.length === 0,
                                onClick: () => {
                                  if (job.kind === 'claim-suite') runDailySuiteNow();
                                  else {
                                    const act = allActs.value.find((a) => a.id === job.activityId);
                                    if (act) runActivity(act, { onlyPending: true });
                                  }
                                },
                              }, [h(Icon, { name: 'play', size: 11 }), ' 试跑']),
                              h('button', { type: 'button', class: 'btn sm', onClick: () => openEditScheduleModal(job) }, [h(Icon, { name: 'edit', size: 11 }), ' 编辑']),
                              job.kind === 'extra'
                                ? h('button', { type: 'button', class: 'btn ghost sm text-rose', disabled: savingSched.value, onClick: () => deleteExtraJob(job) }, [h(Icon, { name: 'trash', size: 12 })])
                                : null,
                            ]),
                          ]);
                        })),
                      ]),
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
                        ? [h('tr', null, [h('td', { colspan: '6', class: 'text-muted', style: { 'text-align': 'center', padding: '22px' } }, '暂无符合筛选条件的执行记录')])]
                        : filteredLogs.value.map((lg) => {
                            const actObj = allActs.value.find((a) => a.id === lg.activityId);
                            const expanded = expandedLogId.value === lg.id;
                            return h('tr', { key: lg.id }, [
                              h('td', { class: 'tabular text-muted', style: { 'font-size': '11.5px', 'white-space': 'nowrap' } }, fmtBjClock(lg.createdAt)),
                              h('td', { style: { 'font-weight': '600', 'font-size': '12.5px', 'white-space': 'nowrap' } }, lg.accountName || lg.accountId),
                              h('td', { style: { 'font-size': '12px', 'white-space': 'nowrap' } }, lg.activityName || lg.activityId),
                              h('td', null, [h('span', { class: `pill ${lg.success ? 'green' : 'red'}` }, lg.success ? (lg.alreadyCompleted ? '已签跳过' : '成功') : '失败')]),
                              h('td', { style: { 'max-width': '420px', 'font-size': '12px', color: 'var(--ink-secondary)', cursor: 'pointer' }, onClick: () => { expandedLogId.value = expanded ? null : lg.id; } }, [
                                lg.rewardSummary ? h('span', { class: 'pill green', style: { 'font-size': '10.5px', 'margin-right': '6px' } }, lg.rewardSummary) : null,
                                h('span', { style: expanded ? { 'white-space': 'pre-wrap', 'word-break': 'break-word' } : {} }, expanded ? (lg.message || '') : String(lg.message || '').slice(0, 90) + (String(lg.message || '').length > 90 ? '…' : '')),
                              ]),
                              h('td', null, [
                                actObj
                                  ? h('button', { type: 'button', class: 'btn ghost sm', disabled: Boolean(runningKey.value), onClick: () => runActivity(actObj, { accountId: lg.accountId }) }, '重试')
                                  : null,
                              ]),
                            ]);
                          })),
                    ]),
                  ]),
                ]),

          /* ── Visual Schedule / Cron Editor Modal ── */
          schedModalOpen.value
            ? h('div', { class: 'modal-mask', onClick: (e) => { if (e.target === e.currentTarget) schedModalOpen.value = false; } }, [
                h('div', { class: 'modal-box cph-st-modal-lg' }, [
                  h('div', { class: 'cph-st-modal-head' }, [
                    h('div', null, [
                      h('h3', { class: 'cph-st-modal-title' }, schedEditor.value.targetKind === 'checkin' ? '配置每日主签到定时' : schedEditor.value.targetKind === 'claim-suite' ? '配置每日周期套件定时' : (schedEditor.value.extraIndex >= 0 ? '编辑独立活动定时' : '新增独立活动定时')),
                      h('p', { class: 'cph-st-modal-sub' }, '全部基于北京时间（UTC+8），保存后自动重载后台调度器，无需重启服务'),
                    ]),
                    h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { schedModalOpen.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
                  ]),

                  /* Activity Picker (for extra schedules) */
                  schedEditor.value.targetKind === 'extra'
                    ? h('div', { class: 'cph-st-form-grid', style: { 'margin-bottom': '10px' } }, [
                        h('div', { class: 'field' }, [
                          h('label', null, '目标活动'),
                          h('select', { class: 'input', value: schedEditor.value.activityId, onChange: (e) => { schedEditor.value.activityId = e.target.value; } },
                            allActs.value.map((a) => h('option', { key: a.id, value: a.id }, `${a.name} (${a.id})`))),
                        ]),
                        h('div', { class: 'field' }, [
                          h('label', null, '任务备注名（可选）'),
                          h('input', { class: 'input', value: schedEditor.value.label, placeholder: '例如：每周一晚间领券', onInput: (e) => { schedEditor.value.label = e.target.value; } }),
                        ]),
                      ])
                    : null,

                  /* Mode Switch + Quick Presets */
                  h('div', { class: 'cph-av2-ed-bar' }, [
                    h('div', { class: 'cph-seg-sm' }, [
                      h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: schedEditor.value.editMode === 'simple' }]), onClick: () => { schedEditor.value.editMode = 'simple'; } }, '可视化时间配置'),
                      h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: schedEditor.value.editMode === 'cron' }]), onClick: () => { schedEditor.value.rawCron = editorCron.value; schedEditor.value.editMode = 'cron'; } }, '高级 Cron 表达式'),
                    ]),
                    h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12.5px', 'font-weight': '600' } }, [
                      h('input', { type: 'checkbox', checked: schedEditor.value.enabled, onChange: (e) => { schedEditor.value.enabled = e.target.checked; } }),
                      '保存后立即启用',
                    ]),
                  ]),

                  h('div', { class: 'cph-av2-presets' }, [
                    h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, '常用预设：'),
                    ...CRON_PRESETS.map((pr) => h('button', {
                      key: pr.cron,
                      type: 'button',
                      class: wt(['cph-av2-preset-chip', { active: editorCron.value === pr.cron }]),
                      onClick: () => applyPresetToEditor(pr.cron),
                    }, pr.label)),
                  ]),

                  /* Simple Visual Mode vs Raw Cron Mode */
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
                                h('label', null, '间隔小时数 & 触发分钟'),
                                h('div', { class: 'row', style: { gap: '6px' } }, [
                                  h('select', { class: 'input', value: schedEditor.value.intervalHours, onChange: (e) => { schedEditor.value.intervalHours = Number(e.target.value); } },
                                    [1, 2, 3, 4, 6, 8, 12].map((n) => h('option', { key: n, value: n }, `每 ${n} 小时`))),
                                  h('input', { type: 'number', min: 0, max: 59, class: 'input', style: { width: '90px' }, value: schedEditor.value.minute, onInput: (e) => { schedEditor.value.minute = Number(e.target.value || 0); }, title: '分钟' }),
                                ]),
                              ])
                            : h('div', { class: 'field' }, [
                                h('label', null, '触发时刻（北京时间 HH : MM）'),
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
                              h('label', null, '每月几号触发（1~28 号）'),
                              h('input', { type: 'number', min: 1, max: 28, class: 'input', style: { width: '130px' }, value: schedEditor.value.monthDay, onInput: (e) => { schedEditor.value.monthDay = Number(e.target.value || 1); } }),
                            ])
                          : null,
                      ])
                    : h('div', { class: 'field' }, [
                        h('label', null, '5 位 Cron 表达式（分 时 日 月 周，北京时间）'),
                        h('input', { class: 'input mono', value: schedEditor.value.rawCron, onInput: (e) => { schedEditor.value.rawCron = e.target.value; }, placeholder: '例如：15 9 * * *' }),
                      ]),

                  /* Native Date Window Pickers (for extra schedules) */
                  schedEditor.value.targetKind === 'extra'
                    ? h('div', { class: 'cph-st-form-grid', style: { 'margin-top': '10px' } }, [
                        h('div', { class: 'field' }, [
                          h('label', null, '生效开始日期（可选，留空立即生效）'),
                          h('input', { type: 'date', class: 'input', value: schedEditor.value.windowStart, onInput: (e) => { schedEditor.value.windowStart = e.target.value; } }),
                        ]),
                        h('div', { class: 'field' }, [
                          h('label', null, '生效结束日期（可选，留空长期有效）'),
                          h('input', { type: 'date', class: 'input', value: schedEditor.value.windowEnd, onInput: (e) => { schedEditor.value.windowEnd = e.target.value; } }),
                        ]),
                      ])
                    : null,

                  /* Real-Time Human Translation + Upcoming 3 Runs Preview */
                  h('div', { class: wt(['cph-av2-preview', editorPreview.value.valid ? 'ok' : 'err']) }, [
                    h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap' } }, [
                      h('strong', null, editorPreview.value.valid ? `规则解读：${describeCronZh(editorCron.value)}` : 'Cron 表达式无效，请检查语法'),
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
                    h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '定时触发时会自动注入 3~90s 随机抖动，并在网络错误时自动退避重试'),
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
