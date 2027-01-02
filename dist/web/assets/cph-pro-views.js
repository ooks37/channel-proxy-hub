import { quotaLines, quotaWindow } from './cph-quota-windows.js?v=1.41.0';
import { AddRoute } from './cph-add-route.js?v=1.41.0';
import { healthPanel } from './cph-update-health.js?v=1.41.0';
import { createVisibility } from './cph-visibility.js?v=1.41.0';
/* Auto-compiled via @vue/compiler-sfc 3.5.46 */
import { create_CreditTokenRatioTab } from './cph-ratio-calc.js?v=1.41.0';
export { create_GlobalRouterView } from './cph-router-pro.js?v=1.41.0';
// ── Shared UX helpers (single source for version / units / danger confirms / skeleton / pager) ──
function checkinOutcome(res, capOut = null) {
  const capOk = Number(capOut?.succeeded || 0);
  const capFail = Number(capOut?.failed || 0);
  const totalCap = Number(res?.totalCaptchaRequired || (Array.isArray(res?.captchaPending) ? res.captchaPending.length : 0) || 0);
  const capRemaining = capOut ? Math.max(0, totalCap - capOk - capFail) : totalCap;
  const succeeded = Number(res?.totalSucceeded || 0) + capOk;
  const failed = Number(res?.totalFailed || 0) + capFail;
  const parts = [
    `本次成功 ${succeeded}`,
    `今日已完成 ${res?.skippedAlreadyDone || 0}`,
    `无活动或不适用 ${res?.totalSkipped || 0}`,
  ];
  if (capRemaining > 0) parts.push(`待滑块验证 ${capRemaining}`);
  parts.push(`暂缓 ${res?.totalDeferred || 0}`, `失败 ${failed}`);
  return parts.join(' · ');
}

const CPH_APP_VERSION = new URL(import.meta.url).searchParams.get('v') || globalThis.__CPH_BUNDLE_VER__ || '—';
function cphTrimNum(v, dec) { return v.toFixed(dec).replace(/\.?0+$/, ''); }
// Axis/token unit ladder: 亿 → 万 → K → raw. Never renders a nonzero tick as「0亿」.
function cphFmtAxis(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n) || n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e8) return cphTrimNum(n / 1e8, abs >= 1e10 ? 1 : 2) + '亿';
  if (abs >= 1e4) return cphTrimNum(n / 1e4, abs >= 1e7 ? 0 : abs >= 1e6 ? 1 : 2) + '万';
  if (abs >= 1e3) return cphTrimNum(n / 1e3, 1) + 'K';
  if (abs >= 1) return cphTrimNum(n, abs >= 100 ? 0 : 1);
  return cphTrimNum(n, 3);
}
const cphFmtTokSmart = cphFmtAxis;
function cphConfirmDanger(msg) {
  if (typeof window === 'undefined') return false;
  const tail = /不可撤销|立即失效/.test(msg) ? '' : '\n\n此操作不可撤销。';
  return window.confirm(`⚠️ 危险操作，请确认\n\n${msg}${tail}`);
}
function cphSkeleton(h, label, rows = 4) {
  return h('section', { class: 'panel cph-skeleton', 'aria-busy': 'true', 'aria-label': label, style: { padding: '22px' } }, [
    h('div', { class: 'row', style: { gap: '10px', 'align-items': 'center', 'margin-bottom': '16px' } }, [
      h('span', { class: 'cph-spinner' }),
      h('span', { class: 'text-muted', style: { 'font-size': '13px' } }, label),
    ]),
    ...Array.from({ length: rows }, (_, i) => h('div', {
      key: `sk-${i}`, 'aria-hidden': 'true',
      style: { height: '14px', 'border-radius': '6px', background: 'var(--border)', opacity: String(0.55 - i * 0.09), width: `${92 - i * 13}%`, 'margin-bottom': '10px' },
    })),
  ]);
}
const CPH_STICKY_OP_STYLE = { position: 'sticky', right: '0', background: 'var(--surface, #fff)', 'z-index': 2, 'box-shadow': '-6px 0 8px -6px rgba(15,23,42,0.28)', 'white-space': 'nowrap' };
function cphPager(h, { page, total, pageSize = 50, onPage }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return null;
  const cur = Math.min(Math.max(1, page), pages);
  return h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'justify-content': 'space-between', padding: '10px 2px 2px', 'font-size': '12px' } }, [
    h('span', { class: 'text-muted' }, `第 ${cur} / ${pages} 页 · 共 ${total} 条 · 每页 ${pageSize} 条 · ← 表格可横向滚动，操作列已固定 →`),
    h('div', { class: 'row', style: { gap: '6px' } }, [
      h('button', { type: 'button', class: 'btn sm', disabled: cur <= 1, onClick: () => onPage(cur - 1) }, '上一页'),
      h('button', { type: 'button', class: 'btn sm', disabled: cur >= pages, onClick: () => onPage(cur + 1) }, '下一页'),
    ]),
  ]);
}
function cphFmtDurationSec(sec) {
  const t = Math.max(0, Math.floor(Number(sec || 0)));
  const d = Math.floor(t / 86400), hr = Math.floor((t % 86400) / 3600), m = Math.floor((t % 3600) / 60);
  if (d > 0) return `${d}天${hr}时`;
  if (hr > 0) return `${hr}时${m}分`;
  if (m > 0) return `${m}分${t % 60}秒`;
  return `${t}秒`;
}
// 0 samples must not read as 100% success.
function cphRateText(rate, samples) {
  if (!samples || Number(samples) <= 0 || rate == null || !Number.isFinite(Number(rate))) return '—';
  return `${Math.round(Number(rate) * 1000) / 10}%`;
}

// Auto-heal stale Safari cached main bundle (one-shot per version)
try{if(typeof window!=='undefined'&&globalThis.__CPH_BUNDLE_VER__!=='20261213f'&&!sessionStorage.getItem('cph_bver_20261213f')){sessionStorage.setItem('cph_bver_20261213f','1');window.location.replace(window.location.pathname+'?_v=20261213f'+window.location.hash);}}catch{}
export function create_GlobalOverviewView() {
const {
  ref,
  computed,
  watch,
  onMounted,
  onUnmounted,
  nextTick,
  createVNode: _createVNode,
  createElementVNode: _createElementVNode,
  toDisplayString: _toDisplayString,
  createTextVNode: _createTextVNode,
  renderList: _renderList,
  Fragment: _Fragment,
  openBlock: _openBlock,
  createElementBlock: _createElementBlock,
  createCommentVNode: _createCommentVNode,
  normalizeClass: _normalizeClass,
  normalizeStyle: _normalizeStyle,
  vModelCheckbox: _vModelCheckbox,
  withDirectives: _withDirectives,
  vModelSelect: _vModelSelect,
  vModelText: _vModelText,
  withKeys: _withKeys,
  withModifiers: _withModifiers
} = globalThis.__CPH_RUNTIME__.vue;
const LOG_LIMIT = 50;


const __sfc__ = {
  __name: 'GlobalOverviewView',
  props: { initialTab: { type: String, default: '' } },
  emits: ['notify', 'open-channel', 'tab-change', 'refresh-sidebar'],
  setup(__props, { expose: __expose, emit: __emit }) {
  __expose();

const VALID_TABS = ['summary', 'live'];
const CreditTokenRatioTab = create_CreditTokenRatioTab();
const CphIcon = (props) => {
  const R = globalThis.__CPH_RUNTIME__;
  return R.vue.createVNode(R.Icon, props);
};

const emit = __emit;

function parseHashFromUrl() {
  if (typeof window === 'undefined') return 'summary';
  const parts = window.location.hash.replace(/^#\/?/, '').split('/');
  return parts[0] === 'overview' && VALID_TABS.includes(parts[1]) ? parts[1] : 'summary';
}
function parseHashTab() {
  if (__props.initialTab && VALID_TABS.includes(__props.initialTab)) return __props.initialTab;
  return parseHashFromUrl();
}

const activeTab = ref(parseHashTab());
watch(() => __props.initialTab, (v) => {
  if (v && VALID_TABS.includes(v) && activeTab.value !== v) activeTab.value = v;
});
const data = ref(null);
const loading = ref(true); // first frame is skeleton, never 0/empty
const errorMsg = ref('');
const syncingQuotas = ref(false);
const savingSettings = ref(false);
const settingsDirty = ref(false);
let _syncingSettings = false;
let _ovSeq = 0;
const syncStickyToChannels = ref(false);
const clearRetryOverridesOnSave = ref(false);
const detailRow = ref(null);
const inFlightList = ref([]);
const logOffset = ref(0);
const logLimit = ref(50);
const liveLogs = ref([]);
const liveLogsTotal = ref(0);
const liveLogsLoading = ref(false);
const liveStreaming = ref(true);
const liveLastUpdatedAt = ref(0);
const detailTab = ref('overview');
const nowTick = ref(Date.now());
let liveTimer = null;
let searchDebounce = null;
let _liveSeq = 0;
const filters = ref({
  channelId: '',
  statusGroup: '',
  stickyHit: '',
  onlyErrors: false,
  onlyFailover: false,
  q: '',
});
const inlineSettings = ref({
  stickyEnabled: true,
  stickyMode: 'header-or-hash',
  defaultStickyTtlSec: 1800,
  stickyBusyWaitMs: 1500,
  stickyPreserveOnOverflow: true,
  stickyScopeByApiKey: true,
  maxRetries: 3,
  retryOn429: true,
  retryOn5xx: true,
  retryDelayMs: 0,
  requestTimeoutMs: 300000,
  streamHeaderTimeoutMs: 300000,
  streamIdleStallMs: 300000,
  streamKeepaliveSec: 15,
  rateLimitCooldownSec: 60,
  authErrorCooldownSec: 300,
  errorCooldownSec: 30,
  responseCacheEnabled: false,
  responseCacheTtlSec: 300,
  responseCacheMaxEntries: 256,
});

const trendEl = ref(null);
const dailyEl = ref(null);
const cacheChartEl = ref(null);
const creditChartEl = ref(null);
const creditChartMode = ref('auto');
const creditChannelFilter = ref('');
const creditSort = ref('remain-desc');
const selectedPeriod = ref('all');
const analyticsChannelId = ref('');
const intradayMode = ref('24h');
const historyGranularity = ref('daily30');
const rankingTab = ref('models');
const channelTableScope = ref('follow');
const autoRefreshSec = ref(0);
const runningCheckins = ref(false);
const checkingChannelId = ref('');
const togglingAutoCid = ref('');

let trendChart = null;
let dailyChart = null;
let cacheChart = null;
let creditChart = null;
let secTimer = null;
let autoTimer = null;

const rt = () => globalThis.__CPH_RUNTIME__;
const fmtNum = (n) => rt().formatNumber(n);
const brand = (cid) => rt().getChannelBrand(cid);
const expiryInfo = (ts) => rt().formatExpiryCountdown(ts);
const rowTps = (r) => rt().calcTps(r.output_tokens, r.latency_ms, r.ttft_ms, r.output_tps);
const fmtDebug = (raw) => rt().fmtDebug(raw);
const pct = (v) => Math.round(Number(v || 0) * 1000) / 10;
const fmtCredits = (v) => {
  const n = Number(v || 0);
  return n >= 1000 ? fmtNum(Math.round(n)) : n.toFixed(2).replace(/\.00$/, '');
};
const fmtTime = (ts) => new Date(ts).toLocaleString('zh-CN', { hour12: false });
const fmtShortTime = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const fmtShortDate = (ts) => {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const fmtCompactTok = (n) => cphFmtAxis(n);
const fmtMs = (ms) => {
  const v = Number(ms || 0);
  if (!Number.isFinite(v) || v <= 0) return '0ms';
  if (v >= 10000) return (v / 1000).toFixed(1) + 's';
  if (v >= 1000) return (v / 1000).toFixed(2).replace(/0$/, '') + 's';
  return Math.round(v) + 'ms';
};
const fmtStrategy = (st) => ({
  'expiry-first': '到期优先',
  'balance-first': '余额优先',
  'round-robin': '均衡轮询',
  'least-used': '最少使用',
  'channel-then-expiry': '渠道→到期',
  'expiring-then-channel': '限时优先',
}[st] || st || '到期优先');

function parseTrace(raw) {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

const srv = computed(() => data.value?.serverStatus || null);
const runningProactive = ref(false);
const copiedHomeEp = ref(false);
const fmtBytes = (bytes) => {
  const b = Number(bytes || 0);
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(2).replace(/\.00$/, '') + ' GB';
  if (b >= 1024 ** 2) return (b / 1024 ** 2).toFixed(1).replace(/\.0$/, '') + ' MB';
  if (b >= 1024) return Math.round(b / 1024) + ' KB';
  return b + ' B';
};
const fmtDuration = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}天${h}时`;
  if (h > 0) return `${h}时${m}分`;
  if (m > 0) return `${m}分${s % 60}秒`;
  return `${s}秒`;
};
const fmtRelTime = (ts) => {
  const diff = Math.max(0, Math.floor((Date.now() - Number(ts || 0)) / 1000));
  if (diff < 60) return diff + '秒前';
  if (diff < 3600) return Math.floor(diff / 60) + '分钟前';
  if (diff < 86400) return Math.floor(diff / 3600) + '小时前';
  return Math.floor(diff / 86400) + '天前';
};
const usageTone = (pctVal) => {
  const v = Number(pctVal || 0);
  return v >= 85 ? 'crit' : v >= 65 ? 'warn' : 'ok';
};
const goHash = (h) => {
  if (typeof window !== 'undefined') window.location.hash = h;
};
async function copyHomeV1() {
  const url = typeof window !== 'undefined' ? `${window.location.origin}/v1` : '/v1';
  const ok = await rt().copyToClipboard(url);
  emit('notify', ok ? `已复制全局接口入口 ${url}` : '复制失败');
  if (ok) {
    copiedHomeEp.value = true;
    setTimeout(() => { copiedHomeEp.value = false; }, 1600);
  }
}
async function triggerProactiveRefresh() {
  if (runningProactive.value) return;
  runningProactive.value = true;
  try {
    const res = await rt().apiFetch('/api/settings/proactive-refresh/run', { method: 'POST', body: '{}', timeoutMs: 90000 });
    emit('notify', `主动续签扫描完成：检查 ${res.checked || 0} 号，续签 ${res.refreshed || 0} 号${res.failed ? `（失败 ${res.failed}）` : ''}`);
    await loadOverview(true);
    emit('refresh-sidebar');
  } catch (err) {
    emit('notify', err?.message || '触发主动续签失败', 'error');
  } finally {
    runningProactive.value = false;
  }
}
const ov = computed(() => data.value?.overview || {});
const periodsInfo = computed(() => data.value?.periods || {});
const pMeta = computed(() => periodsInfo.value.meta || {});
const pToday = computed(() => periodsInfo.value.today || {});
const pYesterday = computed(() => periodsInfo.value.yesterday || {});
const pWeek = computed(() => periodsInfo.value.week || {});
const pLast7d = computed(() => periodsInfo.value.last7d || {});
const pPrev7d = computed(() => periodsInfo.value.prev7d || {});
const pMonth = computed(() => periodsInfo.value.month || {});
const pPrevMonth = computed(() => periodsInfo.value.prevMonth || {});
const pPrevMonthSame = computed(() => periodsInfo.value.prevMonthSameDay || {});
const scopedOv = computed(() => data.value?.scopedOverview || ov.value);
const fmtTok = (n) => cphFmtTokSmart(n); // 亿/万/K/原始自动切换，杜绝 0.001亿
const deltaBadge = (cur, prev, prefix = '') => {
  const c = Number(cur || 0);
  const p = Number(prev || 0);
  if (c === 0 && p === 0) return { text: `${prefix}0%`, cls: 'flat' };
  if (p <= 0 && c > 0) return { text: `${prefix}新增`, cls: 'up' };
  const diffPct = Math.round(((c - p) / p) * 100);
  if (diffPct > 0) return { text: `${prefix}+${diffPct}%`, cls: 'up' };
  if (diffPct < 0) return { text: `${prefix}${diffPct}%`, cls: 'down' };
  return { text: `${prefix}0%`, cls: 'flat' };
};
const monthDailyAvgTokens = computed(() => {
  const elapsed = Math.max(1, Number(pMeta.value.daysElapsedInMonth || 1));
  return Math.round(Number(pMonth.value.totalTokens || 0) / elapsed);
});
const monthProjectedTokens = computed(() => {
  const totalDays = Math.max(28, Number(pMeta.value.daysInMonth || 30));
  return monthDailyAvgTokens.value * totalDays;
});
const PERIOD_LABELS = { today: '今日', week: '本周', month: '本月', all: '全部累计' };
const activePeriodLabel = computed(() => PERIOD_LABELS[selectedPeriod.value] || '全部累计');
const setGlobalPeriod = (p) => {
  if (!['today', 'week', 'month', 'all'].includes(p)) return;
  if (selectedPeriod.value !== p) {
    selectedPeriod.value = p;
    if (p === 'today' && intradayMode.value !== 'today') intradayMode.value = 'today';
    if (p === 'month' && historyGranularity.value === 'daily30') historyGranularity.value = 'monthDaily';
    if (p === 'week' && historyGranularity.value === 'monthly12') historyGranularity.value = 'weekly12';
  }
};
const effectiveChannelScope = computed(() => {
  if (channelTableScope.value === 'follow') return selectedPeriod.value;
  return channelTableScope.value;
});
const getChannelMetrics = (ch) => {
  const sc = effectiveChannelScope.value;
  if (sc === 'today' && ch?.periodStats?.today) return ch.periodStats.today;
  if (sc === 'week' && ch?.periodStats?.week) return ch.periodStats.week;
  if (sc === 'month' && ch?.periodStats?.month) return ch.periodStats.month;
  return ch;
};
const podVis = createVisibility({ ref, computed, createVNode: _createVNode, onMounted, onUnmounted }, 'pods');
const visibleChannels = computed(() => (data.value?.channels || []).filter((c) => c.channelId === 'custom-api' || podVis.visible(c.channelId)));
const podVisItems = computed(() => (data.value?.channels || []).filter((c) => c.channelId !== 'custom-api').map((c) => ({
  id: c.channelId,
  name: c.name || c.channelId,
  accountCount: Number(c.accountCount || 0),
  note: c.accountCount > 0 ? `${c.enabledAccountCount}/${c.accountCount} 号 · ${c.channelId}` : `无账号 · ${c.channelId}`,
})));
const sortedPeriodChannels = computed(() => {
  const list = [...visibleChannels.value];
  return list.sort((a, b) => {
    const ma = getChannelMetrics(a);
    const mb = getChannelMetrics(b);
    const tokDiff = Number(mb.totalTokens || 0) - Number(ma.totalTokens || 0);
    if (tokDiff !== 0) return tokDiff;
    const reqDiff = Number(mb.requests || 0) - Number(ma.requests || 0);
    if (reqDiff !== 0) return reqDiff;
    return Number(b.enabledAccountCount || 0) - Number(a.enabledAccountCount || 0);
  });
});
const maxRankModelTok = computed(() => Math.max(1, ...modelList.value.map((m) => Number(m.totalTokens || 0))));
const maxRankKeyTok = computed(() => Math.max(1, ...apiKeyList.value.map((k) => Number(k.totalTokens || 0))));
const maxRankChTok = computed(() => Math.max(1, ...visibleChannels.value.map((c) => Number(getChannelMetrics(c)?.totalTokens || 0))));
const channelsCount = computed(() => (data.value ? (data.value.channels?.length || 0) : '…'));
const stickyList = computed(() => data.value?.stickySessions || []);
const cooldownList = computed(() => data.value?.activeCooldowns || []);
const modelList = computed(() => data.value?.byModel || []);
const accountList = computed(() => data.value?.byAccount || []);
const filteredAccountList = computed(() => {
  const flt = creditChannelFilter.value;
  let arr = flt ? accountList.value.filter((a) => a.channelId === flt) : [...accountList.value];
  const mode = creditSort.value;
  if (mode === 'remain-desc') {
    arr.sort((a, b) => Number(b.remainCredits ?? -1) - Number(a.remainCredits ?? -1));
  } else if (mode === 'cost-desc') {
    arr.sort((a, b) => Number(b.creditsCost || 0) - Number(a.creditsCost || 0));
  } else if (mode === 'expiry-asc') {
    arr.sort((a, b) => Number(a.nearestExpiryAt || 9e15) - Number(b.nearestExpiryAt || 9e15));
  }
  return arr;
});
const automationChannels = computed(() =>
  visibleChannels.value.filter((ch) => ch.enabledAccountCount > 0 && ch.hasCheckinActivity)
);
const sortedChannels = computed(() => {
  const list = [...visibleChannels.value];
  return list.sort((a, b) => {
    const aScore = (a.enabledAccountCount > 0 ? 100 : 0) + (a.requests > 0 ? 50 : 0) + (a.accountCount > 0 ? 10 : 0);
    const bScore = (b.enabledAccountCount > 0 ? 100 : 0) + (b.requests > 0 ? 50 : 0) + (b.accountCount > 0 ? 10 : 0);
    if (bScore !== aScore) return bScore - aScore;
    return Number(b.requests || 0) - Number(a.requests || 0);
  });
});
const hideBlocked429Preview = ref(true);
const recentPreview = computed(() => {
  const raw = data.value?.recentLogs || [];
  const filtered = hideBlocked429Preview.value
    ? raw.filter((r) => !(r.account_id === 'router-blocked' && (r.status_code === 429 || r.status_code === 503)))
    : raw;
  return filtered.slice(0, 6);
});
const podActiveCount = computed(() => (data.value?.channels || []).filter(c => c.channelId !== 'custom-api' && c.enabledAccountCount > 0).length);
const capiTotalCount = computed(() => Number(((data.value?.channels || []).find(c => c.channelId === 'custom-api')?.accountCount) || 0));
const apiKeyList = computed(() => data.value?.byApiKey || []);
const hasActiveLogFilters = computed(() => Boolean(
  filters.value.channelId || filters.value.statusGroup || filters.value.stickyHit ||
  filters.value.onlyErrors || filters.value.onlyFailover || filters.value.q.trim()
));
const logRows = computed(() => (liveLastUpdatedAt.value > 0 ? liveLogs.value : (data.value?.recentLogs || [])));
const logTotalCount = computed(() => (liveLastUpdatedAt.value > 0 ? liveLogsTotal.value : (data.value?.recentLogsTotal ?? logRows.value.length)));
const logTotalPages = computed(() => Math.max(1, Math.ceil(logTotalCount.value / Math.max(1, logLimit.value))));
const logCurrentPage = computed(() => Math.floor(logOffset.value / Math.max(1, logLimit.value)) + 1);
const liveStats = computed(() => {
  const rows = logRows.value || [];
  const count = rows.length;
  if (!count) {
    return { count: 0, okRate: null, errCount: 0, avgLatencyMs: 0, avgTtftMs: 0, avgTps: 0, totalTokens: 0, cachedTokens: 0, cacheRate: 0, failoverCount: 0 };
  }
  let ok = 0, latSum = 0, ttftSum = 0, ttftCnt = 0, tpsSum = 0, tpsCnt = 0, inTok = 0, outTok = 0, cacheTok = 0, fo = 0;
  for (const r of rows) {
    if (r.status_code >= 200 && r.status_code < 300) ok++;
    latSum += Number(r.latency_ms || 0);
    if (r.ttft_ms != null && Number(r.ttft_ms) > 0) { ttftSum += Number(r.ttft_ms); ttftCnt++; }
    const t = rowTps(r);
    if (t && t > 0) { tpsSum += t; tpsCnt++; }
    inTok += Number(r.input_tokens || 0);
    outTok += Number(r.output_tokens || 0);
    cacheTok += Number(r.cached_tokens || 0);
    if ((r.attempts_count || 1) > 1) fo++;
  }
  return {
    count,
    okRate: Math.round((ok / count) * 1000) / 10,
    errCount: count - ok,
    avgLatencyMs: Math.round(latSum / count),
    avgTtftMs: ttftCnt ? Math.round(ttftSum / ttftCnt) : 0,
    avgTps: tpsCnt ? Math.round((tpsSum / tpsCnt) * 10) / 10 : 0,
    totalTokens: inTok + outTok,
    cachedTokens: cacheTok,
    cacheRate: inTok > 0 ? Math.round(Math.min(1, cacheTok / inTok) * 1000) / 10 : 0,
    failoverCount: fo,
  };
});
const failoverInfo = computed(
  () => data.value?.failoverSummary || { totalFailovers: 0, recoveredFailovers: 0, failedRequests: 0, topErrors: [] }
);
const globalRetryNum = computed(() => Number(inlineSettings.value.maxRetries ?? 3));

const SUB_TABS = computed(() => [
  { id: 'summary', label: '运行总览', icon: 'chart', badge: null },
  { id: 'live', label: '实时流水', icon: 'log', badge: data.value ? (logTotalCount.value || null) : '…' },
]);

function switchTab(id) {
  if (id === 'reliability') { goHash('#settings/retry'); return; }
  if (id === 'credits') { goHash('#credits/quota'); return; }
  if (id === 'ratio') { goHash('#credits/ratio'); return; }
  if (id === 'cache') { goHash('#settings/defaults'); return; }
  if (!VALID_TABS.includes(id)) return;
  activeTab.value = id;
  emit('tab-change', id);
  if (typeof window !== 'undefined') {
    window.history.replaceState(null, '', id === 'summary' ? '#overview' : `#overview/${id}`);
  }
}

function disposeCharts() {
  trendChart?.dispose();
  dailyChart?.dispose();
  cacheChart?.dispose();
  creditChart?.dispose();
  trendChart = dailyChart = cacheChart = creditChart = null;
}

function resizeCharts() {
  trendChart?.resize();
  dailyChart?.resize();
  cacheChart?.resize();
  creditChart?.resize();
}

const CHART_TOOLTIP_STYLE = {
  backgroundColor: '#FFFFFF',
  borderColor: '#E2E8F0',
  borderWidth: 1,
  textStyle: { color: '#0F172A', fontSize: 12 },
  extraCssText: 'box-shadow: 0 8px 24px -6px rgba(15,23,42,0.12); border-radius: 8px;',
};

function renderCharts() {
  if (!data.value) return;
  disposeCharts();
  const R = rt();
  const h24 = data.value.hourly24h || [];
  const hToday = data.value.todayHourly || h24;
  const d30 = data.value.daily30d || [];
  const mDaily = data.value.monthDaily || d30;
  const w12 = data.value.weekly12w || [];
  const m12 = data.value.monthly12m || [];

  const compactYAxis = cphFmtAxis;

  if (activeTab.value === 'summary') {
    if (trendEl.value) {
      trendChart = R.echartsInit(trendEl.value);
      const pts = intradayMode.value === 'today' ? hToday : h24;
      trendChart.setOption({
        backgroundColor: 'transparent',
        tooltip: {
          trigger: 'axis',
          ...CHART_TOOLTIP_STYLE,
          formatter: (params) => {
            const idx = params?.[0]?.dataIndex ?? 0;
            const p = pts[idx];
            if (!p) return '';
            const sr = cphRateText(p.successRate, p.requests);
            const cr = Math.round((p.cacheHitRate ?? 0) * 1000) / 10;
            return `<div style="font-weight:700;margin-bottom:4px">${p.hourKey}</div>` +
              `<div>请求：${fmtNum(p.requests)} 次（成功 ${sr} · 均响 ${p.avgLatencyMs || 0}ms）</div>` +
              `<div>总 Tokens：<strong>${fmtTok(p.totalTokens)}</strong> <span style="color:#64748b;font-size:11px">(${Number(p.totalTokens || 0).toLocaleString()})</span> · 预估积分 ${fmtCredits(p.creditsCost || 0)}</div>` +
              `<div style="font-size:11px;color:#475569">净输入 ${fmtTok(p.uncachedInputTokens)} · 缓存节省 ${fmtTok(p.cachedTokens)} (${cr}%) · 输出 ${fmtTok(p.outputTokens)}</div>`;
          },
        },
        legend: { textStyle: { color: '#475569', fontSize: 11 }, top: 0, left: 'center', itemWidth: 12, itemHeight: 8, itemGap: 10 },
        grid: { left: 54, right: 48, top: 62, bottom: 24 },
        xAxis: {
          type: 'category',
          data: pts.map((m) => String(m.hourKey || '').slice(11, 16)),
          axisLine: { lineStyle: { color: '#E2E8F0' } },
          axisLabel: { color: '#64748B', fontSize: 11 },
        },
        yAxis: [
          {
            type: 'value',
            name: 'Tokens',
            nameGap: 12,
            nameTextStyle: { color: '#64748B', fontSize: 10.5 },
            axisLabel: { color: '#64748B', fontSize: 11, formatter: compactYAxis },
            splitLine: { lineStyle: { color: '#EEF2F6', type: 'dashed' } },
          },
          {
            type: 'value',
            name: '缓存%',
            nameGap: 12,
            nameTextStyle: { color: '#64748B', fontSize: 10.5 },
            max: 100,
            axisLabel: { color: '#64748B', fontSize: 11, formatter: '{value}%' },
            splitLine: { show: false },
          },
        ],
        series: [
          {
            name: '净输入',
            type: 'bar',
            stack: 'tok',
            barMaxWidth: 16,
            itemStyle: { color: '#3B82F6' },
            data: pts.map((m) => m.uncachedInputTokens || 0),
          },
          {
            name: '缓存命中',
            type: 'bar',
            stack: 'tok',
            barMaxWidth: 16,
            itemStyle: { color: '#10B981' },
            data: pts.map((m) => m.cachedTokens || 0),
          },
          {
            name: '输出',
            type: 'bar',
            stack: 'tok',
            barMaxWidth: 16,
            itemStyle: { color: '#6D28D9', borderRadius: [3, 3, 0, 0] },
            data: pts.map((m) => m.outputTokens || 0),
          },
          {
            name: '缓存命中率',
            type: 'line',
            yAxisIndex: 1,
            smooth: true,
            symbolSize: 4,
            itemStyle: { color: '#D97706' },
            lineStyle: { width: 2 },
            data: pts.map((m) => Math.round((m.cacheHitRate || 0) * 100)),
          },
        ],
      });
    }
    if (dailyEl.value) {
      dailyChart = R.echartsInit(dailyEl.value);
      const gran = historyGranularity.value;
      const pts = gran === 'monthly12' ? m12 : gran === 'weekly12' ? w12 : gran === 'monthDaily' ? mDaily : d30;
      const xLabels = pts.map((m) => {
        if (gran === 'monthly12') return String(m.monthLabel || m.monthKey || '');
        if (gran === 'weekly12') return String(m.rangeLabel || m.weekKey || '');
        if (gran === 'monthDaily') return String(m.dayKey || '').slice(8) + '日';
        return String(m.dayKey || '').slice(5);
      });
      dailyChart.setOption({
        backgroundColor: 'transparent',
        tooltip: {
          trigger: 'axis',
          ...CHART_TOOLTIP_STYLE,
          formatter: (params) => {
            const idx = params?.[0]?.dataIndex ?? 0;
            const p = pts[idx];
            if (!p) return '';
            const title = p.monthKey || (p.rangeLabel ? `周 ${p.startDay} ~ ${p.endDay}` : p.dayKey);
            const sr = cphRateText(p.successRate, p.requests);
            const cr = Math.round((p.cacheHitRate ?? 0) * 1000) / 10;
            return `<div style="font-weight:700;margin-bottom:4px">${title}</div>` +
              `<div>请求：${fmtNum(p.requests)} 次（成功 ${sr}） · 积分 ${fmtCredits(p.creditsCost || 0)}</div>` +
              `<div>总 Tokens：<strong>${fmtTok(p.totalTokens)}</strong> <span style="color:#64748b;font-size:11px">(${Number(p.totalTokens || 0).toLocaleString()})</span>（缓命中 ${cr}%）</div>` +
              `<div style="font-size:11px;color:#475569">净输入 ${fmtTok(p.uncachedInputTokens)} · 缓存 ${fmtTok(p.cachedTokens)} · 输出 ${fmtTok(p.outputTokens)}</div>`;
          },
        },
        legend: { textStyle: { color: '#475569', fontSize: 11 }, top: 0, left: 'center', itemWidth: 12, itemHeight: 8, itemGap: 10 },
        grid: { left: 54, right: 48, top: 62, bottom: 24 },
        xAxis: {
          type: 'category',
          data: xLabels,
          axisLine: { lineStyle: { color: '#E2E8F0' } },
          axisLabel: { color: '#64748B', fontSize: 11, rotate: gran === 'weekly12' ? 18 : 0 },
        },
        yAxis: [
          { type: 'value', name: 'Tokens', nameGap: 12, nameTextStyle: { color: '#64748B', fontSize: 10.5 }, axisLabel: { color: '#64748B', fontSize: 11, formatter: compactYAxis }, splitLine: { lineStyle: { color: '#EEF2F6', type: 'dashed' } } },
          { type: 'value', name: '积分', nameGap: 12, nameTextStyle: { color: '#64748B', fontSize: 10.5 }, axisLabel: { color: '#64748B', fontSize: 11 }, splitLine: { show: false } },
        ],
        series: [
          {
            name: '净输入',
            type: 'bar',
            stack: 'dtok',
            barMaxWidth: 20,
            itemStyle: { color: '#3B82F6' },
            data: pts.map((m) => m.uncachedInputTokens || 0),
          },
          {
            name: '缓存命中',
            type: 'bar',
            stack: 'dtok',
            barMaxWidth: 20,
            itemStyle: { color: '#10B981' },
            data: pts.map((m) => m.cachedTokens || 0),
          },
          {
            name: '输出',
            type: 'bar',
            stack: 'dtok',
            barMaxWidth: 20,
            itemStyle: { color: '#6D28D9', borderRadius: [3, 3, 0, 0] },
            data: pts.map((m) => m.outputTokens || 0),
          },
          {
            name: '预估积分',
            type: 'line',
            yAxisIndex: 1,
            smooth: true,
            symbolSize: 5,
            itemStyle: { color: '#D97706' },
            lineStyle: { width: 2 },
            data: pts.map((m) => m.creditsCost || 0),
          },
        ],
      });
    }
  } else if (activeTab.value === 'cache' && cacheChartEl.value) {
    cacheChart = R.echartsInit(cacheChartEl.value);
    cacheChart.setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis', ...CHART_TOOLTIP_STYLE },
      legend: { textStyle: { color: '#475569', fontSize: 12 }, top: 2, left: 'center', itemGap: 16 },
      grid: { left: 54, right: 54, top: 58, bottom: 24 },
      xAxis: {
        type: 'category',
        data: h24.map((m) => m.hourKey.slice(11)),
        axisLine: { lineStyle: { color: '#E2E8F0' } },
        axisLabel: { color: '#64748B', fontSize: 11 },
      },
      yAxis: [
        { type: 'value', name: 'Tokens', axisLabel: { color: '#64748B', fontSize: 11, formatter: cphFmtAxis }, splitLine: { lineStyle: { color: '#EEF2F6', type: 'dashed' } } },
        { type: 'value', name: '粘性%', max: 100, axisLabel: { color: '#64748B', fontSize: 11, formatter: '{value}%' }, splitLine: { show: false } },
      ],
      series: [
        {
          name: '缓存命中节省输入',
          type: 'bar',
          stack: 'cache',
          barMaxWidth: 18,
          itemStyle: { color: '#059669' },
          data: h24.map((m) => m.cachedTokens || 0),
        },
        {
          name: '未缓存实付输入',
          type: 'bar',
          stack: 'cache',
          barMaxWidth: 18,
          itemStyle: { color: '#3B82F6', borderRadius: [4, 4, 0, 0] },
          data: h24.map((m) => m.uncachedInputTokens || 0),
        },
        {
          name: '粘性会话命中率',
          type: 'line',
          yAxisIndex: 1,
          smooth: true,
          symbolSize: 5,
          itemStyle: { color: '#D97706' },
          lineStyle: { width: 2 },
          data: h24.map((m) => Math.round((m.stickyHitRate || 0) * 100)),
        },
      ],
    });
  } else if (activeTab.value === 'credits' && creditChartEl.value) {
    const hist = data.value.creditHistory || {};
    const daily = Array.isArray(hist.dailySeries) ? hist.dailySeries : [];
    const timeline = Array.isArray(hist.timelineSeries) ? hist.timelineSeries : [];
    const useDaily = creditChartMode.value === 'daily' || (creditChartMode.value === 'auto' && daily.length >= 2);
    const pts = useDaily ? daily : (timeline.length ? timeline : daily);
    if (pts.length > 0) {
      creditChart = R.echartsInit(creditChartEl.value);
      const chTotals = {};
      for (const p of pts) {
        for (const [cid, val] of Object.entries(p.byChannel || {})) {
          chTotals[cid] = Math.max(chTotals[cid] || 0, Number(val || 0));
        }
      }
      const topCids = Object.entries(chTotals).sort((a, b) => b[1] - a[1]).slice(0, 4).map((x) => x[0]);
      const series = [
        {
          name: '全站总剩余积分',
          type: 'line',
          smooth: true,
          symbolSize: 6,
          areaStyle: {
            color: new R.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: 'rgba(5, 150, 105, 0.18)' },
              { offset: 1, color: 'rgba(5, 150, 105, 0.01)' },
            ]),
          },
          itemStyle: { color: '#059669' },
          lineStyle: { width: 2.5 },
          data: pts.map((p) => p.totalRemainCredits),
        },
        ...topCids.map((cid) => ({
          name: (data.value?.channels?.find((c) => c.channelId === cid)?.name) || cid,
          type: 'line',
          smooth: true,
          symbolSize: 4,
          lineStyle: { width: 1.6, type: 'dashed' },
          itemStyle: { color: R.getChannelBrand(cid)?.color || '#64748B' },
          data: pts.map((p) => p.byChannel?.[cid] ?? 0),
        })),
      ];
      creditChart.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'axis', ...CHART_TOOLTIP_STYLE },
        legend: { textStyle: { color: '#475569', fontSize: 12 }, top: 2, left: 'center', itemGap: 14 },
        grid: { left: 56, right: 20, top: 58, bottom: 26 },
        xAxis: {
          type: 'category',
          data: pts.map((p) => (useDaily ? String(p.dayKey || '').slice(5) : String(p.label || ''))),
          axisLine: { lineStyle: { color: '#E2E8F0' } },
          axisLabel: { color: '#64748B', fontSize: 11 },
        },
        yAxis: {
          type: 'value',
          name: '积分',
          axisLabel: { color: '#64748B', fontSize: 11 },
          splitLine: { lineStyle: { color: '#EEF2F6', type: 'dashed' } },
        },
        series,
      });
    }
  }
}

watch(inlineSettings, () => { if (!_syncingSettings) settingsDirty.value = true; }, { deep: true });

async function loadOverview(silent = false) {
  if (!silent) loading.value = true;
  else if (loading.value) return;
  const seq = ++_ovSeq;
  if (!silent) errorMsg.value = '';
  try {
    const qs = new URLSearchParams();
    qs.set('limit', String(LOG_LIMIT));
    qs.set('offset', String(logOffset.value));
    if (filters.value.channelId) qs.set('channelId', filters.value.channelId);
    if (filters.value.statusGroup) qs.set('statusGroup', filters.value.statusGroup);
    if (filters.value.stickyHit === '1' || filters.value.stickyHit === '0') {
      qs.set('stickyHit', filters.value.stickyHit);
    }
    if (filters.value.onlyErrors) qs.set('onlyErrors', '1');
    if (filters.value.onlyFailover) qs.set('onlyFailover', '1');
    if (hideBlocked429Preview.value) qs.set('excludeBlocked429', '1');
    if (filters.value.q.trim()) qs.set('q', filters.value.q.trim());
    if (selectedPeriod.value && selectedPeriod.value !== 'all') qs.set('period', selectedPeriod.value);
    if (analyticsChannelId.value) qs.set('analyticsChannelId', analyticsChannelId.value);

    const res = await rt().apiFetch(`/api/global/overview?${qs.toString()}`);
    if (seq !== _ovSeq) return;
    data.value = res;
    inFlightList.value = res.inFlightRequests || [];
    if (liveLastUpdatedAt.value === 0) {
      liveLogs.value = res.recentLogs || [];
      liveLogsTotal.value = Number(res.recentLogsTotal ?? (res.recentLogs || []).length);
    }
    if (res.globalSettings && (!silent || !settingsDirty.value)) {
      _syncingSettings = true;
      inlineSettings.value = { ...inlineSettings.value, ...res.globalSettings };
      settingsDirty.value = false;
      nextTick(() => { _syncingSettings = false; });
    }
    await nextTick();
    renderCharts();
  } catch (err) {
    if (!silent) {
      errorMsg.value = err?.message || '加载总览数据失败';
      emit('notify', errorMsg.value, 'error');
    }
  } finally {
    if (!silent) loading.value = false;
  }
}

async function loadLiveLogs(silent = false) {
  if (!silent) liveLogsLoading.value = true;
  const seq = ++_liveSeq;
  try {
    const qs = new URLSearchParams();
    qs.set('limit', String(logLimit.value || 50));
    qs.set('offset', String(logOffset.value || 0));
    if (filters.value.channelId) qs.set('channelId', filters.value.channelId);
    if (filters.value.statusGroup) qs.set('statusGroup', filters.value.statusGroup);
    if (filters.value.stickyHit === '1' || filters.value.stickyHit === '0') qs.set('stickyHit', filters.value.stickyHit);
    if (filters.value.onlyErrors) qs.set('onlyErrors', '1');
    if (filters.value.onlyFailover) qs.set('onlyFailover', '1');
    if (hideBlocked429Preview.value) qs.set('excludeBlocked429', '1');
    if (filters.value.q.trim()) qs.set('q', filters.value.q.trim());
    const res = await rt().apiFetch(`/api/logs?${qs.toString()}`);
    if (seq !== _liveSeq) return;
    liveLogs.value = Array.isArray(res?.items) ? res.items : [];
    liveLogsTotal.value = Number(res?.total ?? liveLogs.value.length);
    if (Array.isArray(res?.inFlightRequests)) inFlightList.value = res.inFlightRequests;
    liveLastUpdatedAt.value = Date.now();
  } catch (err) {
    if (!silent) emit('notify', err?.message || '刷新实时流水失败', 'error');
  } finally {
    if (!silent && seq === _liveSeq) liveLogsLoading.value = false;
  }
}

function resetLogQuery() {
  logOffset.value = 0;
  loadLiveLogs(false);
}

function onSearchInput(val) {
  filters.value.q = val;
  if (searchDebounce) clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    logOffset.value = 0;
    loadLiveLogs(false);
  }, 280);
}

function clearAllFilters() {
  filters.value = { channelId: '', statusGroup: '', stickyHit: '', onlyErrors: false, onlyFailover: false, q: '' };
  logOffset.value = 0;
  loadLiveLogs(false);
}

function setQuickFilter(mode) {
  if (mode === 'all') {
    filters.value.statusGroup = '';
    filters.value.onlyErrors = false;
    filters.value.onlyFailover = false;
    filters.value.stickyHit = '';
  } else if (mode === '2xx' || mode === '4xx' || mode === '5xx') {
    filters.value.statusGroup = filters.value.statusGroup === mode ? '' : mode;
    if (filters.value.statusGroup === '2xx') filters.value.onlyErrors = false;
  } else if (mode === 'errors') {
    filters.value.onlyErrors = !filters.value.onlyErrors;
    if (filters.value.onlyErrors && filters.value.statusGroup === '2xx') filters.value.statusGroup = '';
  } else if (mode === 'failover') {
    filters.value.onlyFailover = !filters.value.onlyFailover;
  } else if (mode === 'sticky') {
    filters.value.stickyHit = filters.value.stickyHit === '1' ? '' : '1';
  }
  logOffset.value = 0;
  loadLiveLogs(false);
}

function changeLogLimit(n) {
  const v = Math.min(200, Math.max(10, Number(n) || 50));
  logLimit.value = v;
  logOffset.value = 0;
  loadLiveLogs(false);
}

function goFirstLogPage() {
  if (logOffset.value === 0) return;
  logOffset.value = 0;
  loadLiveLogs(false);
}

function pageLogs(delta) {
  const lim = Math.max(1, logLimit.value || 50);
  const nextOff = Math.max(0, logOffset.value + delta * lim);
  const total = Number(logTotalCount.value || 0);
  if (delta > 0 && nextOff >= total) return;
  logOffset.value = nextOff;
  loadLiveLogs(false);
}

async function refreshInFlight() {
  try {
    const res = await rt().apiFetch('/api/global/in-flight');
    inFlightList.value = res.inFlightRequests || [];
    emit('notify', `已刷新在途请求（当前 ${inFlightList.value.length} 个）`);
  } catch (err) {
    emit('notify', err?.message || '刷新失败', 'error');
  }
}

async function abortInFlight(id) {
  try {
    await rt().apiFetch(`/api/global/in-flight/${encodeURIComponent(id)}/abort`, { method: 'POST', body: '{}' });
    emit('notify', `已强制中止在途请求 ${id}`);
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '中止失败', 'error');
  }
}

async function syncAllQuotas() {
  if (syncingQuotas.value) return;
  syncingQuotas.value = true;
  try {
    const res = await rt().apiFetch('/api/global/refresh-quotas', {
      method: 'POST',
      body: '{}',
      timeoutMs: 90000,
    });
    emit('notify', `全站官方积分同步完成：成功 ${res.refreshed} / ${res.totalTargets} 个账号${(res.failed ?? res.totalFailed) ? `（失败 ${res.failed ?? res.totalFailed} 个）` : ''}`);
    await loadOverview();
    emit('refresh-sidebar');
  } catch (err) {
    emit('notify', err?.message || '同步官方积分失败', 'error');
  } finally {
    syncingQuotas.value = false;
  }
}

async function runAllCheckins() {
  if (runningCheckins.value) return;
  runningCheckins.value = true;
  try {
    const res = await rt().apiFetch('/api/global/run-checkins', {
      method: 'POST',
      body: JSON.stringify({ onlyPending: true }),
      timeoutMs: 90000,
    });
    let capOut = null;
    if (Array.isArray(res?.captchaPending) && res.captchaPending.length > 0 && typeof rt().resolveCheckinCaptchas === 'function') {
      capOut = await rt().resolveCheckinCaptchas(res.captchaPending, {
        notify: (m, l) => emit('notify', m, l),
      });
    }
    emit('notify', checkinOutcome(res, capOut), (Number(res?.totalFailed || 0) + Number(capOut?.failed || 0)) > 0 ? 'warn' : 'success');
    await loadOverview(true);
    emit('refresh-sidebar');
  } catch (err) {
    emit('notify', err?.message || '全站补签失败', 'error');
  } finally {
    runningCheckins.value = false;
  }
}

async function runChannelCheckinNow(ch) {
  if (!ch || checkingChannelId.value || runningCheckins.value) return;
  checkingChannelId.value = ch.channelId;
  try {
    const res = await rt().apiFetch('/api/global/run-checkins', {
      method: 'POST',
      body: JSON.stringify({ channelIds: [ch.channelId], onlyPending: true }),
      timeoutMs: 90000,
    });
    let capOut = null;
    if (Array.isArray(res?.captchaPending) && res.captchaPending.length > 0 && typeof rt().resolveCheckinCaptchas === 'function') {
      capOut = await rt().resolveCheckinCaptchas(res.captchaPending, {
        notify: (m, l) => emit('notify', m, l),
      });
    }
    emit('notify', `[${ch.name}] ${checkinOutcome(res, capOut)}`, (Number(res?.totalFailed || 0) + Number(capOut?.failed || 0)) > 0 ? 'warn' : 'success');
    await loadOverview(true);
    emit('refresh-sidebar');
  } catch (err) {
    emit('notify', `[${ch.name}] 签到失败：${err?.message || err}`, 'error');
  } finally {
    checkingChannelId.value = '';
  }
}

async function toggleChannelAutoCheckin(ch) {
  if (!ch || togglingAutoCid.value) return;
  togglingAutoCid.value = ch.channelId;
  try {
    const nextEnabled = !ch.autoCheckinEnabled;
    const payload = {
      autoCheckinEnabled: nextEnabled,
      ...(ch.hasClaimSuite ? { autoClaimEnabled: nextEnabled } : {}),
    };
    await rt().apiFetch(`/api/channels/${ch.channelId}/config`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    emit('notify', `[${ch.name}] 已${nextEnabled ? '开启' : '关闭'}定时自动签到 (${ch.checkinCron})`);
    await loadOverview(true);
  } catch (err) {
    emit('notify', err?.message || '切换定时签到失败', 'error');
  } finally {
    togglingAutoCid.value = '';
  }
}

async function copyDetailText(text, label) {
  if (!text) return;
  const ok = await rt().copyToClipboard(String(text));
  emit('notify', ok ? `已复制${label}` : '复制失败', ok ? 'success' : 'error');
}

async function openDetailRow(row) {
  if (!row) return;
  detailTab.value = 'overview';
  const needFetch = Boolean(row.has_debug && !row.debug_req_json && !row.debug_res_json);
  detailRow.value = { ...row, _loadingDebug: needFetch };
  if (!needFetch) return;
  try {
    const res = await rt().apiFetch(`/api/logs/${encodeURIComponent(row.id)}`);
    if (res?.log && detailRow.value && detailRow.value.id === row.id) {
      detailRow.value = { ...row, ...res.log, _loadingDebug: false };
    }
  } catch {
    if (detailRow.value && detailRow.value.id === row.id) {
      detailRow.value = { ...detailRow.value, _loadingDebug: false };
    }
  }
}

async function copyCurlReplay(row) {
  if (!row) return;
  let debugReqJson = row.debug_req_json;
  if (!debugReqJson && row.has_debug) {
    try {
      const res = await rt().apiFetch(`/api/logs/${encodeURIComponent(row.id)}`);
      if (res?.log?.debug_req_json) debugReqJson = res.log.debug_req_json;
    } catch {}
  }
  let bodyObj = { model: row.model, stream: false, messages: [{ role: 'user', content: 'Hello' }] };
  let subPath = '/v1/chat/completions';
  let protoTag = 'openai';
  try {
    const parsed = debugReqJson ? JSON.parse(debugReqJson) : null;
    const inb = parsed?.inbound?.body || parsed?.inbound || parsed?.upstream?.body;
    if (inb && typeof inb === 'object') {
      bodyObj = { ...inb, model: row.model };
    }
    const rawUrl = String(parsed?.inbound?.url || '');
    const rawProto = String(parsed?.inbound?.protocol || '').toLowerCase();
    if (rawUrl.includes('/images/edits')) { subPath = '/v1/images/edits'; protoTag = 'images'; }
    else if (rawUrl.includes('/images/variations')) { subPath = '/v1/images/variations'; protoTag = 'images'; }
    else if (rawUrl.includes('/images/generations') || (!bodyObj.messages && !bodyObj.input && bodyObj.prompt)) { subPath = '/v1/images/generations'; protoTag = 'images'; }
    else if (rawUrl.includes('/audio/speech')) { subPath = '/v1/audio/speech'; protoTag = 'audio'; }
    else if (rawUrl.includes('/audio/transcriptions')) { subPath = '/v1/audio/transcriptions'; protoTag = 'audio'; }
    else if (rawUrl.includes('/audio/translations')) { subPath = '/v1/audio/translations'; protoTag = 'audio'; }
    else if (rawUrl.includes('/embeddings')) { subPath = '/v1/embeddings'; protoTag = 'embeddings'; }
    else if (rawUrl.includes('/moderations')) { subPath = '/v1/moderations'; protoTag = 'moderations'; }
    else if (rawUrl.includes('/rerank')) { subPath = '/v1/rerank'; protoTag = 'rerank'; }
    else if (rawUrl.includes('/videos/generations')) { subPath = '/v1/videos/generations'; protoTag = 'videos'; }
    else if (rawUrl.includes('/videos')) { subPath = '/v1/videos'; protoTag = 'videos'; }
    else if (rawUrl.includes('/files')) { subPath = '/v1/files'; protoTag = 'files'; }
    else if (rawProto === 'anthropic' || rawUrl.includes('/v1/messages')) { subPath = '/v1/messages'; protoTag = 'anthropic'; }
    else if (rawProto === 'responses' || rawUrl.includes('/v1/responses') || bodyObj.input !== undefined) { subPath = '/v1/responses'; protoTag = 'responses'; }
  } catch {}
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const ep = row.route_source === 'channel' ? `${origin}/${row.channel_id}${subPath}` : `${origin}${subPath}`;
  const authHdr = protoTag === 'anthropic'
    ? '  -H "x-api-key: YOUR_API_KEY" \\\n  -H "anthropic-version: 2023-06-01"'
    : '  -H "Authorization: Bearer YOUR_API_KEY"';
  const cmd = `curl -X POST "${ep}" \\\n  -H "Content-Type: application/json" \\\n${authHdr} \\\n  -d '${JSON.stringify(bodyObj).replace(/'/g, "'\\''")}'`;
  const ok = await rt().copyToClipboard(cmd);
  emit('notify', ok ? '已复制脱敏 cURL 重现命令' : '复制失败', ok ? 'success' : 'error');
}

async function saveInlineSettings(isRetryPanel) {
  if (savingSettings.value) return;
  if (!settingsDirty.value) { emit('notify', '无未保存修改，无需保存'); return; }
  savingSettings.value = true;
  try {
    const payload = {
      ...inlineSettings.value,
      ...(isRetryPanel
        ? (clearRetryOverridesOnSave.value ? { applyRetriesOverride: 'clear', applyRetriesToRoutes: true } : {})
        : { syncChannelSticky: syncStickyToChannels.value }),
    };
    const res = await rt().apiFetch('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    if (res?.settings) {
      _syncingSettings = true;
      inlineSettings.value = { ...inlineSettings.value, ...res.settings };
      settingsDirty.value = false;
      nextTick(() => { _syncingSettings = false; });
    }
    emit('notify', isRetryPanel ? '重试、超时与冷却配置已保存并即时生效' : '会话粘性与 Prompt Cache 配置已保存');
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '保存配置失败', 'error');
  } finally {
    savingSettings.value = false;
  }
}

async function evictSticky(stickyKey) {
  try {
    await rt().apiFetch(`/api/global-router/sticky?stickyKey=${encodeURIComponent(stickyKey)}`, { method: 'DELETE' });
    emit('notify', '已驱逐该条粘性会话绑定');
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '驱逐粘性会话失败', 'error');
  }
}

const cacheStats = computed(() => data.value?.cacheStats || { size: 0, hits: 0, misses: 0, stores: 0, hitRate: 0 });

async function clearAllSticky() {
  if (!cphConfirmDanger('确定清空全部活跃粘性会话吗？进行中的会话将重新选号。')) return;
  try {
    const res = await rt().apiFetch('/api/global-router/sticky', { method: 'DELETE' });
    emit('notify', `已清空 ${res.cleared} 条活跃粘性会话`);
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '清空失败', 'error');
  }
}

async function clearResponseCache() {
  if (!cphConfirmDanger('确定清空全部网关响应缓存吗？')) return;
  try {
    const res = await rt().apiFetch('/api/global/cache', { method: 'DELETE' });
    emit('notify', `已清空 ${res.cleared || 0} 条网关响应缓存`);
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '清空缓存失败', 'error');
  }
}

async function clearCooldown(accountId, model) {
  try {
    const body = accountId ? { accountId, ...(model ? { model } : {}) } : {};
    const res = await rt().apiFetch('/api/global/cooldowns/clear', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    emit('notify', `已解除冷却 ${res.cleared} 条记录`);
    await loadOverview();
  } catch (err) {
    emit('notify', err?.message || '解除冷却失败', 'error');
  }
}

function exportLogs(fmt) {
  const rows = logRows.value;
  if (!rows.length) {
    emit('notify', '当前页无日志可导出');
    return;
  }
  let text = '';
  let mime = 'application/json;charset=utf-8';
  if (fmt === 'json') {
    text = JSON.stringify(rows, null, 2);
  } else {
    mime = 'text/csv;charset=utf-8';
    const keySet = new Set();
    for (const r of rows) {
      if (r && typeof r === 'object') {
        for (const k of Object.keys(r)) keySet.add(k);
      }
    }
    const keys = Array.from(keySet);
    const escCsvCell = (val) => {
      let s = val == null ? '' : (typeof val === 'object' ? JSON.stringify(val) : String(val));
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return `"${s.replace(/"/g, '""')}"`;
    };
    text = '\uFEFF' + [keys.map(escCsvCell).join(','), ...rows.map((r) => keys.map((k) => escCsvCell(r?.[k])).join(','))].join('\n');
  }
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `global-requests-${Date.now()}.${fmt}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function deduplicateLogs() {
  if (!cphConfirmDanger('确定合并并删除突发 429 排队产生的冗余流水吗？被删除的流水无法恢复。')) return;
  try {
    const res = await rt().apiFetch('/api/logs/deduplicate', { method: 'POST', body: JSON.stringify({ windowMs: 30000 }) });
    emit('notify', res?.deletedRows > 0 ? `已合并 ${res.groupsMerged} 组突发 429 排队日志，清理 ${res.deletedRows} 条冗余记录` : '当前日志已很干净，无需合并');
    logOffset.value = 0;
    await Promise.all([loadLiveLogs(false), loadOverview(true)]);
  } catch (err) {
    emit('notify', err?.message || '日志去重失败', 'error');
  }
}

async function clearLogs() {
  const scopeDesc = filters.value.channelId ? `专区 [${filters.value.channelId}] 的` : '全站全部专区的';
  if (!cphConfirmDanger(`确定清空${scopeDesc}请求流水吗？清空后统计与审计记录将一并消失。`)) return;
  try {
    const qs = filters.value.channelId ? `?channelId=${encodeURIComponent(filters.value.channelId)}&type=requests` : '?type=requests';
    const res = await rt().apiFetch(`/api/logs${qs}`, { method: 'DELETE' });
    emit('notify', `已清理请求流水 ${res.deletedRequests} 条`);
    logOffset.value = 0;
    await Promise.all([loadLiveLogs(false), loadOverview(true)]);
  } catch (err) {
    emit('notify', err?.message || '清理失败', 'error');
  }
}

function syncLiveTimer() {
  if (liveTimer) {
    clearInterval(liveTimer);
    liveTimer = null;
  }
  if (activeTab.value === 'live' && liveStreaming.value) {
    liveTimer = setInterval(() => {
      if (detailRow.value) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (logOffset.value > 0) return;
      loadLiveLogs(true);
    }, 3000);
  }
}

watch(activeTab, async (tab) => {
  syncLiveTimer();
  if (tab === 'live') {
    loadLiveLogs(false);
  }
  await nextTick();
  renderCharts();
});
watch(liveStreaming, () => {
  syncLiveTimer();
  if (liveStreaming.value && activeTab.value === 'live') loadLiveLogs(true);
});
watch([selectedPeriod, analyticsChannelId], () => {
  loadOverview(true);
});
watch([intradayMode, historyGranularity], async () => {
  if (activeTab.value === 'summary') {
    await nextTick();
    renderCharts();
  }
});
watch(creditChartMode, async () => {
  if (activeTab.value === 'credits') {
    await nextTick();
    renderCharts();
  }
});
watch(autoRefreshSec, (secs) => {
  if (autoTimer) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
  const n = Number(secs || 0);
  if (n > 0) {
    autoTimer = setInterval(() => loadOverview(true), n * 1000);
  }
});

const onHashChange = () => {
  if (typeof window === 'undefined') return;
  const h = window.location.hash;
  if (!h || h === '#' || h === '#overview' || h.startsWith('#overview/')) {
    const next = parseHashFromUrl();
    if (activeTab.value !== next) activeTab.value = next;
  }
};

onMounted(() => {
  window.addEventListener('resize', resizeCharts);
  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('popstate', onHashChange);
  secTimer = setInterval(() => {
    if (activeTab.value === 'live' || inFlightList.value.length > 0) nowTick.value = Date.now();
  }, 1000);
  loadOverview().then(() => {
    if (activeTab.value === 'live') {
      syncLiveTimer();
      loadLiveLogs(true);
    }
  });
});

onUnmounted(() => {
  window.removeEventListener('resize', resizeCharts);
  window.removeEventListener('hashchange', onHashChange);
  window.removeEventListener('popstate', onHashChange);
  if (secTimer) clearInterval(secTimer);
  if (autoTimer) clearInterval(autoTimer);
  if (liveTimer) clearInterval(liveTimer);
  if (searchDebounce) clearTimeout(searchDebounce);
  disposeCharts();
});

const __returned__ = { podVis, visibleChannels, podVisItems, hideBlocked429Preview, deduplicateLogs, logLimit, liveLogs, liveLogsTotal, liveLogsLoading, liveStreaming, liveLastUpdatedAt, detailTab, hasActiveLogFilters, logTotalCount, logTotalPages, logCurrentPage, liveStats, fmtShortTime, fmtShortDate, fmtCompactTok, fmtMs, fmtStrategy, loadLiveLogs, onSearchInput, clearAllFilters, setQuickFilter, changeLogLimit, goFirstLogPage, copyDetailText, CreditTokenRatioTab, selectedPeriod, analyticsChannelId, intradayMode, historyGranularity, rankingTab, channelTableScope, periodsInfo, pMeta, pToday, pYesterday, pWeek, pLast7d, pPrev7d, pMonth, pPrevMonth, pPrevMonthSame, scopedOv, fmtTok, deltaBadge, monthDailyAvgTokens, monthProjectedTokens, PERIOD_LABELS, activePeriodLabel, setGlobalPeriod, effectiveChannelScope, getChannelMetrics, sortedPeriodChannels, maxRankModelTok, maxRankKeyTok, maxRankChTok, srv, runningProactive, copiedHomeEp, fmtBytes, fmtDuration, fmtRelTime, usageTone, goHash, copyHomeV1, triggerProactiveRefresh, sortedChannels, recentPreview, podActiveCount, capiTotalCount, VALID_TABS, LOG_LIMIT, CphIcon, emit, parseHashTab, activeTab, data, loading, errorMsg, syncingQuotas, savingSettings, settingsDirty, syncStickyToChannels, clearRetryOverridesOnSave, detailRow, openDetailRow, inFlightList, logOffset, nowTick, filters, inlineSettings, trendEl, dailyEl, cacheChartEl, creditChartEl, creditChartMode, creditChannelFilter, creditSort, filteredAccountList, automationChannels, autoRefreshSec, runningCheckins, checkingChannelId, togglingAutoCid, runAllCheckins, runChannelCheckinNow, toggleChannelAutoCheckin, copyCurlReplay, get trendChart() { return trendChart }, set trendChart(v) { trendChart = v }, get dailyChart() { return dailyChart }, set dailyChart(v) { dailyChart = v }, get cacheChart() { return cacheChart }, set cacheChart(v) { cacheChart = v }, get secTimer() { return secTimer }, set secTimer(v) { secTimer = v }, rt, fmtNum, brand, expiryInfo, rowTps, fmtDebug, pct, fmtCredits, fmtTime, parseTrace, ov, channelsCount, stickyList, cooldownList, modelList, accountList, apiKeyList, logRows, failoverInfo, globalRetryNum, SUB_TABS, switchTab, disposeCharts, resizeCharts, CHART_TOOLTIP_STYLE, renderCharts, loadOverview, resetLogQuery, pageLogs, refreshInFlight, abortInFlight, syncAllQuotas, saveInlineSettings, cacheStats, evictSticky, clearAllSticky, clearResponseCache, clearCooldown, exportLogs, clearLogs, onHashChange, ref, computed, watch, onMounted, onUnmounted, nextTick }
Object.defineProperty(__returned__, '__isScriptSetup', { enumerable: false, value: true })
return __returned__
}

}
const _hoisted_1 = { style: {"--pod-accent":"#6d28d9","--pod-tint":"#f5f3ff"} }
const _hoisted_2 = {
  class: "page-header"
}
const _hoisted_3 = { class: "page-header-inner" }
const _hoisted_4 = { class: "page-header-top" }
const _hoisted_5 = { class: "page-identity" }
const _hoisted_6 = {
  class: "ch-badge lg",
  style: {"background":"#ede9fe","color":"#6d28d9","border-color":"#ddd6fe"}
}
const _hoisted_7 = { style: {"min-width":"0","flex":"1"} }
const _hoisted_8 = { class: "page-title-row" }
const _hoisted_9 = { class: "pill purple" }
const _hoisted_10 = {
  class: "header-actions",
  style: {"gap":"8px","display":"flex","flex-wrap":"wrap"}
}
const _hoisted_11 = ["disabled"]
const _hoisted_12 = ["disabled"]
const _hoisted_13 = {
  class: "tabs-bar"
}
const _hoisted_14 = ["onClick"]
const _hoisted_15 = {
  key: 0,
  class: "tab-count tabular"
}
const _hoisted_16 = {
  key: 0,
  class: "workspace-body"
}
const _hoisted_17 = {
  class: "panel",
  style: {"padding":"36px","text-align":"center"}
}
const _hoisted_18 = {
  key: 0,
  class: "text-muted",
  style: {"display":"flex","align-items":"center","justify-content":"center","gap":"10px"}
}
const _hoisted_19 = { key: 1 }
const _hoisted_20 = {
  class: "text-rose",
  style: {"margin-bottom":"10px"}
}
const _hoisted_21 = {
  key: 1,
  class: "workspace-body"
}
const _hoisted_22 = { key: 0 }
const _hoisted_23 = { class: "kpi-grid" }
const _hoisted_24 = { class: "kpi-card" }
const _hoisted_25 = { class: "kpi-value" }
const _hoisted_26 = {
  class: "pill green",
  style: {"margin-left":"8px","font-size":"12px"}
}
const _hoisted_27 = {
  key: 0,
  class: "text-muted tabular",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_28 = { class: "kpi-card" }
const _hoisted_29 = { class: "kpi-value text-accent" }
const _hoisted_30 = {
  class: "pill green",
  style: {"margin-left":"8px","font-size":"12px"}
}
const _hoisted_31 = {
  class: "text-muted tabular",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_32 = { class: "kpi-card" }
const _hoisted_33 = { class: "kpi-value text-emerald" }
const _hoisted_34 = {
  class: "kpi-sub",
  style: {"margin-left":"6px"}
}
const _hoisted_35 = {
  class: "text-muted tabular",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_36 = { class: "kpi-card" }
const _hoisted_37 = { class: "kpi-value text-amber" }
const _hoisted_38 = {
  class: "pill blue",
  style: {"margin-left":"8px","font-size":"12px"}
}
const _hoisted_39 = {
  class: "text-muted tabular",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_40 = {
  class: "grid-2",
  style: {"margin-bottom":"16px"}
}
const _hoisted_41 = {
  class: "panel",
  style: {"margin-bottom":"0"}
}
const _hoisted_42 = { class: "panel-body" }
const _hoisted_43 = {
  ref: "trendEl",
  style: {"height":"208px","width":"100%"}
}
const _hoisted_44 = {
  class: "panel",
  style: {"margin-bottom":"0"}
}
const _hoisted_45 = { class: "panel-body" }
const _hoisted_46 = {
  ref: "dailyEl",
  style: {"height":"208px","width":"100%"}
}
const _hoisted_47 = { class: "panel" }
const _hoisted_48 = { class: "panel-header" }
const _hoisted_49 = { class: "panel-title" }
const _hoisted_50 = { class: "table-wrap" }
const _hoisted_51 = ["onClick"]
const _hoisted_52 = { style: {"color":"var(--ink)"} }
const _hoisted_53 = { class: "tabular" }
const _hoisted_54 = {
  class: "text-muted",
  style: {"font-size":"11px"}
}
const _hoisted_55 = {
  class: "tabular",
  style: {"font-size":"12px"}
}
const _hoisted_56 = { class: "pill" }
const _hoisted_57 = {
  class: "pill blue",
  style: {"margin-left":"4px"}
}
const _hoisted_58 = {
  class: "pill",
  style: {"margin-left":"4px"}
}
const _hoisted_59 = { class: "tabular" }
const _hoisted_60 = {
  key: 0,
  class: "text-emerald"
}
const _hoisted_61 = {
  key: 1,
  class: "text-muted"
}
const _hoisted_62 = {
  key: 2,
  class: "text-amber",
  style: {"font-size":"11px"}
}
const _hoisted_63 = { class: "tabular" }
const _hoisted_64 = {
  class: "text-muted",
  style: {"font-size":"12px"}
}
const _hoisted_65 = {
  key: 0,
  class: "text-muted",
  style: {"font-size":"11px"}
}
const _hoisted_66 = { class: "tabular" }
const _hoisted_67 = {
  key: 0,
  class: "text-emerald",
  style: {"font-size":"11px"}
}
const _hoisted_68 = { class: "tabular mono" }
const _hoisted_69 = { class: "kpi-grid" }
const _hoisted_70 = { class: "kpi-card" }
const _hoisted_71 = { class: "kpi-value text-emerald tabular" }
const _hoisted_72 = {
  class: "text-muted tabular",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_73 = { class: "kpi-card" }
const _hoisted_74 = { class: "kpi-value text-accent tabular" }
const _hoisted_75 = {
  class: "text-muted tabular",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_76 = { class: "kpi-card" }
const _hoisted_77 = { class: "kpi-value text-amber tabular" }
const _hoisted_78 = { class: "kpi-card" }
const _hoisted_79 = { class: "kpi-value tabular" }
const _hoisted_80 = { class: "panel" }
const _hoisted_81 = { class: "panel-header" }
const _hoisted_82 = { class: "panel-title" }
const _hoisted_83 = ["disabled"]
const _hoisted_84 = { class: "table-wrap" }
const _hoisted_85 = { key: 0 }
const _hoisted_86 = { style: {"margin-left":"6px","color":"var(--ink)"} }
const _hoisted_87 = {
  key: 0,
  class: "pill blue",
  style: {"margin-left":"4px"}
}
const _hoisted_88 = { class: "tabular mono" }
const _hoisted_89 = {
  key: 0,
  class: "pill green"
}
const _hoisted_90 = {
  key: 1,
  class: "text-emerald"
}
const _hoisted_91 = {
  key: 2,
  class: "text-muted"
}
const _hoisted_92 = {
  key: 3,
  class: "text-muted",
  style: {"font-size":"11px"}
}
const _hoisted_93 = {
  key: 4,
  class: "text-muted",
  style: {"font-size":"11px"}
}
const _hoisted_94 = {
  class: "tabular",
  style: {"font-size":"12px"}
}
const _hoisted_95 = {
  key: 0,
  class: "text-amber"
}
const _hoisted_96 = { class: "tabular" }
const _hoisted_97 = {
  class: "text-muted",
  style: {"font-size":"11px"}
}
const _hoisted_98 = { class: "tabular mono" }
const _hoisted_99 = { class: "text-accent" }
const _hoisted_100 = { class: "text-muted" }
const _hoisted_101 = {
  class: "tabular text-muted",
  style: {"font-size":"11px"}
}
const _hoisted_102 = { class: "grid-2" }
const _hoisted_103 = {
  class: "panel",
  style: {"margin-bottom":"0"}
}
const _hoisted_104 = { class: "panel-header" }
const _hoisted_105 = { class: "panel-title" }
const _hoisted_106 = { class: "table-wrap" }
const _hoisted_107 = { key: 0 }
const _hoisted_108 = {
  class: "mono",
  style: {"font-weight":"700","color":"var(--ink)","font-size":"12.5px"}
}
const _hoisted_109 = {
  class: "pill",
  style: {"font-size":"10.5px","margin-top":"2px"}
}
const _hoisted_110 = { class: "mono tabular" }
const _hoisted_111 = {
  key: 0,
  class: "pill green"
}
const _hoisted_112 = {
  key: 1,
  class: "text-muted"
}
const _hoisted_113 = { class: "tabular" }
const _hoisted_114 = {
  class: "tabular mono",
  style: {"font-size":"11.5px"}
}
const _hoisted_115 = { class: "tabular mono" }
const _hoisted_116 = {
  class: "panel",
  style: {"margin-bottom":"0"}
}
const _hoisted_117 = { class: "panel-header" }
const _hoisted_118 = { class: "panel-title" }
const _hoisted_119 = { class: "table-wrap" }
const _hoisted_120 = { key: 0 }
const _hoisted_121 = { class: "tabular" }
const _hoisted_122 = { class: "text-muted" }
const _hoisted_123 = { class: "tabular text-emerald" }
const _hoisted_124 = { class: "tabular mono" }
const _hoisted_125 = { class: "tabular mono" }
const _hoisted_126 = { class: "kpi-grid" }
const _hoisted_127 = { class: "kpi-card" }
const _hoisted_128 = { class: "kpi-value text-emerald tabular" }
const _hoisted_129 = {
  class: "text-muted tabular",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_130 = { class: "kpi-card" }
const _hoisted_131 = { class: "kpi-value text-accent tabular" }
const _hoisted_132 = {
  class: "text-muted tabular",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_133 = { class: "kpi-card" }
const _hoisted_134 = { class: "kpi-value text-amber tabular" }
const _hoisted_135 = {
  class: "text-muted tabular",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_136 = { class: "kpi-card" }
const _hoisted_137 = { class: "kpi-value tabular" }
const _hoisted_138 = {
  class: "text-muted",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_139 = { class: "panel" }
const _hoisted_140 = { class: "panel-body" }
const _hoisted_141 = {
  ref: "cacheChartEl",
  style: {"height":"245px","width":"100%"}
}
const _hoisted_142 = { class: "panel" }
const _hoisted_143 = { class: "panel-header" }
const _hoisted_144 = ["disabled"]
const _hoisted_145 = { class: "panel-body" }
const _hoisted_146 = {
  class: "sub-card",
  style: {"margin-bottom":"12px","display":"flex","justify-content":"space-between","align-items":"center","gap":"12px","flex-wrap":"wrap"}
}
const _hoisted_147 = {
  class: "row",
  style: {"cursor":"pointer","font-weight":"600"}
}
const _hoisted_148 = { class: "grid-3" }
const _hoisted_149 = { class: "field" }
const _hoisted_150 = { class: "field" }
const _hoisted_151 = { class: "field" }
const _hoisted_152 = {
  class: "row",
  style: {"gap":"18px","flex-wrap":"wrap","margin-top":"4px"}
}
const _hoisted_153 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"13px"}
}
const _hoisted_154 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"13px"}
}
const _hoisted_155 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"13px"}
}
const _hoisted_156 = { class: "panel" }
const _hoisted_157 = { class: "panel-header" }
const _hoisted_158 = { class: "panel-title" }
const _hoisted_159 = ["disabled"]
const _hoisted_160 = { class: "table-wrap" }
const _hoisted_161 = { key: 0 }
const _hoisted_162 = ["title"]
const _hoisted_163 = { class: "pill blue" }
const _hoisted_164 = { style: {"margin-left":"6px","color":"var(--ink)"} }
const _hoisted_165 = {
  class: "mono",
  style: {"font-size":"12px"}
}
const _hoisted_166 = {
  class: "tabular mono",
  style: {"font-size":"12px"}
}
const _hoisted_167 = {
  key: 0,
  class: "text-emerald",
  style: {"margin-left":"6px"}
}
const _hoisted_168 = { class: "tabular" }
const _hoisted_169 = ["onClick"]
const _hoisted_170 = { class: "panel" }
const _hoisted_171 = { class: "panel-header" }
const _hoisted_172 = { class: "panel-title" }
const _hoisted_173 = { class: "table-wrap" }
const _hoisted_174 = { class: "mono" }
const _hoisted_175 = {
  class: "pill",
  style: {"margin-left":"6px","font-size":"10.5px"}
}
const _hoisted_176 = { class: "tabular mono" }
const _hoisted_177 = { class: "tabular mono text-emerald" }
const _hoisted_178 = { class: "tabular" }
const _hoisted_179 = { class: "text-emerald" }
const _hoisted_180 = { class: "tabular" }
const _hoisted_181 = { class: "kpi-grid" }
const _hoisted_182 = { class: "kpi-card" }
const _hoisted_183 = { class: "kpi-value tabular" }
const _hoisted_184 = { class: "kpi-card" }
const _hoisted_185 = { class: "kpi-value text-emerald tabular" }
const _hoisted_186 = {
  class: "kpi-sub",
  style: {"margin-left":"6px"}
}
const _hoisted_187 = { class: "kpi-card" }
const _hoisted_188 = { class: "kpi-value text-amber tabular" }
const _hoisted_189 = { class: "kpi-card" }
const _hoisted_190 = { class: "kpi-value text-rose tabular" }
const _hoisted_191 = {
  class: "text-muted",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_192 = { class: "panel" }
const _hoisted_193 = { class: "panel-header" }
const _hoisted_194 = ["disabled"]
const _hoisted_195 = { class: "panel-body" }
const _hoisted_196 = { class: "grid-3" }
const _hoisted_197 = { class: "field" }
const _hoisted_198 = { class: "field" }
const _hoisted_199 = {
  class: "field",
  style: {"display":"flex","flex-direction":"column","justify-content":"flex-end","gap":"6px","padding-bottom":"4px"}
}
const _hoisted_200 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"13px","margin":"0"}
}
const _hoisted_201 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"13px","margin":"0"}
}
const _hoisted_202 = { class: "field" }
const _hoisted_203 = { class: "field" }
const _hoisted_204 = { class: "field" }
const _hoisted_205 = { class: "field" }
const _hoisted_206 = { class: "field" }
const _hoisted_207 = { class: "field" }
const _hoisted_208 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"13px","color":"var(--ink-secondary)","margin-top":"4px"}
}
const _hoisted_209 = { class: "panel" }
const _hoisted_210 = { class: "panel-header" }
const _hoisted_211 = { class: "panel-title" }
const _hoisted_212 = ["disabled"]
const _hoisted_213 = { class: "table-wrap" }
const _hoisted_214 = { key: 0 }
const _hoisted_215 = { class: "pill blue" }
const _hoisted_216 = { style: {"margin-left":"6px"} }
const _hoisted_217 = {
  class: "mono",
  style: {"font-size":"12px"}
}
const _hoisted_218 = { class: "tabular" }
const _hoisted_219 = { class: "pill amber" }
const _hoisted_220 = { class: "tabular text-rose" }
const _hoisted_221 = ["title"]
const _hoisted_222 = ["onClick"]
const _hoisted_223 = { class: "grid-2" }
const _hoisted_224 = {
  class: "panel",
  style: {"margin-bottom":"0"}
}
const _hoisted_225 = { class: "panel-header" }
const _hoisted_226 = { class: "panel-title" }
const _hoisted_227 = { class: "table-wrap" }
const _hoisted_228 = { key: 0 }
const _hoisted_229 = { class: "pill red" }
const _hoisted_230 = {
  class: "pill",
  style: {"margin-left":"4px"}
}
const _hoisted_231 = {
  class: "mono",
  style: {"font-size":"12px"}
}
const _hoisted_232 = { class: "tabular" }
const _hoisted_233 = ["title"]
const _hoisted_234 = {
  class: "panel",
  style: {"margin-bottom":"0"}
}
const _hoisted_235 = { class: "table-wrap" }
const _hoisted_236 = ["onClick"]
const _hoisted_237 = { class: "tabular" }
const _hoisted_238 = { class: "tabular" }
const _hoisted_239 = { class: "tabular" }
const _hoisted_240 = { class: "tabular" }
const _hoisted_241 = { class: "panel" }
const _hoisted_242 = { class: "panel-header" }
const _hoisted_243 = {
  class: "row",
  style: {"gap":"8px"}
}
const _hoisted_244 = {
  key: 0,
  class: "table-wrap"
}
const _hoisted_245 = {
  class: "mono",
  style: {"font-size":"11.5px"}
}
const _hoisted_246 = { class: "pill blue" }
const _hoisted_247 = { style: {"margin-left":"6px"} }
const _hoisted_248 = {
  class: "mono",
  style: {"font-size":"12px"}
}
const _hoisted_249 = {
  class: "mono text-muted",
  style: {"font-size":"11.5px"}
}
const _hoisted_250 = { class: "tabular" }
const _hoisted_251 = ["onClick"]
const _hoisted_252 = { class: "panel" }
const _hoisted_253 = {
  class: "panel-header",
  style: {"flex-wrap":"wrap","gap":"10px"}
}
const _hoisted_254 = { class: "panel-title" }
const _hoisted_255 = {
  class: "row",
  style: {"gap":"6px","flex-wrap":"wrap"}
}
const _hoisted_256 = { value: "" }
const _hoisted_257 = ["value"]
const _hoisted_258 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"12px"}
}
const _hoisted_259 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"12px"}
}
const _hoisted_260 = { class: "table-wrap" }
const _hoisted_261 = { key: 0 }
const _hoisted_262 = {
  class: "mono text-muted",
  style: {"font-size":"11.5px","white-space":"nowrap"}
}
const _hoisted_263 = { style: {"margin-left":"6px","font-weight":"600"} }
const _hoisted_264 = {
  class: "mono",
  style: {"font-size":"12px","font-weight":"600"}
}
const _hoisted_265 = {
  key: 0,
  class: "pill amber",
  style: {"margin-left":"4px"}
}
const _hoisted_266 = {
  key: 1,
  class: "pill",
  style: {"margin-left":"4px"}
}
const _hoisted_267 = {
  key: 2,
  class: "pill green",
  style: {"margin-left":"4px"}
}
const _hoisted_268 = {
  key: 3,
  class: "pill amber",
  style: {"margin-left":"4px"}
}
const _hoisted_269 = { class: "tabular" }
const _hoisted_270 = {
  key: 0,
  class: "text-muted",
  style: {"margin-left":"6px","font-size":"11px"}
}
const _hoisted_271 = { style: {"font-size":"12px","margin-left":"4px"} }
const _hoisted_272 = {
  key: 1,
  class: "pill blue",
  style: {"margin-left":"4px"}
}
const _hoisted_273 = {
  class: "tabular mono",
  style: {"font-size":"11.5px"}
}
const _hoisted_274 = {
  class: "tabular mono",
  style: {"font-size":"12px"}
}
const _hoisted_275 = { key: 0 }
const _hoisted_276 = {
  key: 1,
  class: "text-muted"
}
const _hoisted_277 = {
  class: "mono text-muted",
  style: {"font-size":"11.5px"}
}
const _hoisted_278 = ["onClick"]
const _hoisted_279 = {
  class: "row",
  style: {"justify-content":"space-between","padding":"10px 16px","border-top":"1px solid var(--border)","font-size":"12px"}
}
const _hoisted_280 = { class: "text-muted" }
const _hoisted_281 = {
  class: "row",
  style: {"gap":"6px"}
}
const _hoisted_282 = ["disabled"]
const _hoisted_283 = ["disabled"]
const _hoisted_284 = {
  class: "modal-box",
  style: {"max-width":"780px"}
}
const _hoisted_285 = { class: "modal-header" }
const _hoisted_286 = {
  class: "grid-2",
  style: {"margin-bottom":"12px"}
}
const _hoisted_287 = { class: "sub-card" }
const _hoisted_288 = { style: {"font-weight":"700","margin-top":"2px"} }
const _hoisted_289 = {
  class: "mono",
  style: {"font-size":"12px","color":"var(--muted)","margin-top":"2px"}
}
const _hoisted_290 = { class: "sub-card" }
const _hoisted_291 = {
  class: "mono",
  style: {"font-weight":"700","margin-top":"2px"}
}
const _hoisted_292 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"2px"} }
const _hoisted_293 = {
  class: "row tabular",
  style: {"margin-bottom":"14px","gap":"6px","flex-wrap":"wrap"}
}
const _hoisted_294 = {
  key: 0,
  class: "pill"
}
const _hoisted_295 = { class: "pill" }
const _hoisted_296 = {
  key: 1,
  class: "pill blue"
}
const _hoisted_297 = {
  key: 2,
  class: "pill green"
}
const _hoisted_298 = {
  key: 3,
  class: "pill amber"
}
const _hoisted_299 = { class: "pill" }
const _hoisted_300 = {
  key: 4,
  class: "pill purple mono"
}
const _hoisted_301 = {
  key: 0,
  class: "field"
}
const _hoisted_302 = {
  class: "code-block",
  style: {"max-height":"160px"}
}
const _hoisted_303 = {
  key: 1,
  class: "field"
}
const _hoisted_304 = {
  class: "code-block text-rose",
  style: {"max-height":"150px"}
}
const _hoisted_305 = {
  key: 2,
  class: "field"
}
const _hoisted_306 = {
  class: "code-block",
  style: {"max-height":"240px"}
}
const _hoisted_307 = {
  key: 3,
  class: "field"
}
const _hoisted_308 = {
  class: "code-block",
  style: {"max-height":"260px"}
}
const _hoisted_309 = {
  key: 4,
  class: "field"
}
const _hoisted_310 = { class: "trace-list" }
const _hoisted_311 = {
  class: "row",
  style: {"gap":"6px"}
}
const _hoisted_312 = { class: "pill blue" }
const _hoisted_313 = { class: "mono" }
const _hoisted_314 = {
  key: 0,
  class: "pill green"
}
const _hoisted_315 = {
  class: "mono text-muted",
  style: {"font-size":"11px","margin-top":"4px"}
}
const _hoisted_316 = {
  key: 0,
  class: "text-rose",
  style: {"font-size":"11px","margin-top":"3px"}
}
const _hoisted_317 = {
  class: "row tabular",
  style: {"flex-shrink":"0","gap":"6px"}
}
const _hoisted_318 = { class: "text-muted" }

function __render__(_ctx, _cache, $props, $setup, $data, $options) {
  return (_openBlock(), _createElementBlock("div", _hoisted_1, [
    _createElementVNode("header", _hoisted_2, [
      _createElementVNode("div", _hoisted_3, [
        _createElementVNode("div", _hoisted_4, [
          _createElementVNode("div", _hoisted_5, [
            _createElementVNode("div", _hoisted_6, [
              _createVNode($setup["CphIcon"], {
                name: "chart",
                size: 18
              })
            ]),
            _createElementVNode("div", _hoisted_7, [
              _createElementVNode("div", _hoisted_8, [
                _cache[33] || (_cache[33] = _createElementVNode("h1", { class: "page-title" }, "首页总览", -1 /* CACHED */)),
                _createElementVNode("span", _hoisted_9, "全站 " + _toDisplayString($setup.channelsCount) + " 通道汇总", 1 /* TEXT */),
                _createCommentVNode("trimmed pill")
              ]),
              _cache[35] || (_cache[35] = _createElementVNode("p", { class: "page-desc" }, " 全站运行态势、消耗趋势与实时请求流水指挥中心。 ", -1 /* CACHED */))
            ])
          ]),
          _createElementVNode("div", _hoisted_10, [
            _createElementVNode("select", {
              class: "select cph-select-inline",
              title: "自动轮询刷新全站总览与实时日志",
              value: String($setup.autoRefreshSec),
              onChange: ($event) => { $setup.autoRefreshSec = Number($event.target.value || 0); }
            }, [
              _createElementVNode("option", { value: "0" }, "自动刷新: 关"),
              _createElementVNode("option", { value: "5" }, "每 5s 自动刷新"),
              _createElementVNode("option", { value: "15" }, "每 15s 自动刷新"),
              _createElementVNode("option", { value: "30" }, "每 30s 自动刷新")
            ]),
            _createElementVNode("button", {
              type: "button",
              class: "btn sm",
              style: {"height":"32px"},
              disabled: $setup.runningCheckins,
              onClick: $setup.runAllCheckins
            }, [
              _createVNode($setup["CphIcon"], {
                name: "check",
                size: 14
              }),
              _createTextVNode(" " + _toDisplayString($setup.runningCheckins ? ' 签到领礼包中...' : ' 一键签到领礼包'), 1)
            ]),
            _createElementVNode("button", {
              type: "button",
              class: "btn sm",
              style: {"height":"32px"},
              title: "进入独立「积分与性价比」中心查看余额走势、临期配额与 Token 性价比",
              onClick: () => $setup.goHash("#credits")
            }, [
              _createVNode($setup["CphIcon"], {
                name: "gift",
                size: 14
              }),
              _createTextVNode(" 积分中心")
            ]),
            _createElementVNode("button", {
              type: "button",
              class: "btn primary sm",
              style: {"height":"32px"},
              disabled: $setup.loading,
              onClick: () => $setup.loadOverview(false)
            }, [
              _createVNode($setup["CphIcon"], {
                name: "refresh",
                size: 14
              }),
              _createTextVNode(" " + _toDisplayString($setup.loading ? ' 刷新中...' : ' 刷新总览'), 1 /* TEXT */)
            ], 8 /* PROPS */, _hoisted_12)
          ])
        ]),
        _createElementVNode("nav", _hoisted_13, [
          (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.SUB_TABS, (item) => {
            return (_openBlock(), _createElementBlock("button", {
              key: item.id,
              type: "button",
              class: _normalizeClass(['tab-btn', { active: $setup.activeTab === item.id }]),
              onClick: $event => ($setup.switchTab(item.id))
            }, [
              _createVNode($setup["CphIcon"], {
                name: item.icon,
                size: 14
              }, null, 8 /* PROPS */, ["name"]),
              _createElementVNode("span", null, _toDisplayString(item.label), 1 /* TEXT */),
              (item.badge != null)
                ? (_openBlock(), _createElementBlock("span", _hoisted_15, _toDisplayString(item.badge), 1 /* TEXT */))
                : _createCommentVNode("v-if", true)
            ], 10 /* CLASS, PROPS */, _hoisted_14))
          }), 128 /* KEYED_FRAGMENT */))
        ])
      ])
    ]),
    (!$setup.data)
      ? (_openBlock(), _createElementBlock("div", _hoisted_16, [
          _createElementVNode("section", _hoisted_17, [
            ($setup.loading)
              ? (_openBlock(), _createElementBlock("div", { class: "cph-skeleton", "aria-busy": "true", style: { padding: "22px", width: "100%" } }, [
                  _createElementVNode("div", { class: "row", style: { gap: "10px", "align-items": "center", "margin-bottom": "16px" } }, [
                    _createElementVNode("span", { class: "cph-spinner" }),
                    _createElementVNode("span", { class: "text-muted" }, "正在加载全站总览报表...")
                  ]),
                  ...[92, 79, 66, 53].map((w, i) => _createElementVNode("div", { key: "ov-sk-" + i, "aria-hidden": "true", style: { height: "14px", "border-radius": "6px", background: "var(--border)", opacity: String(0.55 - i * 0.09), width: w + "%", "margin-bottom": "10px" } }))
                ]))
              : (_openBlock(), _createElementBlock("div", _hoisted_19, [
                  _createElementVNode("div", _hoisted_20, _toDisplayString($setup.errorMsg || '暂无全站统计数据'), 1 /* TEXT */),
                  _createElementVNode("button", {
                    type: "button",
                    class: "btn sm primary",
                    onClick: () => $setup.loadOverview(false)
                  }, "重试加载")
                ]))
          ])
        ]))
      : (_openBlock(), _createElementBlock("div", _hoisted_21, [
          _createCommentVNode(" ════════════════════ TAB 1: SUMMARY ════════════════════ "),
          ($setup.activeTab === 'summary')
            ? (_openBlock(), _createElementBlock("div", _hoisted_22, [
                /* ZONE 1: Unified Slim Telemetry + Period Toolbar */
                _createElementVNode("section", { class: "cph-unified-bar" }, [
                  _createElementVNode("div", { class: "cph-unified-left" }, [
                    _createElementVNode("span", { class: "pill green tabular" }, "● 网关在线" + ($setup.srv ? " · " + _toDisplayString($setup.fmtDuration($setup.srv.processUptimeSec)) : ""), 1),
                    ($setup.srv)
                      ? _createElementVNode("span", { class: "mono cph-hide-sm", style: { "font-size": "11.5px", color: "var(--muted)" } }, _toDisplayString($setup.srv.hostname) + " · 库 " + _toDisplayString($setup.fmtBytes($setup.srv.dbSizeBytes)), 1)
                      : _createCommentVNode("v-if", true),
                    ($setup.inFlightList.length > 0)
                      ? _createElementVNode("button", { key: "hl-if", type: "button", class: "pill blue", style: { cursor: "pointer" }, onClick: () => $setup.switchTab("live") }, [
                          _createElementVNode("span", { class: "cph-live-dot" }),
                          _createTextVNode("在途 " + _toDisplayString($setup.inFlightList.length), 1)
                        ])
                      : _createCommentVNode("v-if", true),
                    ($setup.srv && !$setup.srv.passwordEnabled)
                      ? _createElementVNode("button", { key: "hl-pwd", type: "button", class: "pill amber", style: { cursor: "pointer" }, onClick: () => $setup.goHash("#settings/system") }, "⚠ 未设密 · 加固")
                      : _createCommentVNode("v-if", true),
                    ($setup.cooldownList.length > 0)
                      ? _createElementVNode("button", { key: "hl-cd", type: "button", class: "pill red", style: { cursor: "pointer" }, onClick: () => $setup.goHash("#settings/retry") }, "❄ " + _toDisplayString($setup.cooldownList.length) + " 冷却中", 1)
                      : _createCommentVNode("v-if", true),
                    ($setup.srv && $setup.srv.proxyFailed > 0)
                      ? _createElementVNode("button", { key: "hl-px", type: "button", class: "pill red", style: { cursor: "pointer" }, onClick: () => $setup.goHash("#proxies") }, "✗ " + _toDisplayString($setup.srv.proxyFailed) + " 代理异常", 1)
                      : _createCommentVNode("v-if", true),
                    _createElementVNode("button", {
                      type: "button",
                      class: _normalizeClass(["pill mono", $setup.copiedHomeEp ? "green" : "blue"]),
                      style: { cursor: "pointer" },
                      title: "点击复制统一 API Base URL",
                      onClick: $setup.copyHomeV1
                    }, _toDisplayString($setup.copiedHomeEp ? "✓ 已复制 /v1" : "复制 /v1"), 3),
                    _createElementVNode("button", {
                      type: "button",
                      class: "btn sm ghost",
                      style: { height: "26px", padding: "0 8px", "font-size": "11.5px" },
                      disabled: $setup.runningProactive,
                      title: "立即扫描所有可刷新凭据并触发后台保活续签",
                      onClick: $setup.triggerProactiveRefresh
                    }, _toDisplayString($setup.runningProactive ? "续签中..." : "主动续签"), 9, ["disabled"])
                  ]),
                  _createElementVNode("div", { class: "cph-unified-right" }, [
                    _createVNode($setup.podVis.Manager, { items: $setup.podVisItems }, null, 8, ["items"]),
                    _createElementVNode("span", { class: "pill blue tabular cph-hide-sm", style: { "font-size": "11px" } }, "均耗 " + _toDisplayString($setup.fmtMs($setup.scopedOv.avgLatencyMs || 0)), 1),
                    _createElementVNode("select", {
                      class: "select cph-select-inline",
                      style: { height: "28px", "font-size": "12px", padding: "2px 8px" },
                      value: $setup.analyticsChannelId,
                      onChange: ($event) => { $setup.analyticsChannelId = $event.target.value; }
                    }, [
                      _createElementVNode("option", { value: "" }, "全部可见通道"),
                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.visibleChannels || [], (ch) => {
                        return (_openBlock(), _createElementBlock("option", { key: "ac-" + ch.channelId, value: ch.channelId }, _toDisplayString(ch.name), 1));
                      }), 128))
                    ], 40, ["value"]),
                    _createElementVNode("div", { class: "cph-seg-sm", role: "tablist" }, [
                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList([
                        { id: "today", label: "今日" },
                        { id: "week", label: "本周" },
                        { id: "month", label: "本月" },
                        { id: "all", label: "全部" }
                      ], (per) => {
                        return (_openBlock(), _createElementBlock("button", {
                          key: per.id,
                          type: "button",
                          class: _normalizeClass(["cph-seg-sm-btn", { active: $setup.selectedPeriod === per.id }]),
                          onClick: () => $setup.setGlobalPeriod(per.id)
                        }, _toDisplayString(per.label), 3));
                      }), 128))
                    ])
                  ])
                ]),

                _createElementVNode("div", { class: "cph-kpi-compact" }, [
                  /* Card 1: Today vs Yesterday */
                  _createElementVNode("div", {
                    class: _normalizeClass(["kpi-card cph-kpi-click", { "is-active": $setup.selectedPeriod === "today" }]),
                    title: "点击切换首页榜单为「今日消耗」",
                    onClick: () => $setup.setGlobalPeriod("today")
                  }, [
                    _createElementVNode("div", { class: "cph-kpi-top" }, [
                      _createElementVNode("span", { class: "kpi-label" }, "今日消耗 (" + _toDisplayString($setup.pMeta.todayKey ? $setup.pMeta.todayKey.slice(5) : "今天") + ")", 1),
                      _createElementVNode("span", {
                        class: _normalizeClass(["cph-delta", $setup.deltaBadge($setup.pToday.totalTokens, $setup.pYesterday.totalTokens, "较昨日 ").cls])
                      }, _toDisplayString($setup.deltaBadge($setup.pToday.totalTokens, $setup.pYesterday.totalTokens, "较昨日 ").text), 3)
                    ]),
                    _createElementVNode("div", { class: "kpi-value" }, [
                      _createElementVNode("span", null, _toDisplayString($setup.fmtTok($setup.pToday.totalTokens)), 1),
                      _createElementVNode("span", { class: "pill green", style: { "margin-left": "6px", "font-size": "11px" } }, _toDisplayString($setup.fmtNum($setup.pToday.requests)) + "次 · " + _toDisplayString($setup.pct($setup.pToday.successRate)) + "%", 1)
                    ]),
                    _createElementVNode("div", { class: "text-muted tabular", style: { "font-size": "11px", "margin-top": "2px" } }, "积分 " + _toDisplayString($setup.fmtCredits($setup.pToday.creditsCost)) + " · 昨日 " + _toDisplayString($setup.fmtTok($setup.pYesterday.totalTokens)) + " (" + _toDisplayString($setup.fmtNum($setup.pYesterday.requests)) + "次)", 1)
                  ], 2),

                  /* Card 2: This Week vs Previous 7d */
                  _createElementVNode("div", {
                    class: _normalizeClass(["kpi-card cph-kpi-click", { "is-active": $setup.selectedPeriod === "week" }]),
                    title: "点击切换首页榜单为「本周消耗」",
                    onClick: () => $setup.setGlobalPeriod("week")
                  }, [
                    _createElementVNode("div", { class: "cph-kpi-top" }, [
                      _createElementVNode("span", { class: "kpi-label" }, "本周消耗 (周一起)"),
                      _createElementVNode("span", {
                        class: _normalizeClass(["cph-delta", $setup.deltaBadge($setup.pLast7d.totalTokens, $setup.pPrev7d.totalTokens, "7d环比 ").cls])
                      }, _toDisplayString($setup.deltaBadge($setup.pLast7d.totalTokens, $setup.pPrev7d.totalTokens, "7d环比 ").text), 3)
                    ]),
                    _createElementVNode("div", { class: "kpi-value text-accent" }, [
                      _createElementVNode("span", null, _toDisplayString($setup.fmtTok($setup.pWeek.totalTokens)), 1),
                      _createElementVNode("span", { class: "pill blue", style: { "margin-left": "6px", "font-size": "11px" } }, _toDisplayString($setup.fmtNum($setup.pWeek.requests)) + "次 · 缓 " + _toDisplayString($setup.pct($setup.pWeek.cacheHitRate)) + "%", 1)
                    ]),
                    _createElementVNode("div", { class: "text-muted tabular", style: { "font-size": "11px", "margin-top": "2px" } }, "积分 " + _toDisplayString($setup.fmtCredits($setup.pWeek.creditsCost)) + " · 近7天 " + _toDisplayString($setup.fmtTok($setup.pLast7d.totalTokens)) + " · 签到 " + _toDisplayString($setup.ov.checkinSuccessToday) + "/" + _toDisplayString($setup.ov.activityCountToday), 1)
                  ], 2),

                  /* Card 3: This Month vs Prev Month */
                  _createElementVNode("div", {
                    class: _normalizeClass(["kpi-card cph-kpi-click", { "is-active": $setup.selectedPeriod === "month" }]),
                    title: "点击切换首页榜单为「本月消耗」",
                    onClick: () => $setup.setGlobalPeriod("month")
                  }, [
                    _createElementVNode("div", { class: "cph-kpi-top" }, [
                      _createElementVNode("span", { class: "kpi-label" }, "本月消耗 (" + _toDisplayString($setup.pMeta.monthKey || "本月") + ")", 1),
                      _createElementVNode("span", {
                        class: _normalizeClass(["cph-delta", $setup.deltaBadge($setup.pMonth.totalTokens, $setup.pPrevMonthSame.totalTokens, "较上月 ").cls])
                      }, _toDisplayString($setup.deltaBadge($setup.pMonth.totalTokens, $setup.pPrevMonthSame.totalTokens, "较上月 ").text), 3)
                    ]),
                    _createElementVNode("div", { class: "kpi-value", style: { color: "#6D28D9" } }, [
                      _createElementVNode("span", null, _toDisplayString($setup.fmtTok($setup.pMonth.totalTokens)), 1),
                      _createElementVNode("span", { class: "pill purple", style: { "margin-left": "6px", "font-size": "11px" } }, _toDisplayString($setup.fmtNum($setup.pMonth.requests)) + "次 · 积分 " + _toDisplayString($setup.fmtCredits($setup.pMonth.creditsCost)), 1)
                    ]),
                    _createElementVNode("div", { class: "text-muted tabular", style: { "font-size": "11px", "margin-top": "2px" } }, "日均 " + _toDisplayString($setup.fmtTok($setup.monthDailyAvgTokens)) + " · 预计月 " + _toDisplayString($setup.fmtTok($setup.monthProjectedTokens)) + ($setup.pPrevMonth.requests > 0 ? " · 上月 " + _toDisplayString($setup.fmtTok($setup.pPrevMonth.totalTokens)) : ""), 1)
                  ], 2),

                  /* Card 4: Remaining Quota + All-time Cumulative */
                  _createElementVNode("div", {
                    class: _normalizeClass(["kpi-card cph-kpi-click", { "is-active": $setup.selectedPeriod === "all" }]),
                    title: "点击查看全站历史累计分布",
                    onClick: () => $setup.setGlobalPeriod("all")
                  }, [
                    _createElementVNode("div", { class: "cph-kpi-top" }, [
                      _createElementVNode("span", { class: "kpi-label", style: { display: "inline-flex", "align-items": "center", gap: "6px" } }, [_createTextVNode("剩余积分 / 历史累计"), _createElementVNode("button", { type: "button", class: "cph-kpi-inline-link", title: "进入积分与性价比中心", onClick: (ev) => { ev.stopPropagation(); $setup.goHash("#credits"); } }, "详情 →")]),
                      _createElementVNode("span", { class: "pill amber", style: { "font-size": "10.5px" } }, "粘性 " + _toDisplayString($setup.pct($setup.ov.stickyHitRate)) + "% · 恢复 " + _toDisplayString($setup.ov.failoverRecovered), 1)
                    ]),
                    _createElementVNode("div", { class: "kpi-value text-emerald" }, [
                      _createElementVNode("span", null, _toDisplayString($setup.fmtNum($setup.ov.totalRemainCredits)), 1),
                      _createElementVNode("span", { class: "kpi-sub", style: { "margin-left": "6px" } }, "/ 累计 " + _toDisplayString($setup.fmtTok($setup.ov.totalTokens)), 1)
                    ]),
                    _createElementVNode("div", { class: "text-muted tabular", style: { "font-size": "11px", "margin-top": "2px" } }, "总 " + _toDisplayString($setup.fmtNum($setup.ov.totalRequests)) + "次 · 累计积分 " + _toDisplayString($setup.fmtCredits($setup.ov.totalCreditsCost)) + " · 7天到期 " + _toDisplayString($setup.fmtNum($setup.ov.expiringCredits7d)), 1)
                  ], 2)
                ]),

                /* ZONE 3: 1Panel + New-API Bento Split */
                _createElementVNode("div", { class: "cph-home-grid" }, [
                  /* LEFT COLUMN: Interactive Charts + Consumption Rankings + Automation + All Channels */
                  _createElementVNode("div", { class: "cph-home-main" }, [
                    _createElementVNode("div", { class: "cph-home-charts" }, [
                      _createElementVNode("section", _hoisted_41, [
                        _createElementVNode("div", { class: "panel-header", style: { "flex-wrap": "wrap", gap: "6px" } }, [
                          _createElementVNode("div", null, [
                            _createElementVNode("div", { class: "panel-title" }, _toDisplayString($setup.intradayMode === "today" ? "今日分时消耗 (00~23h)" : "近 24 小时分时趋势"), 1),
                            _createElementVNode("div", { class: "panel-subtitle" }, "堆叠净输入/缓存/输出 Tokens 与缓存命中率")
                          ]),
                          _createElementVNode("div", { class: "cph-seg-sm" }, [
                            _createElementVNode("button", { type: "button", class: _normalizeClass(["cph-seg-sm-btn", { active: $setup.intradayMode === "today" }]), onClick: () => { $setup.intradayMode = "today"; } }, "今日", 2),
                            _createElementVNode("button", { type: "button", class: _normalizeClass(["cph-seg-sm-btn", { active: $setup.intradayMode === "24h" }]), onClick: () => { $setup.intradayMode = "24h"; } }, "24h", 2)
                          ])
                        ]),
                        _createElementVNode("div", _hoisted_42, [
                          _createElementVNode("div", _hoisted_43, null, 512)
                        ])
                      ]),
                      _createElementVNode("section", _hoisted_44, [
                        _createElementVNode("div", { class: "panel-header", style: { "flex-wrap": "wrap", gap: "6px" } }, [
                          _createElementVNode("div", null, [
                            _createElementVNode("div", { class: "panel-title" }, _toDisplayString($setup.historyGranularity === "monthly12" ? "近 12 个月按月消耗" : $setup.historyGranularity === "weekly12" ? "近 12 周每周消耗" : $setup.historyGranularity === "monthDaily" ? "本月每日消耗 (" + ($setup.pMeta.activeMonthKey || "本月") + ")" : "近 30 天每日消耗"), 1),
                            _createElementVNode("div", { class: "panel-subtitle" }, "Token 构成柱状 + 预估积分折线")
                          ]),
                          _createElementVNode("div", { class: "cph-seg-sm" }, [
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList([
                              { id: "daily30", label: "30天" },
                              { id: "monthDaily", label: "本月日" },
                              { id: "weekly12", label: "按周" },
                              { id: "monthly12", label: "按月" }
                            ], (gr) => {
                              return (_openBlock(), _createElementBlock("button", {
                                key: gr.id,
                                type: "button",
                                class: _normalizeClass(["cph-seg-sm-btn", { active: $setup.historyGranularity === gr.id }]),
                                onClick: () => { $setup.historyGranularity = gr.id; }
                              }, _toDisplayString(gr.label), 3));
                            }), 128))
                          ])
                        ]),
                        _createElementVNode("div", _hoisted_45, [
                          _createElementVNode("div", _hoisted_46, null, 512)
                        ])
                      ])
                    ]),
                    /* Period Scoped Top Breakdowns (Models / Keys / Channels) */
                    _createElementVNode("section", { class: "panel", style: { "margin-bottom": "0" } }, [
                      _createElementVNode("div", { class: "panel-header", style: { "flex-wrap": "wrap", gap: "8px" } }, [
                        _createElementVNode("div", null, [
                          _createElementVNode("div", { class: "panel-title" }, _toDisplayString($setup.activePeriodLabel) + "消耗结构排行（共 " + _toDisplayString($setup.fmtNum($setup.scopedOv.requests)) + " 次 · " + _toDisplayString($setup.fmtTok($setup.scopedOv.totalTokens)) + " tok · 积分 " + _toDisplayString($setup.fmtCredits($setup.scopedOv.creditsCost)) + "）", 1),
                          _createElementVNode("div", { class: "panel-subtitle" }, "按当前所选时间范围统计模型、通道与网关 API Key 的 Token 与积分归因")
                        ]),
                        _createElementVNode("div", { class: "cph-seg-sm" }, [
                          (_openBlock(true), _createElementBlock(_Fragment, null, _renderList([
                            { id: "models", label: "按模型 (" + $setup.modelList.length + ")" },
                            { id: "channels", label: "按通道 (" + $setup.channelsCount + ")" },
                            { id: "keys", label: "按 Key (" + $setup.apiKeyList.length + ")" }
                          ], (rtab) => {
                            return (_openBlock(), _createElementBlock("button", {
                              key: rtab.id,
                              type: "button",
                              class: _normalizeClass(["cph-seg-sm-btn", { active: $setup.rankingTab === rtab.id }]),
                              onClick: () => { $setup.rankingTab = rtab.id; }
                            }, _toDisplayString(rtab.label), 3));
                          }), 128))
                        ])
                      ]),
                      _createElementVNode("div", { class: "table-wrap" }, [
                        ($setup.rankingTab === "models")
                          ? (_openBlock(), _createElementBlock("table", { key: "rk-models" }, [
                              _createElementVNode("thead", null, [
                                _createElementVNode("tr", null, [
                                  _createElementVNode("th", null, "模型 / 所属通道"),
                                  _createElementVNode("th", null, "请求 (成功%)"),
                                  _createElementVNode("th", null, "Token 总量与占比"),
                                  _createElementVNode("th", null, "缓存命中率"),
                                  _createElementVNode("th", null, "均响 / TPS"),
                                  _createElementVNode("th", null, "积分估算")
                                ])
                              ]),
                              _createElementVNode("tbody", null, [
                                (!$setup.modelList.length)
                                  ? (_openBlock(), _createElementBlock("tr", { key: "m-empty" }, [
                                      _createElementVNode("td", { colspan: "6", class: "text-muted", style: { "text-align": "center", padding: "18px" } }, "所选周期（" + _toDisplayString($setup.activePeriodLabel) + "）暂无调用记录", 1)
                                    ]))
                                  : _createCommentVNode("v-if", true),
                                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.modelList.slice(0, 10), (m) => {
                                  return (_openBlock(), _createElementBlock("tr", { key: m.channelId + ":" + m.model + ":" + m.upstreamModel }, [
                                    _createElementVNode("td", null, [
                                      _createElementVNode("div", { class: "row", style: { gap: "6px" } }, [
                                        _createElementVNode("span", { class: "pill", style: _normalizeStyle({ background: $setup.brand(m.channelId).bg, color: $setup.brand(m.channelId).color, borderColor: $setup.brand(m.channelId).border, "font-size": "10.5px", padding: "0 5px" }) }, _toDisplayString($setup.brand(m.channelId).icon), 5),
                                        _createElementVNode("span", { class: "mono", style: { "font-weight": "600" } }, _toDisplayString(m.model), 1),
                                        (m.creditsTag) ? _createElementVNode("span", { key: 0, class: "pill blue", style: { "font-size": "10px", padding: "0 4px" } }, _toDisplayString(m.creditsTag), 1) : _createCommentVNode("v-if", true)
                                      ])
                                    ]),
                                    _createElementVNode("td", { class: "tabular" }, _toDisplayString($setup.fmtNum(m.requests)) + " (" + _toDisplayString($setup.pct(m.successRate)) + "%)", 1),
                                    _createElementVNode("td", { class: "tabular", style: { "min-width": "135px" } }, [
                                      _createElementVNode("div", null, [
                                        _createElementVNode("strong", null, _toDisplayString($setup.fmtTok(m.totalTokens)), 1),
                                        _createElementVNode("span", { class: "text-muted", style: { "font-size": "11px", "margin-left": "5px" } }, _toDisplayString($setup.fmtTok(m.uncachedInputTokens)) + "/" + _toDisplayString($setup.fmtTok(m.outputTokens)), 1)
                                      ]),
                                      _createElementVNode("div", { class: "cph-rank-track" }, [
                                        _createElementVNode("div", { class: "cph-rank-fill", style: _normalizeStyle({ width: Math.max(2, Math.round((m.totalTokens / $setup.maxRankModelTok) * 100)) + "%" }) }, null, 4)
                                      ])
                                    ]),
                                    _createElementVNode("td", { class: "tabular" }, [
                                      _createElementVNode("span", { class: _normalizeClass(["pill", m.cacheHitRate >= 0.4 ? "green" : ""]) }, _toDisplayString($setup.pct(m.cacheHitRate)) + "%", 3)
                                    ]),
                                    _createElementVNode("td", { class: "tabular text-muted", style: { "font-size": "12px" } }, _toDisplayString(m.avgLatencyMs || 0) + "ms · " + _toDisplayString(m.avgOutputTps || 0) + " t/s", 1),
                                    _createElementVNode("td", { class: "tabular mono" }, _toDisplayString($setup.fmtCredits(m.creditsCost)), 1)
                                  ]));
                                }), 128))
                              ])
                            ]))
                          : ($setup.rankingTab === "keys")
                            ? (_openBlock(), _createElementBlock("table", { key: "rk-keys" }, [
                                _createElementVNode("thead", null, [
                                  _createElementVNode("tr", null, [
                                    _createElementVNode("th", null, "网关 API Key 名称"),
                                    _createElementVNode("th", null, "请求 (成功%)"),
                                    _createElementVNode("th", null, "Token 消耗与占比"),
                                    _createElementVNode("th", null, "缓存节省"),
                                    _createElementVNode("th", null, "积分估算"),
                                    _createElementVNode("th", null, "最近使用")
                                  ])
                                ]),
                                _createElementVNode("tbody", null, [
                                  (!$setup.apiKeyList.length)
                                    ? (_openBlock(), _createElementBlock("tr", { key: "k-empty" }, [
                                        _createElementVNode("td", { colspan: "6", class: "text-muted", style: { "text-align": "center", padding: "18px" } }, "所选周期（" + _toDisplayString($setup.activePeriodLabel) + "）暂无 Key 消耗记录", 1)
                                      ]))
                                    : _createCommentVNode("v-if", true),
                                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.apiKeyList.slice(0, 10), (ak) => {
                                    return (_openBlock(), _createElementBlock("tr", { key: ak.keyName }, [
                                      _createElementVNode("td", { style: { "font-weight": "600" } }, _toDisplayString(ak.keyName), 1),
                                      _createElementVNode("td", { class: "tabular" }, _toDisplayString($setup.fmtNum(ak.requests)) + " (" + _toDisplayString($setup.pct(ak.successRate)) + "%)", 1),
                                      _createElementVNode("td", { class: "tabular", style: { "min-width": "135px" } }, [
                                        _createElementVNode("strong", null, _toDisplayString($setup.fmtTok(ak.totalTokens)), 1),
                                        _createElementVNode("div", { class: "cph-rank-track" }, [
                                          _createElementVNode("div", { class: "cph-rank-fill", style: _normalizeStyle({ width: Math.max(2, Math.round((ak.totalTokens / $setup.maxRankKeyTok) * 100)) + "%" }) }, null, 4)
                                        ])
                                      ]),
                                      _createElementVNode("td", { class: "tabular text-emerald" }, _toDisplayString($setup.fmtTok(ak.cachedTokens)) + " (" + _toDisplayString($setup.pct(ak.cacheHitRate)) + "%)", 1),
                                      _createElementVNode("td", { class: "tabular mono" }, _toDisplayString($setup.fmtCredits(ak.creditsCost)), 1),
                                      _createElementVNode("td", { class: "text-muted tabular", style: { "font-size": "11.5px" } }, _toDisplayString(ak.lastUsedAt ? $setup.fmtRelTime(ak.lastUsedAt) : "—"), 1)
                                    ]));
                                  }), 128))
                                ])
                              ]))
                            : (_openBlock(), _createElementBlock("table", { key: "rk-ch" }, [
                                _createElementVNode("thead", null, [
                                  _createElementVNode("tr", null, [
                                    _createElementVNode("th", null, "通道"),
                                    _createElementVNode("th", null, "请求 (成功%)"),
                                    _createElementVNode("th", null, "Token 总量与占比"),
                                    _createElementVNode("th", null, "缓存命中率"),
                                    _createElementVNode("th", null, "积分估算")
                                  ])
                                ]),
                                _createElementVNode("tbody", null, [
                                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.sortedPeriodChannels.filter(c => $setup.getChannelMetrics(c).requests > 0).slice(0, 10), (ch) => {
                                    return (_openBlock(), _createElementBlock("tr", { key: "rkc-" + ch.channelId }, [
                                      _createElementVNode("td", null, [
                                        _createElementVNode("button", { type: "button", class: "cph-link-btn", onClick: () => $setup.emit("open-channel", ch.channelId) }, [
                                          _createElementVNode("span", { class: "pill", style: _normalizeStyle({ background: $setup.brand(ch.channelId).bg, color: $setup.brand(ch.channelId).color, borderColor: $setup.brand(ch.channelId).border, "font-size": "10.5px", padding: "0 5px" }) }, _toDisplayString($setup.brand(ch.channelId).icon), 5),
                                          _createElementVNode("span", null, _toDisplayString(ch.name), 1)
                                        ])
                                      ]),
                                      _createElementVNode("td", { class: "tabular" }, _toDisplayString($setup.fmtNum($setup.getChannelMetrics(ch).requests)) + " (" + _toDisplayString($setup.pct($setup.getChannelMetrics(ch).successRate)) + "%)", 1),
                                      _createElementVNode("td", { class: "tabular", style: { "min-width": "135px" } }, [
                                        _createElementVNode("strong", null, _toDisplayString($setup.fmtTok($setup.getChannelMetrics(ch).totalTokens)), 1),
                                        _createElementVNode("div", { class: "cph-rank-track" }, [
                                          _createElementVNode("div", { class: "cph-rank-fill", style: _normalizeStyle({ width: Math.max(2, Math.round(($setup.getChannelMetrics(ch).totalTokens / $setup.maxRankChTok) * 100)) + "%" }) }, null, 4)
                                        ])
                                      ]),
                                      _createElementVNode("td", { class: "tabular" }, _toDisplayString($setup.pct($setup.getChannelMetrics(ch).cacheHitRate)) + "%", 1),
                                      _createElementVNode("td", { class: "tabular mono" }, _toDisplayString($setup.fmtCredits($setup.getChannelMetrics(ch).creditsCost)), 1)
                                    ]));
                                  }), 128)),
                                  ($setup.sortedPeriodChannels.every(c => !$setup.getChannelMetrics(c).requests))
                                    ? (_openBlock(), _createElementBlock("tr", { key: "rkc-empty" }, [
                                        _createElementVNode("td", { colspan: "5", class: "text-muted", style: { "text-align": "center", padding: "18px" } }, "所选周期暂无通道请求记录", 1)
                                      ]))
                                    : _createCommentVNode("v-if", true)
                                ])
                              ]))
                      ])
                    ])
                  ]),

                  /* RIGHT OPS RAIL: Live Feed + Server Telemetry + Quick Ops */
                  _createElementVNode("div", { class: "cph-home-aside" }, [
                    _createElementVNode("section", { class: "panel", style: { "margin-bottom": "0" } }, [
                      _createElementVNode("div", { class: "panel-header", style: { padding: "10px 14px" } }, [
                        _createElementVNode("div", { class: "row", style: { gap: "6px" } }, [
                          _createElementVNode("div", { class: "panel-title" }, "最近调用动态"),
                          ($setup.inFlightList.length > 0)
                            ? _createElementVNode("span", { class: "pill blue", style: { "font-size": "10px", padding: "1px 6px" } }, [
                                _createElementVNode("span", { class: "cph-live-dot" }),
                                _createTextVNode("在途 " + _toDisplayString($setup.inFlightList.length), 1)
                              ])
                            : _createCommentVNode("v-if", true)
                        ]),
                        _createElementVNode("div", { class: "row", style: { gap: "6px" } }, [
                          _createElementVNode("button", {
                            type: "button",
                            class: _normalizeClass(["pill", $setup.hideBlocked429Preview ? "blue" : "slate"]),
                            style: { cursor: "pointer", "font-size": "10.5px", padding: "1px 7px" },
                            title: "过滤本地 429 排队刷屏记录，只看真实上游调用",
                            onClick: () => { $setup.hideBlocked429Preview = !$setup.hideBlocked429Preview; }
                          }, _toDisplayString($setup.hideBlocked429Preview ? "已滤429排队" : "含429排队"), 3),
                          _createElementVNode("button", { type: "button", class: "cph-link-btn", style: { "font-size": "12px", color: "var(--accent)" }, onClick: () => $setup.switchTab("live") }, "实时流水 →")
                        ])
                      ]),
                      _createElementVNode("div", { class: "panel-body", style: { padding: "9px 11px" } }, [
                        ($setup.recentPreview.length > 0)
                          ? (_openBlock(), _createElementBlock("div", { key: "feed-list", class: "cph-feed-list" }, [
                              (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.recentPreview, (item) => {
                                return (_openBlock(), _createElementBlock("button", {
                                  key: item.id,
                                  type: "button",
                                  class: _normalizeClass(["cph-feed-item", item.status_code >= 400 ? "is-err" : ""]),
                                  onClick: () => $setup.openDetailRow(item)
                                }, [
                                  _createElementVNode("div", { class: "cph-feed-left" }, [
                                    _createElementVNode("span", { class: _normalizeClass(["pill mono", item.status_code >= 200 && item.status_code < 300 ? "green" : item.status_code === 429 ? "amber" : "red"]), style: { padding: "1px 6px", "font-size": "10.5px" } }, _toDisplayString(item.status_code), 3),
                                    _createElementVNode("span", { class: "pill", style: _normalizeStyle({ padding: "0 5px", "font-size": "10px", background: $setup.brand(item.channel_id).bg, color: $setup.brand(item.channel_id).color, borderColor: $setup.brand(item.channel_id).border }) }, _toDisplayString($setup.brand(item.channel_id).icon), 5),
                                    _createElementVNode("span", { class: "cph-feed-model mono" }, _toDisplayString(item.model), 1)
                                  ]),
                                  _createElementVNode("div", { class: "cph-feed-right" }, [
                                    _createElementVNode("span", { class: "mono cph-hide-sm", style: { "font-size": "10.5px" } }, $setup.fmtCompactTok((item.input_tokens || 0) + (item.output_tokens || 0)) + "t", 1),
                                    _createElementVNode("span", { class: "mono" }, _toDisplayString($setup.fmtMs(item.latency_ms || 0)), 1),
                                    _createElementVNode("span", null, _toDisplayString($setup.fmtRelTime(item.created_at)), 1)
                                  ])
                                ], 2));
                              }), 128))
                            ]))
                          : (_openBlock(), _createElementBlock("div", { key: "feed-empty", class: "empty-state", style: { padding: "16px 10px" } }, [
                              _createElementVNode("div", { class: "empty-title", style: { "font-size": "13px" } }, "暂无实时调用流水"),
                              _createElementVNode("div", { class: "empty-desc", style: { "font-size": "12px" } }, "发起请求或在实测台验证后将实时展示"),
                              _createElementVNode("button", { type: "button", class: "btn primary sm", style: { "margin-top": "4px" }, onClick: () => $setup.goHash("#router/playground") }, "前往在线实测")
                            ]))
                      ])
                    ]),

                    ($setup.srv)
                      ? (_openBlock(), _createElementBlock("section", { key: "srv-card", class: "panel", style: { "margin-bottom": "0" } }, [
                          _createElementVNode("div", { class: "panel-header", style: { padding: "10px 14px" } }, [
                            _createElementVNode("div", { class: "panel-title" }, "主机与进程状态"),
                            _createElementVNode("span", { class: _normalizeClass(["pill", $setup.srv.proactiveRefreshActive ? "green" : ""]) }, "续签 " + _toDisplayString($setup.srv.proactiveRefreshActive ? "已开" : "关") + " · " + _toDisplayString($setup.srv.cronJobsCount) + " 任务", 1)
                          ]),
                          _createElementVNode("div", { class: "panel-body", style: { padding: "11px 14px" } }, [
                            _createElementVNode("div", { class: "cph-meter-list" }, [
                              _createElementVNode("div", { class: "cph-meter-row" }, [
                                _createElementVNode("div", { class: "cph-meter-top" }, [
                                  _createElementVNode("span", { class: "cph-meter-k" }, "CPU (" + _toDisplayString($setup.srv.cpuCores) + " 核)", 1),
                                  _createElementVNode("span", { class: "cph-meter-v" }, _toDisplayString($setup.srv.cpuPercent) + "%", 1)
                                ]),
                                _createElementVNode("div", { class: "cph-srv-bar" }, [
                                  _createElementVNode("div", { class: _normalizeClass(["cph-srv-fill", $setup.usageTone($setup.srv.cpuPercent)]), style: _normalizeStyle({ width: Math.min(100, $setup.srv.cpuPercent || 0) + "%" }) }, null, 6)
                                ]),
                                _createElementVNode("div", { class: "cph-meter-sub mono tabular" }, "Load " + _toDisplayString(($setup.srv.loadAvg || []).join(" / ")), 1)
                              ]),
                              _createElementVNode("div", { class: "cph-meter-row" }, [
                                _createElementVNode("div", { class: "cph-meter-top" }, [
                                  _createElementVNode("span", { class: "cph-meter-k" }, "服务器内存"),
                                  _createElementVNode("span", { class: "cph-meter-v" }, _toDisplayString($setup.srv.memPercent) + "% · " + _toDisplayString($setup.fmtBytes($setup.srv.memUsedBytes)) + " / " + _toDisplayString($setup.fmtBytes($setup.srv.memTotalBytes)), 1)
                                ]),
                                _createElementVNode("div", { class: "cph-srv-bar" }, [
                                  _createElementVNode("div", { class: _normalizeClass(["cph-srv-fill", $setup.usageTone($setup.srv.memPercent)]), style: _normalizeStyle({ width: Math.min(100, $setup.srv.memPercent || 0) + "%" }) }, null, 6)
                                ]),
                                _createElementVNode("div", { class: "cph-meter-sub mono tabular" }, "可用 " + _toDisplayString($setup.fmtBytes($setup.srv.memFreeBytes)) + " · RSS " + _toDisplayString($setup.fmtBytes($setup.srv.processRssBytes)), 1)
                              ]),
                              _createElementVNode("div", { class: "cph-meter-row" }, [
                                _createElementVNode("div", { class: "cph-meter-top" }, [
                                  _createElementVNode("span", { class: "cph-meter-k" }, "磁盘与数据库"),
                                  _createElementVNode("span", { class: "cph-meter-v" }, _toDisplayString($setup.srv.diskPercent != null ? $setup.srv.diskPercent + "%" : "—") + " · " + _toDisplayString($setup.srv.diskTotalBytes ? $setup.fmtBytes($setup.srv.diskUsedBytes) + " / " + $setup.fmtBytes($setup.srv.diskTotalBytes) : $setup.fmtBytes($setup.srv.dbSizeBytes)), 1)
                                ]),
                                _createElementVNode("div", { class: "cph-srv-bar" }, [
                                  _createElementVNode("div", { class: _normalizeClass(["cph-srv-fill", $setup.usageTone($setup.srv.diskPercent)]), style: _normalizeStyle({ width: Math.min(100, $setup.srv.diskPercent || 0) + "%" }) }, null, 6)
                                ]),
                                _createElementVNode("div", { class: "cph-meter-sub mono tabular" }, "余 " + _toDisplayString($setup.srv.diskTotalBytes ? $setup.fmtBytes($setup.srv.diskFreeBytes) : "—") + " · SQLite " + _toDisplayString($setup.fmtBytes($setup.srv.dbSizeBytes)), 1)
                              ])
                            ]),
                            _createElementVNode("div", { class: "cph-srv-meta mono" }, [
                              _createElementVNode("span", null, _toDisplayString($setup.srv.platform) + "/" + _toDisplayString($setup.srv.arch) + " · PID " + _toDisplayString($setup.srv.pid), 1),
                              _createElementVNode("span", null, "OS " + _toDisplayString($setup.fmtDuration($setup.srv.osUptimeSec)), 1)
                            ])
                          ])
                        ]))
                      : _createCommentVNode("v-if", true),

                    _createElementVNode("section", { class: "panel", style: { "margin-bottom": "0" } }, [
                      _createElementVNode("div", { class: "panel-header", style: { padding: "10px 14px" } }, [
                        _createElementVNode("div", { class: "panel-title" }, "快捷直达"),
                        _createElementVNode("span", { class: "text-muted", style: { "font-size": "11px" } }, "核心入口")
                      ]),
                      _createElementVNode("div", { class: "panel-body", style: { padding: "9px 11px" } }, [
                        _createElementVNode("div", { class: "cph-ops-grid" }, [
                          _createElementVNode("button", { type: "button", class: "cph-op-tile", onClick: () => $setup.goHash("#pods") }, [
                            _createElementVNode("span", { class: "cph-op-k" }, "反代分舱 (" + _toDisplayString(($setup.visibleChannels || []).filter(c => c.channelId !== "custom-api").length) + ")", 1),
                            _createElementVNode("span", { class: "cph-op-v" }, _toDisplayString($setup.srv ? $setup.srv.enabledAccounts + "/" + $setup.srv.totalAccounts + " 活跃号" : "进入分舱"), 1)
                          ]),
                          _createElementVNode("button", { type: "button", class: "cph-op-tile", onClick: () => $setup.goHash("#router") }, [
                            _createElementVNode("span", { class: "cph-op-k" }, "全局路由 /v1"),
                            _createElementVNode("span", { class: "cph-op-v" }, _toDisplayString($setup.srv ? $setup.srv.routesEnabled + "/" + $setup.srv.routesTotal + " 条启用" : "管理路由"), 1)
                          ]),
                          _createElementVNode("button", { type: "button", class: "cph-op-tile", onClick: () => $setup.goHash("#proxies") }, [
                            _createElementVNode("span", { class: "cph-op-k" }, "全局代理池"),
                            _createElementVNode("span", { class: "cph-op-v" }, _toDisplayString($setup.srv ? $setup.srv.proxyHealthy + "/" + $setup.srv.proxyTotal + " 连通" : "管理代理"), 1)
                          ]),
                          _createElementVNode("button", { type: "button", class: "cph-op-tile", onClick: () => $setup.goHash("#settings/retry") }, [
                            _createElementVNode("span", { class: "cph-op-k" }, "重试与冷却"),
                            _createElementVNode("span", { class: _normalizeClass(["cph-op-v", $setup.cooldownList.length > 0 ? "text-danger" : ""]) }, _toDisplayString($setup.cooldownList.length > 0 ? "❄ " + $setup.cooldownList.length + " 冷却中" : "重试 " + $setup.globalRetryNum + " 次 · 正常"), 3)
                          ]),
                          _createElementVNode("button", { type: "button", class: "cph-op-tile", onClick: () => $setup.goHash("#settings/keys") }, [
                            _createElementVNode("span", { class: "cph-op-k" }, "密钥与鉴权"),
                            _createElementVNode("span", { class: "cph-op-v" }, _toDisplayString($setup.srv && ($setup.srv.effectiveRequireApiKey ?? $setup.srv.requireApiKey) ? "已强制 · " : "开放 · ") + _toDisplayString($setup.srv ? $setup.srv.keysEnabled : 1) + " 密钥", 1)
                          ]),
                          _createElementVNode("button", { type: "button", class: "cph-op-tile", onClick: () => $setup.goHash("#router/playground") }, [
                            _createElementVNode("span", { class: "cph-op-k" }, "全站实测台"),
                            _createElementVNode("span", { class: "cph-op-v text-accent" }, "在线调试 /v1 →")
                          ])
                        ])
                      ])
                    ])
                  ])
                ]),
                /* ZONE 4: Full-Width Consumption Rankings & Channels Breakdown */
                _createElementVNode("div", { class: "cph-home-wide-stack" }, [
                    ($setup.automationChannels.length > 0)
                      ? (_openBlock(), _createElementBlock("section", { key: "auto-health-sec", class: "panel", style: { "margin-bottom": "0" } }, [
                          _createElementVNode("div", { class: "panel-header" }, [
                            _createElementVNode("div", null, [
                              _createElementVNode("div", { class: "panel-title" }, "定时签到与续航调度 (" + _toDisplayString($setup.automationChannels.length) + " 个有号专区)", 1),
                              _createElementVNode("div", { class: "panel-subtitle" }, "一键联动执行全渠道每日主签到与日常礼包套件（含 ZCode 签到领礼包、WorkBuddy 成长/连登等）")
                            ]),
                            _createElementVNode("button", {
                              type: "button",
                              class: "btn success sm",
                              disabled: $setup.runningCheckins,
                              onClick: $setup.runAllCheckins
                            }, _toDisplayString($setup.runningCheckins ? '补签中...' : '一键补签未签专区'), 1)
                          ]),
                          _createElementVNode("div", { class: "panel-body cph-auto-grid" }, [
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.automationChannels, (ch) => {
                              return (_openBlock(), _createElementBlock("div", {
                                key: "auto-" + ch.channelId,
                                class: _normalizeClass(["cph-auto-card", { warn: !ch.autoCheckinEnabled || ch.todayCheckinFail > 0 || ch.activeCooldownCount > 0 }])
                              }, [
                                _createElementVNode("div", { class: "row", style: {"justify-content":"space-between","gap":"6px"} }, [
                                  _createElementVNode("button", {
                                    type: "button",
                                    class: "cph-link-btn",
                                    onClick: () => $setup.emit("open-channel", ch.channelId)
                                  }, [
                                    _createElementVNode("span", {
                                      class: "ch-badge",
                                      style: _normalizeStyle({ width: "22px", height: "22px", fontSize: "10px", background: $setup.brand(ch.channelId).bg, color: $setup.brand(ch.channelId).color, borderColor: $setup.brand(ch.channelId).border })
                                    }, _toDisplayString($setup.brand(ch.channelId).icon), 5),
                                    _createElementVNode("span", { style: {"font-size":"13px"} }, _toDisplayString(ch.name), 1)
                                  ]),
                                  _createElementVNode("span", {
                                    class: _normalizeClass(["pill", ch.todayCheckinFail > 0 ? "red" : ch.todayCheckinCaptcha > 0 ? "amber" : ch.todayCheckinOk > 0 ? "green" : ch.autoCheckinEnabled ? "blue" : "amber"])
                                  }, _toDisplayString(ch.todayCheckinFail > 0 ? "失败 " + ch.todayCheckinFail : ch.todayCheckinCaptcha > 0 ? "待滑块 " + ch.todayCheckinCaptcha : ch.todayCheckinOk > 0 ? "✓ 已签 " + ch.todayCheckinOk + " 号" : ch.autoCheckinEnabled ? "待到点" : "未开定时"), 3)
                                ]),
                                _createElementVNode("div", { class: "row", style: {"justify-content":"space-between","font-size":"11.5px","color":"var(--muted)"} }, [
                                  _createElementVNode("span", { class: "mono" }, "Cron: " + _toDisplayString(ch.checkinCron) + " · " + _toDisplayString(ch.enabledAccountCount) + " 号", 1),
                                  _createElementVNode("div", { class: "row", style: {"gap":"5px"} }, [
                                    _createElementVNode("button", {
                                      type: "button",
                                      class: "btn sm",
                                      style: {"height":"24px","padding":"0 8px","font-size":"11px"},
                                      disabled: $setup.checkingChannelId === ch.channelId || $setup.runningCheckins,
                                      onClick: () => $setup.runChannelCheckinNow(ch)
                                    }, _toDisplayString($setup.checkingChannelId === ch.channelId ? "签到中..." : "签到"), 3),
                                    _createElementVNode("button", {
                                      type: "button",
                                      class: _normalizeClass(["btn sm", ch.autoCheckinEnabled ? "success" : "primary"]),
                                      style: {"height":"24px","padding":"0 9px","font-size":"11px"},
                                      disabled: $setup.togglingAutoCid === ch.channelId,
                                      onClick: () => $setup.toggleChannelAutoCheckin(ch)
                                    }, _toDisplayString(ch.autoCheckinEnabled ? "已开 · 停用" : "开启定时"), 3)
                                  ])
                                ])
                              ], 2));
                            }), 128))
                          ])
                        ]))
                      : _createCommentVNode("v-if", true),
                    _createElementVNode("section", { class: "panel", style: { "margin-bottom": "0" } }, [
                      _createElementVNode("div", { class: "panel-header", style: { "flex-wrap": "wrap", gap: "8px" } }, [
                        _createElementVNode("div", null, [
                          _createElementVNode("div", _hoisted_49, "全站 " + _toDisplayString($setup.channelsCount) + " 通道全景对比", 1),
                          _createElementVNode("div", { class: "panel-subtitle" }, "点击通道直达工作台；可切换展示全部累计、今日或本月调用统计")
                        ]),
                        _createElementVNode("div", { class: "cph-seg-sm" }, [
                          (_openBlock(true), _createElementBlock(_Fragment, null, _renderList([
                            { id: "follow", label: "跟随周期" },
                            { id: "today", label: "今日" },
                            { id: "month", label: "本月" },
                            { id: "all", label: "累计" }
                          ], (cs) => {
                            return (_openBlock(), _createElementBlock("button", {
                              key: cs.id,
                              type: "button",
                              class: _normalizeClass(["cph-seg-sm-btn", { active: $setup.channelTableScope === cs.id }]),
                              onClick: () => { $setup.channelTableScope = cs.id; }
                            }, _toDisplayString(cs.label), 3));
                          }), 128))
                        ])
                      ]),
                      _createElementVNode("div", _hoisted_50, [
                        _createElementVNode("table", null, [
                          _createElementVNode("thead", null, [
                            _createElementVNode("tr", null, [
                              _createElementVNode("th", null, "通道 / 分舱"),
                              _createElementVNode("th", null, "账号 / 强绑"),
                              _createElementVNode("th", null, "调度 / 粘性 / 重试"),
                              _createElementVNode("th", null, "剩余积分 (到期)"),
                              _createElementVNode("th", null, "请求 (" + _toDisplayString($setup.PERIOD_LABELS[$setup.effectiveChannelScope] || "累计") + ")", 1),
                              _createElementVNode("th", null, "Tokens (" + _toDisplayString($setup.PERIOD_LABELS[$setup.effectiveChannelScope] || "累计") + ")", 1)
                            ])
                          ]),
                          _createElementVNode("tbody", null, [
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.sortedChannels, (ch) => {
                              return (_openBlock(), _createElementBlock("tr", {
                                key: ch.channelId
                              }, [
                                _createElementVNode("td", null, [
                                  _createElementVNode("button", {
                                    type: "button",
                                    class: "row",
                                    style: {"background":"none","border":"none","cursor":"pointer","padding":"0","gap":"8px"},
                                    onClick: $event => ($setup.emit('open-channel', ch.channelId))
                                  }, [
                                    _createElementVNode("span", {
                                      class: "ch-badge",
                                      style: _normalizeStyle({
                              width: '24px',
                              height: '24px',
                              fontSize: '10px',
                              background: $setup.brand(ch.channelId).bg,
                              color: $setup.brand(ch.channelId).color,
                              borderColor: $setup.brand(ch.channelId).border,
                            })
                                    }, _toDisplayString($setup.brand(ch.channelId).icon), 5),
                                    _createElementVNode("strong", _hoisted_52, _toDisplayString(ch.name), 1),
                                    _createElementVNode("span", { class: _normalizeClass(["pill", ch.supportsAutoRefresh ? "green" : (["custom-api", "modelscope-cn"].includes(ch.channelId)) ? "blue" : "amber"]), style: {"font-size":"10px","padding":"0 5px"}, title: ch.supportsAutoRefresh ? `支持后台自动续期（已备续期凭据 ${ch.renewableAccountCount || 0}/${ch.accountCount || 0} 个账号）` : (["custom-api", "modelscope-cn"].includes(ch.channelId)) ? "长期固定 API Key，无需续期" : "不支持自动续期（Cookie/Session 过期后需手动重新登录）" }, _toDisplayString(ch.supportsAutoRefresh ? (ch.accountCount > 0 ? `⟳ 可自动续期 (${ch.renewableAccountCount || 0}/${ch.accountCount})` : "⟳ 可自动续期") : (["custom-api", "modelscope-cn"].includes(ch.channelId)) ? "长期Key·免续期" : "不可续期·过期重登"), 11, ["title"])
                                  ], 8, _hoisted_51)
                                ]),
                                _createElementVNode("td", _hoisted_53, [
                                  _createTextVNode(_toDisplayString(ch.enabledAccountCount) + " / " + _toDisplayString(ch.accountCount) + " ", 1),
                                  _createElementVNode("span", _hoisted_54, "(" + _toDisplayString(ch.boundProxyCount) + "代理)", 1),
                                  (ch.activeCooldownCount > 0)
                                    ? (_openBlock(), _createElementBlock("span", { key: 0, class: "pill red", style: {"margin-left":"4px","font-size":"10px"} }, "❄" + _toDisplayString(ch.activeCooldownCount), 1))
                                    : _createCommentVNode("v-if", true)
                                ]),
                                _createElementVNode("td", _hoisted_55, [
                                  _createElementVNode("span", _hoisted_56, _toDisplayString($setup.fmtStrategy(ch.loadBalanceStrategy)), 1),
                                  _createElementVNode("span", _hoisted_57, _toDisplayString(Number(ch.sessionAffinityTtlSec || 0) === 0 ? '无粘性' : ch.sessionAffinityTtlSec + 's'), 1),
                                  _createElementVNode("button", { type: "button", class: "pill", style: { cursor: "pointer", "font-size": "10.5px" }, title: "前往「系统设置 → 重试与冷却」管理", onClick: () => $setup.goHash("#settings/retry") }, _toDisplayString(ch.maxRetries != null ? "重试" + ch.maxRetries + "次" : "全局(" + $setup.globalRetryNum + ")"), 1)
                                ]),
                                _createElementVNode("td", _hoisted_59, [
                                  (ch.remainCredits != null)
                                    ? (_openBlock(), _createElementBlock("strong", _hoisted_60, _toDisplayString($setup.fmtNum(ch.remainCredits)), 1))
                                    : (_openBlock(), _createElementBlock("span", _hoisted_61, "—")),
                                  (ch.expiringRemain > 0)
                                    ? (_openBlock(), _createElementBlock("div", _hoisted_62, " 将到期 " + _toDisplayString($setup.fmtNum(ch.expiringRemain)), 1))
                                    : _createCommentVNode("v-if", true)
                                ]),
                                _createElementVNode("td", _hoisted_63, [
                                  _createElementVNode("div", null, [
                                    _createTextVNode(_toDisplayString($setup.getChannelMetrics(ch).requests || 0) + " ", 1),
                                    _createElementVNode("span", _hoisted_64, "(" + _toDisplayString($setup.pct($setup.getChannelMetrics(ch).successRate)) + "%)", 1)
                                  ]),
                                  ($setup.effectiveChannelScope !== "today" && ch.periodStats?.today?.requests > 0)
                                    ? (_openBlock(), _createElementBlock("div", _hoisted_65, "今日 " + _toDisplayString(ch.periodStats.today.requests) + " 次", 1))
                                    : (ch.requests > 0)
                                      ? (_openBlock(), _createElementBlock("div", _hoisted_65, _toDisplayString(ch.avgLatencyMs || 0) + "ms · " + _toDisplayString(ch.avgOutputTps || 0) + " t/s", 1))
                                      : _createCommentVNode("v-if", true)
                                ]),
                                _createElementVNode("td", _hoisted_66, [
                                  _createElementVNode("strong", null, _toDisplayString($setup.fmtTok($setup.getChannelMetrics(ch).totalTokens)), 1),
                                  (($setup.getChannelMetrics(ch).requests || 0) > 0)
                                    ? (_openBlock(), _createElementBlock("div", _hoisted_67, "缓 " + _toDisplayString($setup.pct($setup.getChannelMetrics(ch).cacheHitRate)) + "% · 积分 " + _toDisplayString($setup.fmtCredits($setup.getChannelMetrics(ch).creditsCost)), 1))
                                    : _createCommentVNode("v-if", true)
                                ])
                              ]))
                            }), 128))
                          ])
                        ])
                      ])
                    ])
                ])
              ]))
            : ($setup.activeTab === 'live')
                  ? (_openBlock(), _createElementBlock(_Fragment, { key: 4 }, [
                      _createCommentVNode(" ════════════════════ TAB: LIVE STREAM & REQUEST LOGS ════════════════════ "),
                      _createElementVNode("div", { class: "cph-live-wrap" }, [
                        /* Live Telemetry & Streaming Control Strip */
                        _createElementVNode("section", { class: "cph-live-strip" }, [
                          _createElementVNode("div", { class: "cph-live-strip-left" }, [
                            _createElementVNode("button", {
                              type: "button",
                              class: _normalizeClass(["cph-live-toggle", { active: $setup.liveStreaming }]),
                              title: $setup.liveStreaming ? "点击暂停 3 秒实时轮询" : "点击恢复 3 秒实时轮询",
                              onClick: () => { $setup.liveStreaming = !$setup.liveStreaming; }
                            }, [
                              _createElementVNode("span", { class: _normalizeClass(["cph-live-pulse", { paused: !$setup.liveStreaming }]) }),
                              _createElementVNode("span", null, _toDisplayString($setup.liveStreaming ? ($setup.logOffset > 0 ? "实时暂停 (翻页中)" : "实时追踪 · 3s") : "已暂停追踪"), 1)
                            ], 2),
                            _createElementVNode("span", {
                              class: _normalizeClass(["pill tabular", $setup.inFlightList.length ? "blue" : "green"])
                            }, "在途 " + _toDisplayString($setup.inFlightList.length), 3),
                            _createElementVNode("div", { class: "cph-live-metrics tabular" }, [
                              _createElementVNode("span", { class: "cph-lm-item" }, [
                                _createElementVNode("span", { class: "cph-lm-k" }, "本页成功"),
                                _createElementVNode("strong", { class: _normalizeClass([$setup.liveStats.okRate == null ? "text-muted" : $setup.liveStats.okRate >= 95 ? "text-emerald" : $setup.liveStats.okRate >= 80 ? "text-amber" : "text-danger"]) }, $setup.liveStats.okRate == null ? "—（暂无样本）" : _toDisplayString($setup.liveStats.okRate) + "%", 3)
                              ]),
                              _createElementVNode("span", { class: "cph-lm-item" }, [
                                _createElementVNode("span", { class: "cph-lm-k" }, "均首字"),
                                _createElementVNode("strong", { class: "mono" }, _toDisplayString($setup.liveStats.avgTtftMs ? $setup.fmtMs($setup.liveStats.avgTtftMs) : "—"), 1)
                              ]),
                              _createElementVNode("span", { class: "cph-lm-item" }, [
                                _createElementVNode("span", { class: "cph-lm-k" }, "均耗时"),
                                _createElementVNode("strong", { class: "mono" }, _toDisplayString($setup.fmtMs($setup.liveStats.avgLatencyMs)), 1)
                              ]),
                              _createElementVNode("span", { class: "cph-lm-item cph-hide-sm" }, [
                                _createElementVNode("span", { class: "cph-lm-k" }, "均流速"),
                                _createElementVNode("strong", { class: "mono" }, _toDisplayString($setup.liveStats.avgTps ? $setup.liveStats.avgTps + " t/s" : "—"), 1)
                              ]),
                              _createElementVNode("span", { class: "cph-lm-item cph-hide-sm" }, [
                                _createElementVNode("span", { class: "cph-lm-k" }, "缓存省"),
                                _createElementVNode("strong", { class: "text-emerald mono" }, _toDisplayString($setup.liveStats.cacheRate) + "%", 1)
                              ]),
                              ($setup.liveStats.failoverCount > 0)
                                ? _createElementVNode("span", { class: "cph-lm-item" }, [
                                    _createElementVNode("span", { class: "cph-lm-k" }, "切号"),
                                    _createElementVNode("strong", { style: { color: "#b45309" } }, _toDisplayString($setup.liveStats.failoverCount) + "次", 1)
                                  ])
                                : _createCommentVNode("v-if", true)
                            ])
                          ]),
                          _createElementVNode("div", { class: "cph-live-strip-right" }, [
                            ($setup.liveLastUpdatedAt)
                              ? _createElementVNode("span", { class: "mono text-muted cph-hide-sm", style: { "font-size": "11px" } }, "更新 " + _toDisplayString($setup.fmtShortTime($setup.liveLastUpdatedAt)), 1)
                              : _createCommentVNode("v-if", true),
                            _createElementVNode("button", {
                              type: "button",
                              class: "btn sm",
                              disabled: $setup.liveLogsLoading,
                              onClick: () => $setup.loadLiveLogs(false)
                            }, _toDisplayString($setup.liveLogsLoading ? "拉取中..." : "立即刷新"), 9, ["disabled"])
                          ])
                        ]),

                        /* Active In-Flight Requests (Auto-expands ONLY when requests are actively running!) */
                        ($setup.inFlightList.length > 0)
                          ? (_openBlock(), _createElementBlock("section", { key: "inflight-active", class: "panel cph-inflight-panel" }, [
                              _createElementVNode("div", { class: "panel-header", style: { padding: "10px 14px" } }, [
                                _createElementVNode("div", { class: "row", style: { gap: "8px" } }, [
                                  _createElementVNode("span", { class: "cph-live-dot" }),
                                  _createElementVNode("div", { class: "panel-title" }, "正在进行的在途请求 (" + _toDisplayString($setup.inFlightList.length) + ")", 1)
                                ]),
                                _createElementVNode("button", { type: "button", class: "btn sm", onClick: $setup.refreshInFlight }, "刷新在途")
                              ]),
                              _createElementVNode("div", { class: "table-wrap" }, [
                                _createElementVNode("table", null, [
                                  _createElementVNode("thead", null, [
                                    _createElementVNode("tr", null, [
                                      _createElementVNode("th", null, "请求 ID"),
                                      _createElementVNode("th", null, "专区 / 账号"),
                                      _createElementVNode("th", null, "模型 → 上游"),
                                      _createElementVNode("th", null, "代理出口"),
                                      _createElementVNode("th", null, "已耗时"),
                                      _createElementVNode("th", { style: { width: "92px" } }, "操作")
                                    ])
                                  ]),
                                  _createElementVNode("tbody", null, [
                                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.inFlightList, (reqItem) => {
                                      return (_openBlock(), _createElementBlock("tr", { key: reqItem.id }, [
                                        _createElementVNode("td", { class: "mono", style: { "font-size": "11.5px" } }, _toDisplayString(reqItem.id), 1),
                                        _createElementVNode("td", null, [
                                          _createElementVNode("span", { class: "pill blue", style: { "margin-right": "6px", "font-size": "10.5px" } }, _toDisplayString(reqItem.channelId), 1),
                                          _createElementVNode("strong", null, _toDisplayString(reqItem.accountName), 1)
                                        ]),
                                        _createElementVNode("td", { class: "mono", style: { "font-size": "12px" } }, _toDisplayString(reqItem.model) + (reqItem.upstreamModel && reqItem.upstreamModel !== reqItem.model ? " → " + reqItem.upstreamModel : ""), 1),
                                        _createElementVNode("td", { class: "mono text-muted", style: { "font-size": "11.5px" } }, _toDisplayString(reqItem.proxyLabel || "direct"), 1),
                                        _createElementVNode("td", { class: "mono tabular", style: { "font-weight": "600", color: "var(--accent)" } }, _toDisplayString($setup.fmtMs((reqItem.startedAt ? Math.max(0, $setup.nowTick - reqItem.startedAt) : reqItem.elapsedMs) || 0)), 1),
                                        _createElementVNode("td", null, [
                                          _createElementVNode("button", { type: "button", class: "btn sm danger", onClick: () => $setup.abortInFlight(reqItem.id) }, "强杀中止")
                                        ])
                                      ]));
                                    }), 128))
                                  ])
                                ])
                              ])
                            ]))
                          : _createCommentVNode("v-if", true),

                        /* Main Live Request Stream Panel */
                        _createElementVNode("section", { class: "panel", style: { "margin-bottom": "0" } }, [
                          /* 2-Tier Clean Filter Bar */
                          _createElementVNode("div", { class: "cph-live-toolbar" }, [
                            _createElementVNode("div", { class: "cph-live-chips" }, [
                              _createElementVNode("button", {
                                type: "button",
                                class: _normalizeClass(["cph-filter-chip", { active: !$setup.filters.statusGroup && !$setup.filters.onlyErrors && !$setup.filters.onlyFailover && !$setup.filters.stickyHit }]),
                                onClick: () => $setup.setQuickFilter("all")
                              }, "全部 (" + _toDisplayString($setup.fmtNum($setup.logTotalCount)) + ")", 3),
                              _createElementVNode("button", {
                                type: "button",
                                class: _normalizeClass(["cph-filter-chip ok", { active: $setup.filters.statusGroup === "2xx" }]),
                                onClick: () => $setup.setQuickFilter("2xx")
                              }, "2xx 成功", 2),
                              _createElementVNode("button", {
                                type: "button",
                                class: _normalizeClass(["cph-filter-chip warn", { active: $setup.filters.statusGroup === "4xx" }]),
                                onClick: () => $setup.setQuickFilter("4xx")
                              }, "4xx 异常", 2),
                              _createElementVNode("button", {
                                type: "button",
                                class: _normalizeClass(["cph-filter-chip err", { active: $setup.filters.statusGroup === "5xx" }]),
                                onClick: () => $setup.setQuickFilter("5xx")
                              }, "5xx 故障", 2),
                              _createElementVNode("button", {
                                type: "button",
                                class: _normalizeClass(["cph-filter-chip err", { active: $setup.filters.onlyErrors }]),
                                onClick: () => $setup.setQuickFilter("errors")
                              }, "仅报错", 2),
                              _createElementVNode("button", {
                                type: "button",
                                class: _normalizeClass(["cph-filter-chip warn", { active: $setup.filters.onlyFailover }]),
                                onClick: () => $setup.setQuickFilter("failover")
                              }, "仅切号重试", 2),
                              _createElementVNode("button", {
                                type: "button",
                                class: _normalizeClass(["cph-filter-chip info", { active: $setup.filters.stickyHit === "1" }]),
                                onClick: () => $setup.setQuickFilter("sticky")
                              }, "仅粘性命中", 2),
                              ($setup.hasActiveLogFilters)
                                ? _createElementVNode("button", { type: "button", class: "cph-filter-chip reset", onClick: $setup.clearAllFilters }, "× 重置筛选")
                                : _createCommentVNode("v-if", true)
                            ]),
                            _createElementVNode("div", { class: "cph-live-controls" }, [
                              _createElementVNode("div", { class: "cph-live-search-group" }, [
                                _createElementVNode("select", {
                                  class: "select",
                                  style: { width: "145px", padding: "4px 8px", height: "30px", "font-size": "12px" },
                                  value: $setup.filters.channelId,
                                  onChange: ($event) => { $setup.filters.channelId = $event.target.value; $setup.resetLogQuery(); }
                                }, [
                                  _createElementVNode("option", { value: "" }, "全部 " + _toDisplayString($setup.channelsCount) + " 个专区", 1),
                                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.data.channels || [], (ch) => {
                                    return (_openBlock(), _createElementBlock("option", { key: "flt-" + ch.channelId, value: ch.channelId }, _toDisplayString(ch.name), 1));
                                  }), 128))
                                ], 40, ["value"]),
                                _createElementVNode("div", { class: "cph-search-box" }, [
                                  _createElementVNode("input", {
                                    class: "input",
                                    style: { width: "210px", height: "30px", padding: "4px 26px 4px 10px", "font-size": "12px" },
                                    placeholder: "搜模型 / 账号 / 密钥 / 错误...",
                                    value: $setup.filters.q,
                                    onInput: ($event) => $setup.onSearchInput($event.target.value),
                                    onKeyup: _withKeys($setup.resetLogQuery, ["enter"])
                                  }, null, 40, ["value"]),
                                  ($setup.filters.q)
                                    ? _createElementVNode("button", { type: "button", class: "cph-search-clear", title: "清空关键词", onClick: () => { $setup.filters.q = ""; $setup.resetLogQuery(); } }, "×")
                                    : _createCommentVNode("v-if", true)
                                ])
                              ]),
                              _createElementVNode("div", { class: "row", style: { gap: "6px", "flex-wrap": "wrap" } }, [
                                _createElementVNode("select", {
                                  class: "select",
                                  style: { width: "86px", height: "30px", padding: "2px 6px", "font-size": "12px" },
                                  title: "每页展示条数",
                                  value: String($setup.logLimit),
                                  onChange: ($event) => $setup.changeLogLimit(Number($event.target.value))
                                }, [
                                  _createElementVNode("option", { value: "25" }, "25/页"),
                                  _createElementVNode("option", { value: "50" }, "50/页"),
                                  _createElementVNode("option", { value: "100" }, "100/页")
                                ], 40, ["value"]),
                                _createElementVNode("button", { type: "button", class: _normalizeClass(["btn sm", $setup.hideBlocked429Preview ? "primary" : ""]), onClick: () => { $setup.hideBlocked429Preview = !$setup.hideBlocked429Preview; $setup.resetLogQuery(); $setup.loadOverview(true); } }, _toDisplayString($setup.hideBlocked429Preview ? "已滤429排队" : "含429排队"), 3),
                                _createElementVNode("button", { type: "button", class: "btn sm", onClick: $setup.deduplicateLogs }, "合并去重"),
                                _createElementVNode("button", { type: "button", class: "btn sm", onClick: () => $setup.exportLogs("csv") }, "CSV"),
                                _createElementVNode("button", { type: "button", class: "btn sm", onClick: () => $setup.exportLogs("json") }, "JSON"),
                                _createElementVNode("button", { type: "button", class: "btn sm danger", onClick: $setup.clearLogs }, "清空")
                              ])
                            ])
                          ]),

                          /* Scannable High-Density Table */
                          _createElementVNode("div", { class: "table-wrap" }, [
                            _createElementVNode("table", { class: "cph-live-table" }, [
                              _createElementVNode("thead", null, [
                                _createElementVNode("tr", null, [
                                  _createElementVNode("th", { style: { width: "92px" } }, "时间"),
                                  _createElementVNode("th", null, "专区 / 账号 / 密钥"),
                                  _createElementVNode("th", null, "模型与路由"),
                                  _createElementVNode("th", null, "状态 / 性能 / 异常预览"),
                                  _createElementVNode("th", null, "Tokens 与缓存"),
                                  _createElementVNode("th", { style: { width: "78px" } }, "积分"),
                                  _createElementVNode("th", { style: { width: "64px" } }, "操作")
                                ])
                              ]),
                              _createElementVNode("tbody", null, [
                                (!$setup.logRows.length)
                                  ? (_openBlock(), _createElementBlock("tr", { key: "live-empty" }, [
                                      _createElementVNode("td", { colspan: "7", class: "text-muted", style: { "text-align": "center", padding: "32px" } }, _toDisplayString($setup.liveLogsLoading ? "正在拉取实时流水..." : "暂无匹配的请求流水"), 1)
                                    ]))
                                  : _createCommentVNode("v-if", true),
                                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.logRows, (row) => {
                                  const isErr = row.status_code >= 400;
                                  const attempts = row.attempts_count || $setup.parseTrace(row.trace_json).length || 1;
                                  const isFailover = attempts > 1;
                                  const cachePct = row.input_tokens > 0 && row.cached_tokens > 0 ? Math.round(Math.min(1, row.cached_tokens / row.input_tokens) * 100) : 0;
                                  const tps = $setup.rowTps(row);
                                  return (_openBlock(), _createElementBlock("tr", {
                                    key: row.id,
                                    class: _normalizeClass(["cph-log-row", { "is-err": isErr, "is-failover": !isErr && isFailover }]),
                                    onClick: () => $setup.openDetailRow(row)
                                  }, [
                                    /* Col 1: Time */
                                    _createElementVNode("td", { class: "cph-time-cell tabular", title: $setup.fmtTime(row.created_at) }, [
                                      _createElementVNode("div", { class: "mono cph-time-main" }, _toDisplayString($setup.fmtShortTime(row.created_at)), 1),
                                      _createElementVNode("div", { class: "cph-time-sub" }, _toDisplayString($setup.fmtShortDate(row.created_at)) + " · " + _toDisplayString($setup.fmtRelTime(row.created_at)), 1)
                                    ], 8, ["title"]),

                                    /* Col 2: Channel / Account / Key & Proxy */
                                    _createElementVNode("td", null, [
                                      _createElementVNode("div", { class: "row", style: { gap: "5px", "flex-wrap": "nowrap" } }, [
                                        _createElementVNode("span", {
                                          class: "pill",
                                          style: _normalizeStyle({ padding: "0 6px", "font-size": "10.5px", background: $setup.brand(row.channel_id).bg, color: $setup.brand(row.channel_id).color, borderColor: $setup.brand(row.channel_id).border })
                                        }, _toDisplayString($setup.brand(row.channel_id).icon || row.channel_id), 5),
                                        (row.account_id === "router-blocked")
                                          ? _createElementVNode("span", { class: "pill red", style: { "font-size": "10.5px" } }, "路由拦截")
                                          : _createElementVNode("strong", { class: "cph-log-acc" }, _toDisplayString(row.account_name || row.account_id), 1)
                                      ]),
                                      _createElementVNode("div", { class: "cph-log-sub mono" }, _toDisplayString(row.api_key_name || "默认") + " · " + _toDisplayString(row.proxy_label || "direct"), 1)
                                    ]),

                                    /* Col 3: Model + Badges */
                                    _createElementVNode("td", null, [
                                      _createElementVNode("div", { class: "row", style: { gap: "4px", "flex-wrap": "wrap" } }, [
                                        _createElementVNode("span", { class: "mono cph-log-model" }, _toDisplayString(row.model), 1),
                                        (row.is_test)
                                          ? _createElementVNode("span", { class: "pill purple", style: { "font-size": "10px", padding: "0 5px" } }, "实测")
                                          : _createElementVNode("span", { class: "pill", style: { "font-size": "10px", padding: "0 5px" } }, _toDisplayString(row.route_source === "global" ? "全局" : row.route_source === "channel" ? "直连" : (row.route_source || "全局")), 1),
                                        (Number(row.sticky_hit) === 1)
                                          ? _createElementVNode("span", { class: "pill green", style: { "font-size": "10px", padding: "0 5px" } }, "粘性")
                                          : _createCommentVNode("v-if", true),
                                        (isFailover)
                                          ? _createElementVNode("span", { class: _normalizeClass(["pill", row.account_id === "router-blocked" ? "slate" : "amber"]), style: { "font-size": "10px", padding: "0 5px" } }, (row.account_id === "router-blocked" ? "合并×" : "切号×") + _toDisplayString(attempts), 3)
                                          : _createCommentVNode("v-if", true)
                                      ]),
                                      (row.upstream_model && row.upstream_model !== row.model)
                                        ? _createElementVNode("div", { class: "cph-log-sub mono" }, "→ " + _toDisplayString(row.upstream_model), 1)
                                        : _createCommentVNode("v-if", true)
                                    ]),

                                    /* Col 4: Status + Perf + Inline Error Preview */
                                    _createElementVNode("td", { class: "tabular" }, [
                                      _createElementVNode("div", { class: "row", style: { gap: "6px", "flex-wrap": "wrap" } }, [
                                        _createElementVNode("span", {
                                          class: _normalizeClass(["pill mono", row.status_code >= 200 && row.status_code < 300 ? "green" : row.status_code === 429 ? "amber" : "red"]),
                                          style: { "font-size": "11px", padding: "1px 6px" }
                                        }, _toDisplayString(row.status_code), 3),
                                        _createElementVNode("span", { class: "mono", style: { "font-size": "12px", "font-weight": "600", color: "var(--ink)" } }, _toDisplayString($setup.fmtMs(row.latency_ms)), 1),
                                        (row.ttft_ms != null && row.ttft_ms > 0)
                                          ? _createElementVNode("span", { class: "mono text-muted", style: { "font-size": "11px" } }, "首字 " + _toDisplayString($setup.fmtMs(row.ttft_ms)), 1)
                                          : _createCommentVNode("v-if", true),
                                        (tps)
                                          ? _createElementVNode("span", { class: "pill blue mono", style: { "font-size": "10px", padding: "0 5px" } }, _toDisplayString(tps.toFixed(1)) + " t/s", 1)
                                          : _createCommentVNode("v-if", true)
                                      ]),
                                      (isErr && row.error_msg)
                                        ? _createElementVNode("div", { class: "cph-err-inline mono", title: row.error_msg }, _toDisplayString(row.error_msg), 9, ["title"])
                                        : _createCommentVNode("v-if", true)
                                    ]),

                                    /* Col 5: Tokens & Cache */
                                    _createElementVNode("td", { class: "tabular", title: `输入 ${row.input_tokens || 0} / 输出 ${row.output_tokens || 0} / 缓存命中 ${row.cached_tokens || 0}` }, [
                                      _createElementVNode("div", { class: "cph-tok-cell mono" }, [
                                        _createElementVNode("span", null, "↑" + _toDisplayString($setup.fmtCompactTok(row.input_tokens)), 1),
                                        _createElementVNode("span", { class: "text-muted" }, " / "),
                                        _createElementVNode("strong", null, "↓" + _toDisplayString($setup.fmtCompactTok(row.output_tokens)), 1)
                                      ]),
                                      (cachePct > 0)
                                        ? _createElementVNode("span", { class: "cph-cache-tag mono" }, "缓 " + _toDisplayString(cachePct) + "% (" + _toDisplayString($setup.fmtCompactTok(row.cached_tokens)) + ")", 1)
                                        : _createCommentVNode("v-if", true)
                                    ], 8, ["title"]),

                                    /* Col 6: Credits */
                                    _createElementVNode("td", { class: "tabular mono" }, [
                                      (Number(row.credits_cost || 0) > 0)
                                        ? _createElementVNode("strong", { style: { color: "var(--ink)" } }, _toDisplayString($setup.fmtCredits(row.credits_cost)), 1)
                                        : _createElementVNode("span", { class: "text-muted" }, "—")
                                    ]),

                                    /* Col 7: Action */
                                    _createElementVNode("td", null, [
                                      _createElementVNode("button", {
                                        type: "button",
                                        class: "btn sm",
                                        onClick: _withModifiers(() => $setup.openDetailRow(row), ["stop"])
                                      }, "详情")
                                    ])
                                  ], 2));
                                }), 128))
                              ])
                            ])
                          ]),

                          /* Clean Pagination Bar */
                          _createElementVNode("div", { class: "cph-live-pager" }, [
                            _createElementVNode("span", { class: "text-muted tabular", style: { "font-size": "12px" } }, _toDisplayString($setup.logRows.length
                              ? `第 ${$setup.logCurrentPage} / ${$setup.logTotalPages} 页 · 显示 ${$setup.logOffset + 1}–${$setup.logOffset + $setup.logRows.length} / 共 ${$setup.fmtNum($setup.logTotalCount)} 条`
                              : "共 0 条记录"), 1),
                            _createElementVNode("div", { class: "row", style: { gap: "6px" } }, [
                              _createElementVNode("button", { type: "button", class: "btn sm", disabled: $setup.logOffset <= 0, onClick: $setup.goFirstLogPage }, "首页", 8, ["disabled"]),
                              _createElementVNode("button", { type: "button", class: "btn sm", disabled: $setup.logOffset <= 0, onClick: () => $setup.pageLogs(-1) }, "上一页", 8, ["disabled"]),
                              _createElementVNode("button", { type: "button", class: "btn sm", disabled: $setup.logOffset + $setup.logLimit >= $setup.logTotalCount, onClick: () => $setup.pageLogs(1) }, "下一页", 8, ["disabled"])
                            ])
                          ])
                        ])
                      ])
                    ], 2112))
                  : _createCommentVNode("v-if", true)
        ])),

    _createCommentVNode(" ════════════════════ REQUEST DETAIL MODAL (TABBED) ════════════════════ "),
    ($setup.detailRow)
      ? (_openBlock(), _createElementBlock("div", {
          key: 2,
          class: "modal-mask",
          onClick: _withModifiers(() => { $setup.detailRow = null; }, ["self"])
        }, [
          _createElementVNode("div", { class: "modal-box cph-detail-modal" }, [
            _createElementVNode("div", { class: "modal-header" }, [
              _createElementVNode("div", { class: "row", style: { gap: "8px" } }, [
                _createElementVNode("span", {
                  class: _normalizeClass(["pill mono", $setup.detailRow.status_code >= 200 && $setup.detailRow.status_code < 300 ? "green" : $setup.detailRow.status_code === 429 ? "amber" : "red"])
                }, "HTTP " + _toDisplayString($setup.detailRow.status_code), 3),
                _createElementVNode("div", { class: "modal-title" }, "请求追踪 #" + _toDisplayString($setup.detailRow.id), 1)
              ]),
              _createElementVNode("div", { class: "row", style: { gap: "6px" } }, [
                _createElementVNode("button", { type: "button", class: "btn sm", onClick: () => $setup.copyCurlReplay($setup.detailRow) }, "复制 cURL"),
                ($setup.detailRow.channel_id && $setup.detailRow.channel_id !== "global")
                  ? _createElementVNode("button", { type: "button", class: "btn sm", onClick: () => { const cid = $setup.detailRow.channel_id; $setup.detailRow = null; $setup.emit("open-channel", cid); } }, "前往专区")
                  : _createCommentVNode("v-if", true),
                _createElementVNode("button", { type: "button", class: "btn ghost icon-only", "aria-label": "关闭", onClick: () => { $setup.detailRow = null; } }, [
                  _createVNode($setup["CphIcon"], { name: "close", size: 16 })
                ])
              ])
            ]),

            /* Metadata Strip */
            _createElementVNode("div", { class: "cph-detail-meta-grid" }, [
              _createElementVNode("div", { class: "cph-detail-meta-box" }, [
                _createElementVNode("div", { class: "cph-dm-label" }, "专区 / 账号 / 模型"),
                _createElementVNode("div", { class: "cph-dm-val" }, "[" + _toDisplayString($setup.detailRow.channel_id) + "] " + _toDisplayString($setup.detailRow.account_name || $setup.detailRow.account_id), 1),
                _createElementVNode("div", { class: "cph-dm-sub mono" }, _toDisplayString($setup.detailRow.model) + ($setup.detailRow.upstream_model && $setup.detailRow.upstream_model !== $setup.detailRow.model ? " → " + $setup.detailRow.upstream_model : ""), 1)
              ]),
              _createElementVNode("div", { class: "cph-detail-meta-box" }, [
                _createElementVNode("div", { class: "cph-dm-label" }, "代理出口 / 密钥 / 时间"),
                _createElementVNode("div", { class: "cph-dm-val mono" }, _toDisplayString($setup.detailRow.proxy_label || "direct"), 1),
                _createElementVNode("div", { class: "cph-dm-sub" }, "密钥：" + _toDisplayString($setup.detailRow.api_key_name || "默认") + " · " + _toDisplayString($setup.fmtTime($setup.detailRow.created_at)), 1)
              ])
            ]),

            /* Performance Pills */
            _createElementVNode("div", { class: "row", style: { gap: "6px", "flex-wrap": "wrap", "margin-bottom": "10px" } }, [
              ($setup.detailRow.ttft_ms != null) ? _createElementVNode("span", { class: "pill blue mono" }, "TTFT " + _toDisplayString($setup.fmtMs($setup.detailRow.ttft_ms)), 1) : _createCommentVNode("v-if", true),
              _createElementVNode("span", { class: "pill mono" }, "总耗时 " + _toDisplayString($setup.fmtMs($setup.detailRow.latency_ms)), 1),
              ($setup.rowTps($setup.detailRow)) ? _createElementVNode("span", { class: "pill green mono" }, _toDisplayString($setup.rowTps($setup.detailRow).toFixed(1)) + " tok/s", 1) : _createCommentVNode("v-if", true),
              (Number($setup.detailRow.sticky_hit) === 1) ? _createElementVNode("span", { class: "pill green" }, "粘性命中") : _createCommentVNode("v-if", true),
              (($setup.detailRow.attempts_count || 1) > 1) ? _createElementVNode("span", { class: _normalizeClass(["pill", $setup.detailRow.account_id === "router-blocked" ? "slate" : "amber"]) }, ($setup.detailRow.account_id === "router-blocked" ? "合并拦截 " : "切号尝试 ") + _toDisplayString($setup.detailRow.attempts_count) + " 次", 3) : _createCommentVNode("v-if", true),
              _createElementVNode("span", { class: "pill mono" }, "入 " + _toDisplayString($setup.fmtNum($setup.detailRow.input_tokens)) + " · 出 " + _toDisplayString($setup.fmtNum($setup.detailRow.output_tokens)) + ($setup.detailRow.cached_tokens ? " · 缓 " + $setup.fmtNum($setup.detailRow.cached_tokens) : ""), 1),
              (Number($setup.detailRow.credits_cost || 0) > 0) ? _createElementVNode("span", { class: "pill amber mono" }, "积分 " + _toDisplayString($setup.fmtCredits($setup.detailRow.credits_cost)) + ($setup.detailRow.credit_multiplier != null ? " (×" + $setup.detailRow.credit_multiplier + ")" : ""), 1) : _createCommentVNode("v-if", true)
            ]),

            /* Inner Modal Tabs */
            _createElementVNode("div", { class: "cph-modal-tabs" }, [
              _createElementVNode("button", { type: "button", class: _normalizeClass(["cph-mtab", { active: $setup.detailTab === "overview" }]), onClick: () => { $setup.detailTab = "overview"; } }, "概览与轨迹 (" + _toDisplayString($setup.parseTrace($setup.detailRow.trace_json).length || 1) + ")", 3),
              ($setup.detailRow.debug_req_json || $setup.detailRow._loadingDebug)
                ? _createElementVNode("button", { type: "button", class: _normalizeClass(["cph-mtab", { active: $setup.detailTab === "req" }]), onClick: () => { $setup.detailTab = "req"; } }, "请求快照", 2)
                : _createCommentVNode("v-if", true),
              ($setup.detailRow.debug_res_json || $setup.detailRow._loadingDebug)
                ? _createElementVNode("button", { type: "button", class: _normalizeClass(["cph-mtab", { active: $setup.detailTab === "res" }]), onClick: () => { $setup.detailTab = "res"; } }, "响应快照", 2)
                : _createCommentVNode("v-if", true)
            ]),

            /* Tab: Overview & Trace */
            ($setup.detailTab === "overview")
              ? (_openBlock(), _createElementBlock("div", { key: "dt-ov", class: "cph-detail-scroll" }, [
                  ($setup.detailRow.error_msg)
                    ? _createElementVNode("div", { class: "field" }, [
                        _createElementVNode("div", { class: "row", style: { "justify-content": "space-between", "margin-bottom": "4px" } }, [
                          _createElementVNode("label", { style: { margin: 0, color: "var(--danger)" } }, "错误详情"),
                          _createElementVNode("button", { type: "button", class: "btn ghost sm", style: { height: "22px", padding: "0 6px" }, onClick: () => $setup.copyDetailText($setup.detailRow.error_msg, "错误信息") }, "复制错误")
                        ]),
                        _createElementVNode("div", { class: "cph-detail-err mono" }, _toDisplayString($setup.detailRow.error_msg), 1)
                      ])
                    : _createCommentVNode("v-if", true),
                  ($setup.detailRow.disguise_report)
                    ? _createElementVNode("div", { class: "field" }, [
                        _createElementVNode("label", null, "1:1 客户端伪装报告"),
                        _createElementVNode("div", { class: "cph-detail-pre mono" }, _toDisplayString($setup.detailRow.disguise_report), 1)
                      ])
                    : _createCommentVNode("v-if", true),
                  ($setup.parseTrace($setup.detailRow.trace_json).length)
                    ? _createElementVNode("div", { class: "field" }, [
                        _createElementVNode("label", null, "路由尝试与故障切换轨迹 (" + _toDisplayString($setup.parseTrace($setup.detailRow.trace_json).length) + " 步)", 1),
                        _createElementVNode("div", { class: "trace-list" }, [
                          (_openBlock(true), _createElementBlock(_Fragment, null, _renderList($setup.parseTrace($setup.detailRow.trace_json), (step, idx) => {
                            return (_openBlock(), _createElementBlock("div", { key: idx, class: "trace-step" }, [
                              _createElementVNode("div", null, [
                                _createElementVNode("div", { class: "row", style: { gap: "6px" } }, [
                                  _createElementVNode("span", { class: "pill mono" }, "#" + _toDisplayString(step.attempt), 1),
                                  _createElementVNode("strong", null, _toDisplayString(step.channelId), 1),
                                  _createElementVNode("span", { class: "text-muted" }, _toDisplayString(step.accountName), 1),
                                  (step.stickyHit) ? _createElementVNode("span", { class: "pill green", style: { "font-size": "10px" } }, "粘性命中") : _createCommentVNode("v-if", true)
                                ]),
                                _createElementVNode("div", { class: "text-muted mono", style: { "font-size": "11px", "margin-top": "3px" } }, "出口：" + _toDisplayString(step.proxyLabel || "direct"), 1),
                                (step.error) ? _createElementVNode("div", { class: "mono", style: { "font-size": "11.5px", color: "var(--danger)", "margin-top": "3px", "word-break": "break-all" } }, _toDisplayString(step.error), 1) : _createCommentVNode("v-if", true)
                              ]),
                              _createElementVNode("div", { class: "row", style: { gap: "6px", "flex-shrink": "0" } }, [
                                _createElementVNode("span", { class: _normalizeClass(["pill mono", step.statusCode >= 200 && step.statusCode < 300 ? "green" : "red"]) }, _toDisplayString(step.statusCode), 3),
                                _createElementVNode("span", { class: "mono text-muted", style: { "font-size": "11.5px" } }, _toDisplayString($setup.fmtMs(step.latencyMs)), 1)
                              ])
                            ]));
                          }), 128))
                        ])
                      ])
                    : _createCommentVNode("v-if", true)
                ]))
              : ($setup.detailTab === "req")
                ? (_openBlock(), _createElementBlock("div", { key: "dt-req", class: "cph-detail-scroll" }, [
                    ($setup.detailRow._loadingDebug)
                      ? _createElementVNode("div", { class: "text-muted", style: { padding: "14px", "text-align": "center" } }, "正在拉取脱敏请求快照...")
                      : _createElementVNode("div", null, [
                          _createElementVNode("div", { class: "row", style: { "justify-content": "space-between", "margin-bottom": "6px" } }, [
                            _createElementVNode("span", { class: "text-muted", style: { "font-size": "11.5px" } }, "完整脱敏请求快照 (Inbound + Upstream)"),
                            _createElementVNode("button", { type: "button", class: "btn sm", onClick: () => $setup.copyDetailText($setup.fmtDebug($setup.detailRow.debug_req_json), "请求快照") }, "复制 JSON")
                          ]),
                          _createElementVNode("pre", { class: "cph-detail-code mono" }, _toDisplayString($setup.fmtDebug($setup.detailRow.debug_req_json)), 1)
                        ])
                  ]))
                : (_openBlock(), _createElementBlock("div", { key: "dt-res", class: "cph-detail-scroll" }, [
                    ($setup.detailRow._loadingDebug)
                      ? _createElementVNode("div", { class: "text-muted", style: { padding: "14px", "text-align": "center" } }, "正在拉取脱敏响应快照...")
                      : _createElementVNode("div", null, [
                          _createElementVNode("div", { class: "row", style: { "justify-content": "space-between", "margin-bottom": "6px" } }, [
                            _createElementVNode("span", { class: "text-muted", style: { "font-size": "11.5px" } }, "完整响应与回复快照 (Reply + Reasoning + Raw)"),
                            _createElementVNode("button", { type: "button", class: "btn sm", onClick: () => $setup.copyDetailText($setup.fmtDebug($setup.detailRow.debug_res_json), "响应快照") }, "复制 JSON")
                          ]),
                          _createElementVNode("pre", { class: "cph-detail-code mono" }, _toDisplayString($setup.fmtDebug($setup.detailRow.debug_res_json)), 1)
                        ])
                  ]))
          ])
        ]))
      : _createCommentVNode("v-if", true)
  ]))
}
__sfc__.render = __render__;
return __sfc__;
}

export function create_GlobalStickyRetryPanel() {
const {
  ref,
  createElementVNode: _createElementVNode,
  createCommentVNode: _createCommentVNode,
  vModelCheckbox: _vModelCheckbox,
  withDirectives: _withDirectives,
  toDisplayString: _toDisplayString,
  vModelSelect: _vModelSelect,
  vModelText: _vModelText,
  openBlock: _openBlock,
  createElementBlock: _createElementBlock
} = globalThis.__CPH_RUNTIME__.vue;

const __sfc__ = {
  __name: 'GlobalStickyRetryPanel',
  props: {
  settings: {
    type: Object,
    required: true,
  },
},
  setup(__props, { expose: __expose }) {
  __expose();

const showAdvanced = ref(false);

const __returned__ = { showAdvanced, ref }
Object.defineProperty(__returned__, '__isScriptSetup', { enumerable: false, value: true })
return __returned__
}

}
const _hoisted_1 = { class: "cph-pro-settings-extra" }
const _hoisted_2 = {
  class: "sub-card",
  style: {"margin-top":"14px","margin-bottom":"14px"}
}
const _hoisted_3 = {
  class: "row",
  style: {"justify-content":"space-between","margin-bottom":"10px"}
}
const _hoisted_4 = {
  class: "row",
  style: {"cursor":"pointer","font-weight":"600"}
}
const _hoisted_5 = { class: "grid-2" }
const _hoisted_6 = { class: "field" }
const _hoisted_7 = { class: "field" }
const _hoisted_8 = {
  class: "field",
  style: {"display":"flex","flex-direction":"column","justify-content":"flex-end","gap":"6px","padding-bottom":"4px"}
}
const _hoisted_9 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"12.5px","margin":"0"}
}
const _hoisted_10 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"12.5px","margin":"0"}
}
const _hoisted_11 = {
  class: "sub-card",
  style: {"margin-bottom":"12px"}
}
const _hoisted_12 = { class: "grid-3" }
const _hoisted_13 = { class: "field" }
const _hoisted_14 = { class: "field" }
const _hoisted_15 = {
  class: "field",
  style: {"display":"flex","flex-direction":"column","justify-content":"flex-end","gap":"6px","padding-bottom":"4px"}
}
const _hoisted_16 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"12.5px","margin":"0"}
}
const _hoisted_17 = {
  class: "row",
  style: {"cursor":"pointer","font-size":"12.5px","margin":"0"}
}
const _hoisted_18 = { class: "field" }
const _hoisted_19 = { class: "field" }
const _hoisted_20 = { class: "field" }
const _hoisted_21 = { class: "field" }
const _hoisted_22 = { class: "field" }
const _hoisted_23 = { class: "field" }

function __render__(_ctx, _cache, $props, $setup, $data, $options) {
  return (_openBlock(), _createElementBlock("div", _hoisted_1, [
    _createElementVNode("div", _hoisted_2, [
      _createElementVNode("div", _hoisted_3, [
        _cache[15] || (_cache[15] = _createElementVNode("div", null, [
          _createElementVNode("strong", { style: {"color":"var(--ink)","font-size":"13.5px"} }, "会话粘性与 Prompt Cache 亲和策略"),
          _createElementVNode("div", { style: {"font-size":"12px","color":"var(--muted)","margin-top":"2px"} }, " 同一会话持续路由至同一上游账号，最大化 Anthropic / DeepSeek 隐式与显式 Prompt Cache 命中率 ")
        ], -1 /* CACHED */)),
        _createElementVNode("label", _hoisted_4, [
          _withDirectives(_createElementVNode("input", {
            "onUpdate:modelValue": _cache[0] || (_cache[0] = $event => (($props.settings.stickyEnabled) = $event)),
            type: "checkbox"
          }, null, 512 /* NEED_PATCH */), [
            [_vModelCheckbox, $props.settings.stickyEnabled]
          ]),
          _createElementVNode("span", null, _toDisplayString($props.settings.stickyEnabled !== false ? '已启用粘性' : '已关闭全局粘性'), 1 /* TEXT */)
        ])
      ]),
      _createElementVNode("div", _hoisted_5, [
        _createElementVNode("div", _hoisted_6, [
          _cache[17] || (_cache[17] = _createElementVNode("label", null, "会话识别模式 (stickyMode)", -1 /* CACHED */)),
          _withDirectives(_createElementVNode("select", {
            "onUpdate:modelValue": _cache[1] || (_cache[1] = $event => (($props.settings.stickyMode) = $event)),
            class: "select"
          }, [...(_cache[16] || (_cache[16] = [
            _createElementVNode("option", { value: "header-or-hash" }, "请求头 + 首轮对话指纹自动哈希（推荐）", -1 /* CACHED */),
            _createElementVNode("option", { value: "header-only" }, "仅显式 Session 请求头 (x-session-id 等)", -1 /* CACHED */)
          ]))], 512 /* NEED_PATCH */), [
            [_vModelSelect, $props.settings.stickyMode]
          ])
        ]),
        _createElementVNode("div", _hoisted_13, [
          _createElementVNode("label", null, "全局默认最大重试次数 (0~15)"),
          _withDirectives(_createElementVNode("input", {
            "onUpdate:modelValue": _cache[5] || (_cache[5] = $event => (($props.settings.maxRetries) = $event)),
            type: "number",
            min: "0",
            max: "15",
            class: "input tabular"
          }, null, 512), [[_vModelText, $props.settings.maxRetries, void 0, { number: true }]])
        ]),
        _createElementVNode("div", { class: "field", style: { "margin-bottom": "0" } }, [
          _createElementVNode("label", null, "SSE 流式心跳保活 (秒, 0=关)"),
          _withDirectives(_createElementVNode("input", {
            "onUpdate:modelValue": $event => (($props.settings.streamKeepaliveSec) = $event),
            type: "number",
            min: "0",
            max: "120",
            class: "input tabular"
          }, null, 512), [[_vModelText, $props.settings.streamKeepaliveSec, void 0, { number: true }]])
        ]),
        _createElementVNode("div", { class: "field", style: { "margin-bottom": "0" } }, [
          _createElementVNode("label", null, "非流式响应缓存 (TTL 秒 / 开关)"),
          _createElementVNode("div", { class: "row", style: { gap: "8px" } }, [
            _createElementVNode("label", { class: "row", style: { gap: "5px", cursor: "pointer", "font-size": "12px", "white-space": "nowrap" } }, [
              _withDirectives(_createElementVNode("input", {
                "onUpdate:modelValue": $event => (($props.settings.responseCacheEnabled) = $event),
                type: "checkbox"
              }, null, 512), [[_vModelCheckbox, $props.settings.responseCacheEnabled]]),
              _createElementVNode("span", null, "开启")
            ]),
            _withDirectives(_createElementVNode("input", {
              "onUpdate:modelValue": $event => (($props.settings.responseCacheTtlSec) = $event),
              type: "number", min: "10", max: "86400", class: "input tabular", style: { flex: "1" }, title: "响应缓存 TTL（秒）"
            }, null, 512), [[_vModelText, $props.settings.responseCacheTtlSec, void 0, { number: true }]])
          ])
        ])
      ])
    ]),
    _createElementVNode("div", { class: "cph-fold", style: { "margin-bottom": "12px" } }, [
      _createElementVNode("button", {
        type: "button",
        class: "cph-fold-btn",
        onClick: () => { $setup.showAdvanced = !$setup.showAdvanced; }
      }, [
        _createElementVNode("span", null, _toDisplayString($setup.showAdvanced ? '▾ 收起超时毫秒、错误冷却与粘性高级微调' : '▸ 高级参数：超时毫秒、自动重试退避与异常冷却时长（可选）'), 1),
        _createElementVNode("span", { class: "text-muted mono", style: { "font-size": "11px" } }, _toDisplayString(Math.round(Number($props.settings.requestTimeoutMs || 60000)/1000)) + "s 超时 · 429冷 " + _toDisplayString($props.settings.rateLimitCooldownSec || 60) + "s", 1)
      ]),
      $setup.showAdvanced ? (_openBlock(), _createElementBlock("div", { key: 91, class: "cph-fold-body" }, [
        _createElementVNode("div", { class: "grid-3", style: { gap: "10px" } }, [
          _createElementVNode("div", _hoisted_7, [
            _createElementVNode("label", null, "粘性满载等待 (ms)"),
            _withDirectives(_createElementVNode("input", {
              "onUpdate:modelValue": _cache[2] || (_cache[2] = $event => (($props.settings.stickyBusyWaitMs) = $event)),
              type: "number", min: "0", max: "10000", class: "input tabular"
            }, null, 512), [[_vModelText, $props.settings.stickyBusyWaitMs, void 0, { number: true }]])
          ]),
          _createElementVNode("div", _hoisted_14, [
            _createElementVNode("label", null, "重试退避间隔 (ms)"),
            _withDirectives(_createElementVNode("input", {
              "onUpdate:modelValue": _cache[6] || (_cache[6] = $event => (($props.settings.retryDelayMs) = $event)),
              type: "number", min: "0", max: "10000", class: "input tabular"
            }, null, 512), [[_vModelText, $props.settings.retryDelayMs, void 0, { number: true }]])
          ]),
          _createElementVNode("div", _hoisted_18, [
            _createElementVNode("label", null, "非流式请求超时 (ms)"),
            _withDirectives(_createElementVNode("input", {
              "onUpdate:modelValue": _cache[9] || (_cache[9] = $event => (($props.settings.requestTimeoutMs) = $event)),
              type: "number", min: "5000", max: "1800000", step: "1000", class: "input tabular"
            }, null, 512), [[_vModelText, $props.settings.requestTimeoutMs, void 0, { number: true }]])
          ]),
          _createElementVNode("div", _hoisted_19, [
            _createElementVNode("label", null, "流式首包超时 (ms)"),
            _withDirectives(_createElementVNode("input", {
              "onUpdate:modelValue": _cache[10] || (_cache[10] = $event => (($props.settings.streamHeaderTimeoutMs) = $event)),
              type: "number", min: "5000", max: "1200000", step: "1000", class: "input tabular"
            }, null, 512), [[_vModelText, $props.settings.streamHeaderTimeoutMs, void 0, { number: true }]])
          ]),
          _createElementVNode("div", _hoisted_20, [
            _createElementVNode("label", null, "流式输出假死熔断 (ms)"),
            _withDirectives(_createElementVNode("input", {
              "onUpdate:modelValue": _cache[11] || (_cache[11] = $event => (($props.settings.streamIdleStallMs) = $event)),
              type: "number", min: "5000", max: "1800000", step: "1000", class: "input tabular"
            }, null, 512), [[_vModelText, $props.settings.streamIdleStallMs, void 0, { number: true }]])
          ]),
          _createElementVNode("div", _hoisted_21, [
            _createElementVNode("label", null, "429 限流冷却基数 (秒)"),
            _withDirectives(_createElementVNode("input", {
              "onUpdate:modelValue": _cache[12] || (_cache[12] = $event => (($props.settings.rateLimitCooldownSec) = $event)),
              type: "number", min: "1", max: "3600", class: "input tabular"
            }, null, 512), [[_vModelText, $props.settings.rateLimitCooldownSec, void 0, { number: true }]])
          ]),
          _createElementVNode("div", _hoisted_22, [
            _createElementVNode("label", null, "401/403 鉴权冷却 (秒)"),
            _withDirectives(_createElementVNode("input", {
              "onUpdate:modelValue": _cache[13] || (_cache[13] = $event => (($props.settings.authErrorCooldownSec) = $event)),
              type: "number", min: "5", max: "86400", class: "input tabular"
            }, null, 512), [[_vModelText, $props.settings.authErrorCooldownSec, void 0, { number: true }]])
          ]),
          _createElementVNode("div", _hoisted_23, [
            _createElementVNode("label", null, "通用异常冷却基数 (秒)"),
            _withDirectives(_createElementVNode("input", {
              "onUpdate:modelValue": _cache[14] || (_cache[14] = $event => (($props.settings.errorCooldownSec) = $event)),
              type: "number", min: "1", max: "3600", class: "input tabular"
            }, null, 512), [[_vModelText, $props.settings.errorCooldownSec, void 0, { number: true }]])
          ]),
          _createElementVNode("div", _hoisted_8, [
            _createElementVNode("label", _hoisted_9, [
              _withDirectives(_createElementVNode("input", {
                "onUpdate:modelValue": _cache[3] || (_cache[3] = $event => (($props.settings.stickyPreserveOnOverflow) = $event)),
                type: "checkbox"
              }, null, 512), [[_vModelCheckbox, $props.settings.stickyPreserveOnOverflow]]),
              _cache[19] || (_cache[19] = _createElementVNode("span", null, "溢出换号保留粘性", -1))
            ]),
            _createElementVNode("label", _hoisted_10, [
              _withDirectives(_createElementVNode("input", {
                "onUpdate:modelValue": _cache[4] || (_cache[4] = $event => (($props.settings.stickyScopeByApiKey) = $event)),
                type: "checkbox"
              }, null, 512), [[_vModelCheckbox, $props.settings.stickyScopeByApiKey]]),
              _cache[20] || (_cache[20] = _createElementVNode("span", null, "按 Key 隔离粘性", -1))
            ]),
            _createElementVNode("label", _hoisted_16, [
              _withDirectives(_createElementVNode("input", {
                "onUpdate:modelValue": _cache[7] || (_cache[7] = $event => (($props.settings.retryOn429) = $event)),
                type: "checkbox"
              }, null, 512), [[_vModelCheckbox, $props.settings.retryOn429]]),
              _cache[23] || (_cache[23] = _createElementVNode("span", null, "429 自动换号重试", -1))
            ]),
            _createElementVNode("label", _hoisted_17, [
              _withDirectives(_createElementVNode("input", {
                "onUpdate:modelValue": _cache[8] || (_cache[8] = $event => (($props.settings.retryOn5xx) = $event)),
                type: "checkbox"
              }, null, 512), [[_vModelCheckbox, $props.settings.retryOn5xx]]),
              _cache[24] || (_cache[24] = _createElementVNode("span", null, "5xx / 超时换号重试", -1))
            ])
          ])
        ])
      ])) : _createCommentVNode("", true)
    ])
  ]))
}
__sfc__.render = __render__;
return __sfc__;
}

export function create_ChannelPolicyPanel() {
const {
  ref,
  watch,
  createElementVNode: _createElementVNode,
  createCommentVNode: _createCommentVNode,
  toDisplayString: _toDisplayString,
  vModelSelect: _vModelSelect,
  withDirectives: _withDirectives,
  vModelText: _vModelText,
  openBlock: _openBlock,
  createElementBlock: _createElementBlock
} = globalThis.__CPH_RUNTIME__.vue;
const __sfc__ = {
  __name: 'ChannelPolicyPanel',
  props: {
  channelId: { type: String, required: true },
  config: { type: Object, required: true },
},
  emits: ['updated', 'notify'],
  setup(__props, { expose: __expose, emit: __emit }) {
  __expose();

const props = __props;
const emit = __emit;

const saving = ref(false);
const expanded = ref(false);
const form = ref({
  loadBalanceStrategy: props.config?.loadBalanceStrategy || 'expiry-first',
  defaultMaxConcurrency: Number(props.config?.defaultMaxConcurrency ?? 2),
  sessionAffinityTtlSec: Number(props.config?.sessionAffinityTtlSec ?? 1800),
  maxRetries: props.config?.maxRetries != null ? String(props.config.maxRetries) : '',
  maxAccountsPerProxy: props.config?.maxAccountsPerProxy != null ? String(props.config.maxAccountsPerProxy) : '',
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
      maxAccountsPerProxy: cfg.maxAccountsPerProxy != null ? String(cfg.maxAccountsPerProxy) : '',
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
    const rawMaxPx = String(form.value.maxAccountsPerProxy ?? '').trim();
    const res = await apiFetch(`/api/channels/${props.channelId}/config`, {
      method: 'PATCH',
      body: JSON.stringify({
        loadBalanceStrategy: form.value.loadBalanceStrategy,
        defaultMaxConcurrency: Number(form.value.defaultMaxConcurrency || 2),
        sessionAffinityTtlSec: Number(form.value.sessionAffinityTtlSec ?? 1800),
        maxRetries: rawRetry === '' ? null : Number(rawRetry),
        maxAccountsPerProxy: rawMaxPx === '' ? null : Number(rawMaxPx),
      }),
    });
    if (res?.config) {
      emit('updated', res.config);
    }
    emit('notify', `分舱 [${props.channelId}] 调度与代理上限策略已保存`);
  } catch (err) {
    emit('notify', err?.message || '保存分舱策略失败', 'error');
  } finally {
    saving.value = false;
  }
}

const __returned__ = { props, emit, saving, expanded, form, save, ref, watch }
Object.defineProperty(__returned__, '__isScriptSetup', { enumerable: false, value: true })
return __returned__
}

}
const _hoisted_1 = {
  class: "panel cph-pro-channel-policy",
  style: {"margin-bottom":"14px"}
}
const _hoisted_2 = {
  class: "panel-header",
  style: {"padding":"10px 16px"}
}
const _hoisted_3 = {
  class: "row",
  style: {"gap":"8px"}
}
const _hoisted_4 = { class: "pill blue tabular" }
const _hoisted_5 = { class: "pill tabular" }
const _hoisted_6 = ["disabled"]
const _hoisted_7 = {
  class: "panel-body",
  style: {"padding":"12px 16px"}
}
const _hoisted_8 = { class: "cph-pro-policy-grid", style: { "grid-template-columns": "repeat(auto-fit, minmax(175px, 1fr))" } }
const _hoisted_9 = {
  class: "field",
  style: {"margin-bottom":"0"}
}
const _hoisted_10 = {
  class: "field",
  style: {"margin-bottom":"0"}
}
const _hoisted_11 = {
  class: "field",
  style: {"margin-bottom":"0"}
}
const _hoisted_12 = {
  class: "field",
  style: {"margin-bottom":"0"}
}

function __render__(_ctx, _cache, $props, $setup, $data, $options) {
  const _stratLabel = { 'expiry-first': '快过期先耗', 'weighted-rr': '按账号权重', 'balance-first': '高余额优先', 'round-robin': '均衡轮询', 'least-load': '最低并发', 'least-latency': '最低延迟', 'priority-failover': '优先级主备', priority: '优先级主备' }[$setup.form.loadBalanceStrategy] || $setup.form.loadBalanceStrategy;
  return (_openBlock(), _createElementBlock("section", { class: "panel cph-pro-channel-policy", style: {"margin-bottom":"12px"} }, [
    _createElementVNode("div", { class: "panel-header", style: {"padding":"8px 14px","flex-wrap":"wrap",gap:"8px"} }, [
      _createElementVNode("div", { class: "row", style: {"flex-wrap":"wrap",gap:"6px 10px"} }, [
        _createElementVNode("strong", { style: {"font-size":"12.5px",color:"var(--ink)"} }, "同舱策略"),
        _createElementVNode("span", { class: $setup.form.loadBalanceStrategy === 'weighted-rr' ? "pill purple" : "pill blue", style: {"font-size":"11px"} }, _toDisplayString(_stratLabel), 1),
        _createElementVNode("span", { class: "pill tabular", style: {"font-size":"11px"} }, "并发 " + _toDisplayString($setup.form.defaultMaxConcurrency), 1),
        _createElementVNode("span", { class: "pill tabular", style: {"font-size":"11px"} }, "粘性 " + _toDisplayString(Number($setup.form.sessionAffinityTtlSec || 0) === 0 ? '关闭' : $setup.form.sessionAffinityTtlSec + 's'), 1),
        _createElementVNode("span", { class: "pill tabular", style: {"font-size":"11px"} }, "重试 " + _toDisplayString($setup.form.maxRetries === '' || $setup.form.maxRetries == null ? '全局' : $setup.form.maxRetries + '次'), 1),
        _createElementVNode("span", { class: "pill tabular", style: {"font-size":"11px"} }, "单IP上限 " + _toDisplayString($setup.form.maxAccountsPerProxy === '' || $setup.form.maxAccountsPerProxy == null ? '继承全局' : Number($setup.form.maxAccountsPerProxy) === 0 ? '不限' : $setup.form.maxAccountsPerProxy + '号'), 1)
      ]),
      _createElementVNode("div", _hoisted_3, [
        $setup.expanded ? _createElementVNode("button", {
          key: 0,
          type: "button",
          class: "btn primary sm",
          disabled: $setup.saving,
          onClick: $setup.save
        }, _toDisplayString($setup.saving ? '保存中...' : '保存策略'), 9, _hoisted_6) : _createCommentVNode("", true),
        _createElementVNode("button", {
          type: "button",
          class: "btn sm",
          onClick: () => { $setup.expanded = !$setup.expanded; }
        }, _toDisplayString($setup.expanded ? '收起 ▴' : '调整策略 ▾'), 1)
      ])
    ]),
    $setup.expanded ? (_openBlock(), _createElementBlock("div", { key: 1, class: "panel-body", style: {"padding":"12px 14px","border-top":"1px solid var(--border)"} }, [
      _createElementVNode("div", _hoisted_8, [
        _createElementVNode("div", _hoisted_9, [
          _cache[6] || (_cache[6] = _createElementVNode("label", null, "同舱选号策略", -1 /* CACHED */)),
          _withDirectives(_createElementVNode("select", {
            "onUpdate:modelValue": _cache[0] || (_cache[0] = $event => (($setup.form.loadBalanceStrategy) = $event)),
            class: "select"
          }, [...(_cache[5] || (_cache[5] = [
            _createElementVNode("option", { value: "expiry-first" }, "快过期积分优先 (FEFO)", -1 /* CACHED */),
            _createElementVNode("option", { value: "weighted-rr" }, "按账号权重分配 (Weighted-RR)", -1 /* CACHED */),
            _createElementVNode("option", { value: "balance-first" }, "剩余积分最多优先", -1 /* CACHED */),
            _createElementVNode("option", { value: "round-robin" }, "均衡轮询 (1:1)", -1 /* CACHED */),
            _createElementVNode("option", { value: "least-load" }, "最低实时并发优先", -1 /* CACHED */),
            _createElementVNode("option", { value: "least-latency" }, "最低实时延迟优先 (EWMA)", -1 /* CACHED */),
            _createElementVNode("option", { value: "priority-failover" }, "优先级主备顺位 (Priority)", -1 /* CACHED */)
          ]))], 512 /* NEED_PATCH */), [
            [_vModelSelect, $setup.form.loadBalanceStrategy]
          ])
        ]),
        _createElementVNode("div", _hoisted_10, [
          _cache[7] || (_cache[7] = _createElementVNode("label", null, "默认单号并发", -1 /* CACHED */)),
          _withDirectives(_createElementVNode("input", {
            "onUpdate:modelValue": _cache[1] || (_cache[1] = $event => (($setup.form.defaultMaxConcurrency) = $event)),
            type: "number",
            min: "1",
            max: "50",
            class: "input tabular"
          }, null, 512 /* NEED_PATCH */), [
            [
              _vModelText,
              $setup.form.defaultMaxConcurrency,
              void 0,
              { number: true }
            ]
          ])
        ]),
        _createElementVNode("div", _hoisted_11, [
          _cache[8] || (_cache[8] = _createElementVNode("label", null, "会话粘性 TTL (秒, 0=关)", -1 /* CACHED */)),
          _withDirectives(_createElementVNode("input", {
            "onUpdate:modelValue": _cache[2] || (_cache[2] = $event => (($setup.form.sessionAffinityTtlSec) = $event)),
            type: "number",
            min: "0",
            max: "86400",
            class: "input tabular"
          }, null, 512 /* NEED_PATCH */), [
            [
              _vModelText,
              $setup.form.sessionAffinityTtlSec,
              void 0,
              { number: true }
            ]
          ])
        ]),
        _createElementVNode("div", _hoisted_12, [
          _cache[9] || (_cache[9] = _createElementVNode("label", null, "最大重试次数 (留空继承)", -1 /* CACHED */)),
          _withDirectives(_createElementVNode("input", {
            "onUpdate:modelValue": _cache[3] || (_cache[3] = $event => (($setup.form.maxRetries) = $event)),
            type: "number",
            min: "0",
            max: "15",
            placeholder: "继承全局",
            class: "input tabular"
          }, null, 512 /* NEED_PATCH */), [
            [_vModelText, $setup.form.maxRetries]
          ])
        ]),
        _createElementVNode("div", _hoisted_12, [
          _cache[10] || (_cache[10] = _createElementVNode("label", null, "单 IP 最多账号 (留空继承, 0=不限)", -1 /* CACHED */)),
          _withDirectives(_createElementVNode("input", {
            "onUpdate:modelValue": _cache[4] || (_cache[4] = $event => (($setup.form.maxAccountsPerProxy) = $event)),
            type: "number",
            min: "0",
            max: "1000",
            placeholder: "继承全局",
            class: "input tabular"
          }, null, 512 /* NEED_PATCH */), [
            [_vModelText, $setup.form.maxAccountsPerProxy]
          ])
        ])
      ]),
      $setup.form.loadBalanceStrategy === 'weighted-rr'
        ? _createElementVNode("div", { style: {"margin-top":"10px","padding":"7px 10px","border-radius":"8px","background":"#f5f3ff","border":"1px solid #ddd6fe","font-size":"11.5px","color":"#5b21b6"} }, "平滑加权轮询已启用：按下方每个账号的「权重 (1-100)」精确比例分发流量（点击账号行内「权 X」徽章即可一键修改，且全局路由进入本分舱时自动生效）。")
        : _createCommentVNode("", true)
    ])) : _createCommentVNode("", true)
  ]))
}
__sfc__.render = __render__;
return __sfc__;
}


export function create_CustomApiHubView() {
const R0 = globalThis.__CPH_RUNTIME__;
const {
  defineComponent,
  ref,
  computed,
  watch,
  onMounted,
  createVNode: h,
  Fragment,
  normalizeClass: wt
} = R0.vue;
const zt = R0.apiFetch;
const St = R0.Icon;
const copyText = R0.copyToClipboard;

const CAPI_STRATEGIES = [
  { value: 'round-robin', short: '轮询均衡', label: 'Round-Robin 轮询（多端均衡摊派）' },
  { value: 'weighted-rr', short: '权重分配', label: 'Weighted-RR 按权重流量分配' },
  { value: 'least-latency', short: '低延迟优先', label: 'Least-Latency 实时延迟优先' },
  { value: 'least-used', short: '最空闲优先', label: 'Least-Used 最低并发占位优先' },
  { value: 'priority', short: '主备顺位', label: 'Priority 按 P 顺位主备兜底' },
];
const CAPI_KEY_STRATEGIES = [
  { value: 'round-robin', short: '轮询均衡', label: 'Round-Robin 轮询（每把 Key 均匀轮转）' },
  { value: 'weighted-rr', short: '按Key权重', label: 'Weighted-RR 按单把 Key 权重分配' },
  { value: 'least-latency', short: '低延迟Key', label: 'Least-Latency 最低延迟 Key/代理优先' },
  { value: 'priority', short: '主备顺位', label: 'Priority 顺位主备（先用 #1 再切 #2）' },
  { value: 'random', short: '随机打散', label: 'Random 随机打散（抗规律风控）' },
];
const CAPI_STICKY_OPTS = [
  { value: 0, label: '关闭粘性（每次独立轮询）' },
  { value: 300, label: '5 分钟粘性（同会话固定端点）' },
  { value: 1800, label: '30 分钟粘性' },
  { value: 7200, label: '2 小时粘性' },
];
const CAPI_PRESETS = [
  { label: 'DeepSeek', tag: '官方', prefix: 'DeepSeek', baseUrl: 'https://api.deepseek.com', proto: 'openai-chat', auth: 'bearer', models: 'deepseek-*' },
  { label: 'OpenAI 全协议', tag: '官方', prefix: 'OpenAI', baseUrl: 'https://api.openai.com/v1', proto: 'auto', auth: 'bearer', models: '' },
  { label: 'Anthropic', tag: '原生', prefix: 'Anthropic', baseUrl: 'https://api.anthropic.com', proto: 'anthropic-messages', auth: 'x-api-key', models: 'claude-*' },
  { label: 'OpenAI Responses', tag: 'Resp', prefix: 'OpenAI-Resp', baseUrl: 'https://api.openai.com/v1', proto: 'openai-responses', auth: 'bearer', models: '' },
  { label: 'OpenRouter', tag: '聚合', prefix: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', proto: 'openai-chat', auth: 'bearer', models: '' },
  { label: '硅基流动', tag: '国内', prefix: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', proto: 'openai-chat', auth: 'bearer', models: '' },
  { label: '商汤日日新', tag: '国内', prefix: '日日新', baseUrl: 'https://token.sensenova.cn/v1', proto: 'anthropic-messages', auth: 'auto', models: '' },
  { label: '火山方舟', tag: '国内', prefix: 'Ark', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', proto: 'openai-chat', auth: 'bearer', models: '' },
  { label: '智谱 GLM', tag: '国内', prefix: 'BigModel', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', proto: 'openai-chat', auth: 'bearer', models: 'glm-*' },
  { label: 'Moonshot Kimi', tag: '国内', prefix: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', proto: 'openai-chat', auth: 'bearer', models: 'moonshot-*,kimi-*' },
  { label: '通义百炼', tag: '国内', prefix: 'DashScope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', proto: 'openai-chat', auth: 'bearer', models: 'qwen*' },
  { label: 'Gemini 原生 (含 Imagen/Veo)', tag: 'Google', prefix: 'Gemini-Native', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', proto: 'google-gemini', auth: 'x-goog-api-key', models: 'gemini-*,imagen-*,veo-*' },
  { label: 'Gemini 兼容', tag: 'Google', prefix: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', proto: 'openai-chat', auth: 'bearer', models: 'gemini-*' },
  { label: 'OpenAI 生图/Sora', tag: '媒体', prefix: 'OpenAI-Media', baseUrl: 'https://api.openai.com/v1', proto: 'auto', auth: 'bearer', models: 'gpt-image-1,dall-e-3,sora-2' },
  { label: '硅基流动 生图/视频', tag: '媒体', prefix: 'SiliconFlow-Media', baseUrl: 'https://api.siliconflow.cn/v1', proto: 'auto', auth: 'bearer', models: 'black-forest-labs/FLUX.1-schnell,Kwai-Kolors/Kolors,Wan-AI/Wan2.2-T2V-A14B' },
  { label: '火山方舟 Seedream/Seedance', tag: '媒体', prefix: 'Ark-Media', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', proto: 'auto', auth: 'bearer', models: 'doubao-seedream-3-0-t2i-250415,doubao-seedance-1-0-pro-250528' },
  { label: '智谱 CogView/CogVideoX', tag: '媒体', prefix: 'BigModel-Media', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', proto: 'auto', auth: 'bearer', models: 'cogview-4,cogvideox-3' },
  { label: 'Groq', tag: '极速', prefix: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', proto: 'openai-chat', auth: 'bearer', models: '' },
  { label: 'NewAPI / OneAPI', tag: '中转', prefix: 'NewAPI', baseUrl: 'https://your-relay.example.com/v1', proto: 'auto', auth: 'bearer', models: '' },
  { label: 'Ollama 本地', tag: '本地', prefix: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', proto: 'openai-chat', auth: 'bearer', models: '' },
];

function fmtTokCompact(n) { return cphFmtAxis(n); }

function previewCustomApiUrl(rawBaseUrl, kind) {
  const trimmed = String(rawBaseUrl || '').trim();
  if (!trimmed) return '';
  const rawOverride = trimmed.endsWith('#');
  const withoutHash = rawOverride ? trimmed.slice(0, -1) : trimmed;
  const isGem = kind === 'google-gemini';
  const suffix = kind === 'auto' ? '/{chat/completions|responses|images/*|audio/*}' : isGem ? '/models/<model>:streamGenerateContent?alt=sse' : kind === 'anthropic-messages' ? '/messages' : kind === 'openai-responses' ? '/responses' : kind === 'models' ? '/models' : '/chat/completions';
  let parsed;
  try {
    parsed = new URL(withoutHash);
  } catch {
    const clean = withoutHash.replace(/\/+$/, '');
    if (!clean) return '';
    if (rawOverride && kind !== 'models') return clean;
    return /\/v\d+(?:beta\d*|alpha\d*)?(?:\/openai)?$/i.test(clean) ? `${clean}${suffix}` : `${clean}/${isGem ? 'v1beta' : 'v1'}${suffix}`;
  }
  const search = parsed.search || '';
  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (rawOverride && kind !== 'models') return `${parsed.origin}${pathname}${search}`;
  const endpointSuffixes = ['/chat/completions', '/messages', '/responses', '/images/generations', '/images/edits', '/models'];
  let rootPath = pathname;
  for (const suf of endpointSuffixes) {
    if (pathname.toLowerCase().endsWith(suf)) {
      if (
        (kind === 'openai-chat' && suf === '/chat/completions') ||
        (kind === 'anthropic-messages' && suf === '/messages') ||
        (kind === 'openai-responses' && suf === '/responses') ||
        (kind === 'models' && suf === '/models')
      ) {
        return `${parsed.origin}${pathname}${search}`;
      }
      rootPath = pathname.slice(0, -suf.length).replace(/\/+$/, '');
      break;
    }
  }
  const hasVersion = /\/v\d+(?:beta\d*|alpha\d*)?(?:\/openai)?$/i.test(rootPath);
  const prefix = hasVersion ? rootPath : (isGem ? `${rootPath}/v1beta` : `${rootPath}/v1`);
  return `${parsed.origin}${prefix}${suffix}${isGem ? '' : search}`;
}

let _rowUid = 1;
function parseMappingRows(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const rows = [];
  if (s.startsWith('{')) {
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj)) {
          if (String(k).trim() || String(v).trim()) rows.push({ id: _rowUid++, from: String(k).trim(), to: String(v).trim() });
        }
        return rows;
      }
    } catch {}
  }
  for (const part of s.split(/[,;\r\n]+/)) {
    const t = part.trim();
    if (!t) continue;
    const eq = t.indexOf('=');
    if (eq > 0) rows.push({ id: _rowUid++, from: t.slice(0, eq).trim(), to: t.slice(eq + 1).trim() });
  }
  return rows;
}
function serializeMappingRows(rows) {
  return (rows || [])
    .map((r) => ({ from: String(r.from || '').trim(), to: String(r.to || '').trim() }))
    .filter((r) => r.from && r.to)
    .map((r) => `${r.from}=${r.to}`)
    .join('\n');
}
function parseHeaderRows(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const rows = [];
  if (s.startsWith('{')) {
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj)) {
          rows.push({ id: _rowUid++, key: String(k).trim(), value: v == null ? '' : String(v).trim() });
        }
        return rows;
      }
    } catch {}
  }
  for (const line of s.split(/[\r\n]+/)) {
    const t = line.trim();
    const ci = t.indexOf(':');
    if (ci > 0) rows.push({ id: _rowUid++, key: t.slice(0, ci).trim(), value: t.slice(ci + 1).trim() });
  }
  return rows;
}
function serializeHeaderRows(rows) {
  const obj = {};
  for (const r of rows || []) {
    const k = String(r.key || '').trim();
    const v = String(r.value || '').trim();
    if (k && v) obj[k] = v;
  }
  return Object.keys(obj).length > 0 ? JSON.stringify(obj) : '';
}
function localGlobMatch(pattern, value) {
  const p = String(pattern || '').toLowerCase();
  const v = String(value || '').toLowerCase();
  if (p === '*' || p === v) return true;
  if (!p.includes('*')) return false;
  const esc = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${esc}$`, 'i').test(v);
}
function evalLocalMappingSandbox(supportedRaw, mappingRows, discovered, inputModel) {
  const target = String(inputModel || '').trim();
  if (!target) return null;
  const lowTarget = target.toLowerCase();
  const mapEntries = (mappingRows || []).map((r) => [String(r.from || '').trim(), String(r.to || '').trim()]).filter(([a, b]) => a && b);
  let mapped = target;
  let mappedBy = null;
  for (const [alias, to] of mapEntries) {
    if (alias.toLowerCase() === lowTarget) {
      mapped = to;
      mappedBy = `${alias} → ${to}`;
      break;
    }
  }
  if (!mappedBy) {
    for (const [alias, to] of mapEntries) {
      if (!alias.includes('*')) continue;
      const lowA = alias.toLowerCase();
      const idx = lowA.indexOf('*');
      const pre = lowA.slice(0, idx);
      const post = lowA.slice(idx + 1);
      if (lowTarget.startsWith(pre) && lowTarget.endsWith(post) && lowTarget.length >= pre.length + post.length) {
        const cap = target.slice(pre.length, post.length ? target.length - post.length : undefined);
        mapped = to.includes('*') ? to.replace('*', cap) : to;
        mappedBy = `${alias} → ${to}`;
        break;
      }
    }
  }
  let tier = 'wildcard';
  if (mapEntries.some(([a]) => a.toLowerCase() === lowTarget)) tier = 'exact';
  else if (mapEntries.some(([a]) => a.includes('*') && localGlobMatch(a, target))) tier = 'glob';
  else {
    const sup = String(supportedRaw || '').split(/[,，;\r\n]+/).map((x) => x.trim()).filter(Boolean);
    if (sup.length > 0) {
      if (sup.some((p) => p.toLowerCase() === lowTarget)) tier = 'exact';
      else if (sup.some((p) => p !== '*' && localGlobMatch(p, target))) tier = 'glob';
      else if (sup.some((p) => p === '*')) tier = 'wildcard';
      else tier = 'blocked';
    } else if ((discovered || []).some((d) => String(d || '').toLowerCase() === lowTarget)) {
      tier = 'discovered';
    }
  }
  return { tier, mapped, mappedBy };
}

function parseCurlOrConfig(rawText) {
  const txt = String(rawText || '').trim();
  if (!txt) return null;
  const normalized = txt.replace(/\\\s*\r?\n/g, ' ');
  const out = { customHeadersObj: {} };

  const urlMatch = normalized.match(/https?:\/\/[^\s'"`<>)]+/i);
  if (urlMatch) {
    let rawUrl = urlMatch[0];
    let proto = 'openai-chat';
    if (/\/messages\b/i.test(rawUrl)) proto = 'anthropic-messages';
    else if (/\/responses\b/i.test(rawUrl)) proto = 'openai-responses';
    rawUrl = rawUrl.replace(/\/(chat\/completions|messages|responses|models)(\?.*)?$/i, '');
    out.baseUrl = rawUrl;
    out.upstreamProtocol = proto;
    try {
      const host = new URL(rawUrl).hostname.replace(/^api\./i, '');
      out.prefix = host.split('.')[0] || 'CustomAPI';
    } catch {}
  }

  const keys = [];
  const authMatch = normalized.match(/(?:-H|--header)\s+['"]?Authorization\s*:\s*(?:Bearer\s+)?([^'"\s]+)['"]?/i);
  if (authMatch && authMatch[1] && !authMatch[1].startsWith('<') && !authMatch[1].startsWith('$')) {
    keys.push(authMatch[1].trim());
    out.authStyle = /Authorization\s*:\s*Bearer/i.test(authMatch[0]) ? 'bearer' : 'raw';
  }
  const xKeyMatch = normalized.match(/(?:-H|--header)\s+['"]?x-api-key\s*:\s*([^'"\s]+)['"]?/i);
  if (xKeyMatch && xKeyMatch[1] && !xKeyMatch[1].startsWith('<')) {
    keys.push(xKeyMatch[1].trim());
    out.authStyle = 'x-api-key';
    if (!out.upstreamProtocol || out.upstreamProtocol === 'openai-chat') out.upstreamProtocol = 'anthropic-messages';
  }
  const envKeyMatch = normalized.match(/(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|DEEPSEEK_API_KEY|API_KEY)\s*=\s*['"]?([^'"\s\r\n]+)['"]?/i);
  if (envKeyMatch && envKeyMatch[1]) keys.push(envKeyMatch[1].trim());
  const envBaseMatch = normalized.match(/(?:OPENAI_BASE_URL|OPENAI_API_BASE|ANTHROPIC_BASE_URL|BASE_URL)\s*=\s*['"]?(https?:\/\/[^'"\s\r\n]+)['"]?/i);
  if (envBaseMatch && envBaseMatch[1] && !out.baseUrl) {
    out.baseUrl = envBaseMatch[1].replace(/\/+$/, '');
  }
  if (keys.length === 0) {
    const skMatches = normalized.match(/\b(?:sk|rk|pk|key)-[A-Za-z0-9_-]{12,}/g) || [];
    for (const sk of skMatches) keys.push(sk);
  }
  if (keys.length > 0) out.apiKeysText = Array.from(new Set(keys)).join('\n');

  const hdrMatches = [...normalized.matchAll(/(?:-H|--header)\s+['"]([^:'"]+):\s*([^'"]+)['"]/gi)];
  for (const m of hdrMatches) {
    const hk = m[1].trim();
    const hv = m[2].trim();
    if (!/^(authorization|x-api-key|content-type|anthropic-version|accept|user-agent)$/i.test(hk)) {
      out.customHeadersObj[hk] = hv;
    }
  }
  const modelMatch = normalized.match(/"model"\s*:\s*"([^"]+)"/);
  if (modelMatch && modelMatch[1]) out.supportedModels = modelMatch[1].trim();
  return out;
}

return defineComponent({
  __name: 'CustomApiHubProView',
  props: { channel: {}, initialTab: {} },
  emits: ['notify', 'refresh-sidebar', 'open-global-proxies', 'open-global-settings', 'open-router', 'tab-change'],
  setup(props, { emit }) {
    const comps = R0.components || {};
    const tab = ref(['accounts', 'models', 'reports', 'logs'].includes(props.initialTab) ? props.initialTab : 'accounts');
    watch(() => props.initialTab, (v) => {
      if (['accounts', 'models', 'reports', 'logs'].includes(v) && tab.value !== v) tab.value = v;
    });
    function setTab(v) {
      tab.value = v;
      emit('tab-change', v);
    }

    const loading = ref(true);
    const loadError = ref('');
    const accounts = ref([]);
    const proxies = ref([]);
    const models = ref([]);
    const cfg = ref({ loadBalanceStrategy: 'round-robin', sessionAffinityTtlSec: 0, defaultMaxConcurrency: 10, maxRetries: null });
    const runtime = ref({ totalKeys: 0, healthyKeys: 0, cooledKeys: 0, todayRequests: 0, todaySuccessRate: 1, todayTokens: 0, avgLatencyMs: null, probedLatencyCount: 0, endpoints: [], linkedGlobalRoutes: [] });

    // Workbench filters, view mode & bulk selection
    const filterStatus = ref('all');
    const searchQ = ref('');
    const viewMode = ref('cards');
    const bulkMode = ref(false);
    const selectedIds = ref(new Set());
    const bulkProxyVal = ref('__direct__');
    const bulkBusy = ref(false);
    const showAdvPolicy = ref(false);
    const savingCfg = ref(false);
    const probingAll = ref(false);
    const copiedEp = ref(false);
    const busyMap = ref({});
    const setBusy = (k, v) => { busyMap.value = { ...busyMap.value, [k]: v }; };

    // Unified Endpoint Studio Modal (Create / Edit / Batch)
    const studioOpen = ref(false);
    const studioIsEdit = ref(false);
    const studioMode = ref('single');
    const studioTab = ref('conn');
    const studioSaving = ref(false);
    const studioShowCurl = ref(false);
    const curlPasteText = ref('');
    const detectingPre = ref(false);
    const preDetectResult = ref(null);
    const mappingSandboxInput = ref('');
    const batchMode = ref('merge');
    const studioForm = ref({
      id: '',
      name: '',
      baseUrl: '',
      upstreamProtocol: 'openai-chat',
      authStyle: 'auto',
      apiKeyMode: 'keep',
      apiKeysText: '',
      existingKeyCount: 0,
      existingMaskedKeys: [],
      existingDiscovered: [],
      proxyMode: 'direct',
      proxyId: '',
      supportedModels: '',
      mappingRows: [],
      headerRows: [],
      headersDirty: false,
      keyStrategy: 'round-robin',
      stripFields: '',
      extraBodyMode: 'default',
      extraBodyJson: '',
      extraBodyDirty: false,
      weight: 10,
      priority: 100,
      maxConcurrency: 10,
      timeoutMs: '',
      balanceEndpoint: '',
      autoPublish: true,
      fleetText: '',
    });

    // Key Pool Manager Drawer
    const keyPoolAccId = ref('');
    const keyPoolProbeBusy = ref(false);
    const keyPoolPruneBusy = ref(false);
    const keyPoolAppendOpen = ref(false);
    const keyPoolAppendText = ref('');
    const keyPoolAppendBusy = ref(false);
    const keyPoolSingleBusy = ref('');
    const keyPoolAutoAssignOpen = ref(false);
    const keyPoolAutoAssignIds = ref(new Set());
    const keyPoolAutoBusy = ref(false);
    const keyPoolSavingStrategy = ref(false);
    const keyPoolEditingFp = ref('');
    const keyPoolEditDraft = ref({ label: '', weight: 10, dailyReqLimit: '' });
    const keyPoolEndpoint = computed(() => (runtime.value.endpoints || []).find((e) => e.id === keyPoolAccId.value) || null);

    // Backup / Restore JSON Modal
    const backupModalOpen = ref(false);
    const backupTab = ref('export');
    const backupIncludeSecrets = ref(false);
    const backupExportJson = ref('');
    const backupBusy = ref(false);
    const backupImportText = ref('');

    // Interactive Test-Chat Modal
    const testModalOpen = ref(false);
    const testBusy = ref(false);
    const testForm = ref({ accountId: '', model: '', protocol: 'openai', keyIndex: '', maxTokens: 128, prompt: '请回复 OK 并简述你的模型身份。' });
    const testResult = ref(null);

    // Publish-to-Router Modal
    const showPublish = ref(false);
    const pubBusy = ref(false);
    const pubSyncing = ref(false);
    const pubAccountId = ref('');
    const pubSearch = ref('');
    const pubMode = ref('create-or-append');
    const pubPinAccount = ref(false);
    const pubPrefix = ref('');
    const pubSelected = ref(new Set());
    const pubAliasMap = ref({});

    // Snippets Modal
    const showSnippets = ref(false);
    const snipTab = ref('openai');
    const snipScope = ref('global');

    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3065';
    const meta = computed(() => props.channel?.meta || {
      id: 'custom-api', name: '自定义 API 直连', shortName: '自定义 API', badge: 'Custom Upstream',
      description: '独立多 API 池：统一走 /v1 全局智能路由，支持三协议互转与多 Key 轮询。',
      defaultMaxConcurrency: 10, authFields: [], activities: [],
    });

    const endpoints = computed(() => Array.isArray(runtime.value.endpoints) ? runtime.value.endpoints : []);
    const linkedRoutes = computed(() => Array.isArray(runtime.value.linkedGlobalRoutes) ? runtime.value.linkedGlobalRoutes : []);
    const enabledCount = computed(() => endpoints.value.filter((a) => a.enabled).length);
    const errorOrCoolCount = computed(() => endpoints.value.filter((e) => Boolean(e.lastError) || e.cooledKeys > 0 || (e.cooldownUntil && e.cooldownUntil > Date.now())).length);
    const boundProxyCount = computed(() => endpoints.value.filter((e) => e.proxyMode === 'bound').length);
    const totalKeys = computed(() => Math.max(Number(runtime.value.totalKeys || 0), endpoints.value.reduce((s, a) => s + Number(a.keyCount ?? 0), 0)));
    const healthyKeys = computed(() => Number(runtime.value.healthyKeys ?? totalKeys.value));
    const cooledKeys = computed(() => Number(runtime.value.cooledKeys ?? 0));
    const strategyMeta = computed(() => CAPI_STRATEGIES.find((s) => s.value === cfg.value.loadBalanceStrategy) || CAPI_STRATEGIES[0]);

    const filteredEndpoints = computed(() => {
      const words = searchQ.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
      const now = Date.now();
      return endpoints.value.filter((ep) => {
        if (filterStatus.value === 'enabled' && !ep.enabled) return false;
        if (filterStatus.value === 'disabled' && ep.enabled) return false;
        if (filterStatus.value === 'issue' && !(ep.lastError || ep.cooledKeys > 0 || (ep.cooldownUntil && ep.cooldownUntil > now))) return false;
        if (filterStatus.value === 'bound' && ep.proxyMode !== 'bound') return false;
        if (words.length) {
          const hay = [
            ep.name, ep.baseUrl, ep.upstreamProtocol, ep.proxyLabel, ep.supportedModels, ep.modelMapping,
            ...(ep.discoveredModels || []),
          ].join(' ').toLowerCase();
          if (!words.every(word => hay.includes(word))) return false;
        }
        return true;
      });
    });

    const parsedStudioKeys = computed(() => {
      const rows = new Map();
      for (const raw of String(studioForm.value.apiKeysText || '').split(/[\r\n]+/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const structured = /[|\t]/.test(line);
        for (const item of structured ? [line] : line.split(/[,，;；]+/)) {
          const key = item.split(/[|\t]/, 1)[0].trim();
          if (key && !rows.has(key)) rows.set(key, item.trim());
        }
      }
      return [...rows.values()];
    });
    const studioExtraBodyValidation = computed(() => {
      const s = String(studioForm.value.extraBodyJson || '').trim();
      if (!s) return { valid: true, empty: true, msg: '' };
      try {
        const obj = JSON.parse(s);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { valid: false, empty: false, msg: '必须为 JSON 对象（例如 {"temperature":0.7}）' };
        return { valid: true, empty: false, msg: `合法 JSON（${Object.keys(obj).length} 个参数）` };
      } catch (e) {
        return { valid: false, empty: false, msg: e.message || 'JSON 格式有误' };
      }
    });
    const studioUrlPreview = computed(() => {
      const b = String(studioForm.value.baseUrl || '').trim();
      if (!b) return null;
      return {
        chat: previewCustomApiUrl(b, studioForm.value.upstreamProtocol),
        models: previewCustomApiUrl(b, 'models'),
        rawOverride: b.endsWith('#'),
      };
    });
    const studioCandidateModels = computed(() => {
      const set = new Set();
      const out = [];
      const add = (m) => { const s = String(m || '').trim(); if (s && !set.has(s.toLowerCase())) { set.add(s.toLowerCase()); out.push(s); } };
      for (const m of (preDetectResult.value?.models || preDetectResult.value?.sampleModels || [])) add(m);
      for (const m of (studioForm.value.existingDiscovered || [])) add(m);
      return out;
    });
    const modelQuery = ref('');
    const modelLimit = ref(48);
    const visibleModels = computed(() => {
      const words = modelQuery.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
      return studioCandidateModels.value.filter(id => words.every(w => id.toLowerCase().includes(w)));
    });
    const mappingSandboxResult = computed(() => evalLocalMappingSandbox(
      studioForm.value.supportedModels,
      studioForm.value.mappingRows,
      studioCandidateModels.value,
      mappingSandboxInput.value
    ));

    const endpointByIdForQuickAdd = computed(() => endpoints.value.find(ep => ep.id === pubAccountId.value));
    const pubAvailableModels = computed(() => {
      const set = new Set();
      const out = [];
      const add = (id, src) => {
        const clean = String(id || '').trim();
        if (!clean || clean.includes('*') || set.has(clean.toLowerCase())) return;
        set.add(clean.toLowerCase());
        out.push({
          id: clean,
          src: src || '目录',
          routed: linkedRoutes.value.some(r =>
            String(r.unifiedModel).toLowerCase() === effectiveUnifiedName(clean).toLowerCase() &&
            (r.targets || []).some(t => t.channelId === 'custom-api' &&
              String(t.upstreamModel).toLowerCase() === clean.toLowerCase() &&
              (t.accountId || '') === (pubPinAccount.value ? pubAccountId.value : ''))
          ),
        });
      };
      if (pubAccountId.value) {
        const ep = endpoints.value.find((x) => x.id === pubAccountId.value);
        if (ep) {
          if (ep.catalog) { for (const m of ep.catalog) add(m.modelId, ep.name); return out; }
          for (const d of (ep.discoveredModels || [])) add(d, ep.name);
          for (const s of String(ep.supportedModels || '').split(/[,，;\r\n]+/)) add(s, '限定模型');
          for (const p of String(ep.modelMapping || '').split(/[,;\r\n]+/)) { const eq = p.indexOf('='); if (eq > 0) add(p.slice(0, eq), '映射别名'); }
        }
      } else {
        for (const m of models.value) if (m.enabled) add(m.modelId, '已同步目录');
        for (const ep of endpoints.value) {
          for (const d of (ep.discoveredModels || [])) add(d, ep.name);
        }
      }
      return out;
    });
    const pubFilteredModels = computed(() => {
      const q = pubSearch.value.trim().toLowerCase();
      return q ? pubAvailableModels.value.filter((m) => m.id.toLowerCase().includes(q)) : pubAvailableModels.value;
    });
    const credModalMode = ref('');
    const credModalAccount = ref(null);
    const nextProxyHint = ref(null);
    async function loadNextProxyHint() {
      try {
        const res = await fetchNextProxyPreview('custom-api');
        nextProxyHint.value = res || null;
      } catch {
        nextProxyHint.value = null;
      }
    }
    function openCredImport() {
      credModalAccount.value = null;
      credModalMode.value = 'import';
    }
    function openCredExport(ep) {
      credModalAccount.value = ep;
      credModalMode.value = 'export';
    }

    async function loadAll() {
      loadError.value = '';
      try {
        const [aRes, pRes, mRes, rRes] = await Promise.all([
          zt('/api/channels/custom-api/accounts'),
          zt('/api/proxies'),
          zt('/api/channels/custom-api/models'),
          zt('/api/channels/custom-api/runtime'),
        ]);
        accounts.value = aRes.accounts || [];
        proxies.value = pRes.proxies || [];
        models.value = mRes.models || [];
        if (rRes.config) cfg.value = { ...cfg.value, ...rRes.config };
        runtime.value = {
          totalKeys: rRes.totalKeys || 0,
          healthyKeys: rRes.healthyKeys ?? rRes.totalKeys ?? 0,
          cooledKeys: rRes.cooledKeys || 0,
          todayRequests: rRes.todayRequests || 0,
          todaySuccessRate: rRes.todaySuccessRate ?? 1,
          todayTokens: rRes.todayTokens || 0,
          avgLatencyMs: rRes.avgLatencyMs ?? null,
          probedLatencyCount: rRes.probedLatencyCount || 0,
          endpoints: rRes.endpoints || [],
          linkedGlobalRoutes: rRes.linkedGlobalRoutes || [],
        };
        emit('refresh-sidebar');
      } catch (err) {
        loadError.value = err.message || '加载自定义 API 数据失败';
        emit('notify', loadError.value, 'error');
      } finally {
        loading.value = false;
      }
    }

    async function savePolicy(nextStrategy, nextSticky, nextConc) {
      if (savingCfg.value) return;
      savingCfg.value = true;
      try {
        const cleanC = Math.min(50, Math.max(1, Math.round(Number(nextConc ?? cfg.value.defaultMaxConcurrency ?? 10))));
        const body = {
          loadBalanceStrategy: nextStrategy ?? cfg.value.loadBalanceStrategy,
          sessionAffinityTtlSec: Number(nextSticky ?? cfg.value.sessionAffinityTtlSec),
          defaultMaxConcurrency: cleanC,
        };
        const res = await zt('/api/channels/custom-api/config', { method: 'PATCH', body: JSON.stringify(body) });
        if (res.config) cfg.value = { ...cfg.value, ...res.config };
        const sm = CAPI_STRATEGIES.find((s) => s.value === cfg.value.loadBalanceStrategy);
        emit('notify', `调度策略已生效：${sm ? sm.short : cfg.value.loadBalanceStrategy}`);
        emit('refresh-sidebar');
      } catch (err) {
        emit('notify', err.message || '保存调度策略失败');
      } finally {
        savingCfg.value = false;
      }
    }

    let studioBaseline = '';
    let detectionId = 0;
    function startStudio() {
      studioBaseline = JSON.stringify(studioForm.value);
      modelQuery.value = '';
      modelLimit.value = 48;
      studioOpen.value = true;
    }
    function closeStudio() {
      if (studioSaving.value) return false;
      if ((curlPasteText.value.trim() || JSON.stringify(studioForm.value) !== studioBaseline) &&
          !window.confirm('端点配置尚未保存，确定放弃修改？')) return false;
      studioOpen.value = false;
      return true;
    }
    watch(studioOpen, open => {
      if (open) return;
      detectionId++;
      detectingPre.value = false;
      preDetectResult.value = null;
      curlPasteText.value = '';
      studioBaseline = '';
      studioForm.value.apiKeysText = '';
      studioForm.value.fleetText = '';
    }, { flush: 'sync' });
    function openCreateStudio(mode = 'single', preset = null) {
      studioIsEdit.value = false;
      studioMode.value = mode;
      studioTab.value = 'conn';
      studioShowCurl.value = false;
      curlPasteText.value = '';
      preDetectResult.value = null;
      mappingSandboxInput.value = '';
      const hasProxies = Array.isArray(proxies.value) && proxies.value.length > 0;
      if (hasProxies) void loadNextProxyHint();
      studioForm.value = {
        id: '',
        name: preset ? preset.prefix : '',
        baseUrl: preset ? preset.baseUrl : '',
        upstreamProtocol: preset ? preset.proto : 'openai-chat',
        authStyle: preset ? preset.auth : 'auto',
        apiKeyMode: 'replace',
        apiKeysText: '',
        existingKeyCount: 0,
        existingMaskedKeys: [],
        existingDiscovered: [],
        proxyMode: hasProxies ? 'auto' : 'direct',
        proxyId: '',
        supportedModels: preset ? preset.models : '',
        mappingRows: [],
        headerRows: [],
        headersDirty: false,
        keyStrategy: 'round-robin',
        stripFields: '',
        extraBodyMode: 'default',
        extraBodyJson: '',
        extraBodyDirty: false,
        weight: 10,
        priority: 100,
        maxConcurrency: Number(cfg.value.defaultMaxConcurrency || 10),
        timeoutMs: '',
        balanceEndpoint: '',
        autoPublish: true,
        fleetText: '',
      };
      startStudio();
    }

    function openEditStudio(ep, startTab = 'conn') {
      studioIsEdit.value = true;
      studioMode.value = 'single';
      studioTab.value = startTab;
      studioShowCurl.value = false;
      curlPasteText.value = '';
      preDetectResult.value = null;
      mappingSandboxInput.value = (ep.discoveredModels && ep.discoveredModels[0]) || '';
      studioForm.value = {
        id: ep.id,
        name: ep.name || '',
        baseUrl: ep.baseUrl || '',
        upstreamProtocol: ep.upstreamProtocol || 'openai-chat',
        authStyle: ep.authStyle || 'auto',
        apiKeyMode: 'keep',
        apiKeysText: '',
        existingKeyCount: ep.keyCount || 0,
        existingMaskedKeys: (ep.keyStatuses || []).map((k) => k.maskedKey),
        existingDiscovered: Array.isArray(ep.discoveredModels) ? [...ep.discoveredModels] : [],
        proxyMode: ep.proxyMode === 'bound' ? 'bound' : 'direct',
        proxyId: ep.proxyId || '',
        supportedModels: ep.supportedModels || '',
        mappingRows: parseMappingRows(ep.modelMapping),
        headerRows: parseHeaderRows(ep.customHeaders),
        headersDirty: false,
        keyStrategy: ep.keyStrategy || 'round-robin',
        stripFields: ep.stripFields || '',
        extraBodyMode: ep.extraBodyMode || 'default',
        extraBodyJson: ep.extraBodyJson || '',
        extraBodyDirty: false,
        weight: Number(ep.weight || 10),
        priority: Number(ep.priority ?? 100),
        maxConcurrency: Number(ep.maxConcurrency || 10),
        timeoutMs: ep.timeoutMs ? String(ep.timeoutMs) : '',
        balanceEndpoint: ep.balanceEndpoint || '',
        autoPublish: false,
        fleetText: '',
      };
      startStudio();
    }

    function applyStudioPreset(pr) {
      studioForm.value = {
        ...studioForm.value,
        name: studioForm.value.name && studioIsEdit.value ? studioForm.value.name : pr.prefix,
        baseUrl: pr.baseUrl,
        upstreamProtocol: pr.proto,
        authStyle: pr.auth,
        supportedModels: pr.models,
      };
      preDetectResult.value = null;
    }

    function applyCurlImport() {
      const parsed = parseCurlOrConfig(curlPasteText.value);
      if (!parsed || (!parsed.baseUrl && !parsed.apiKeysText)) {
        emit('notify', '未能从粘贴内容中识别出 http(s) 地址或 API Key');
        return;
      }
      const next = { ...studioForm.value };
      if (parsed.prefix && !studioIsEdit.value) next.name = parsed.prefix;
      if (parsed.baseUrl) next.baseUrl = parsed.baseUrl;
      if (parsed.upstreamProtocol) next.upstreamProtocol = parsed.upstreamProtocol;
      if (parsed.authStyle) next.authStyle = parsed.authStyle;
      if (parsed.apiKeysText) {
        next.apiKeysText = parsed.apiKeysText;
        if (studioIsEdit.value) next.apiKeyMode = 'append';
      }
      if (parsed.supportedModels) next.supportedModels = parsed.supportedModels;
      if (parsed.customHeadersObj && Object.keys(parsed.customHeadersObj).length > 0) {
        next.headerRows = Object.entries(parsed.customHeadersObj).map(([k, v]) => ({ id: _rowUid++, key: k, value: v }));
        next.headersDirty = true;
      }
      studioForm.value = next;
      preDetectResult.value = null;
      studioShowCurl.value = false;
      emit('notify', '已自动解析填入接口地址、协议与 API Key，可直接一键探测');
    }

    // A reply belongs only to the form and connection settings that initiated it.
    watch(() => {
      const f = studioForm.value;
      return [f.id, f.baseUrl, f.apiKeysText, f.apiKeyMode, f.proxyMode, f.proxyId, f.headerRows, f.balanceEndpoint, f.authStyle, f.upstreamProtocol];
    }, () => {
      detectionId++;
      detectingPre.value = false;
      preDetectResult.value = null;
    }, { deep: true, flush: 'sync' });
    async function runPrecheckDetect() {
      if (detectingPre.value) return;
      const f = studioForm.value;
      if (!f.baseUrl.trim()) {
        emit('notify', '请先填写 Base URL / 接口地址');
        return;
      }
      const seq = ++detectionId;
      detectingPre.value = true;
      preDetectResult.value = null;
      try {
        const hdrStr = f.headersDirty ? serializeHeaderRows(f.headerRows) : undefined;
        const res = await zt('/api/channels/custom-api/detect', {
          method: 'POST',
          body: JSON.stringify({
            accountId: studioIsEdit.value ? f.id : undefined,
            baseUrl: f.baseUrl.trim(),
            apiKey: (!studioIsEdit.value || f.apiKeyMode !== 'keep') ? f.apiKeysText : '',
            upstreamProtocol: f.upstreamProtocol,
            authStyle: f.authStyle,
            ...(hdrStr !== undefined ? { customHeaders: hdrStr } : {}),
            supportedModels: f.supportedModels,
            balanceEndpoint: f.balanceEndpoint,
            proxyMode: f.proxyMode,
            proxyId: f.proxyMode === 'bound' ? f.proxyId : null,
          }),
        });
        if (seq !== detectionId) return;
        preDetectResult.value = res;
        emit('notify', res.catalogOnly || res.modelsEndpointUnsupported ? res.message : res.ok ? `目录可读 (${res.latencyMs}ms · 发现 ${res.modelsCount} 个模型)` : `探测异常：${res.message}`);
      } catch (err) {
        if (seq !== detectionId) return;
        preDetectResult.value = { ok: false, message: err.message || '探测失败' };
        emit('notify', err.message || '探测失败');
      } finally {
        if (seq === detectionId) detectingPre.value = false;
      }
    }

    function applyDetectedProtocolAndAuth() {
      const r = preDetectResult.value;
      if (!r) return;
      if (r.detectedProtocol) studioForm.value.upstreamProtocol = r.detectedProtocol;
      if (r.detectedAuthStyle) studioForm.value.authStyle = r.detectedAuthStyle;
      preDetectResult.value = r; // Applying this result should keep its model list available.
      emit('notify', `已应用推荐协议 ${r.detectedProtocol} · 鉴权 ${r.detectedAuthStyle}`);
    }

    function toggleSupportedModelChip(modelId) {
      const list = String(studioForm.value.supportedModels || '').split(/[,，;\r\n]+/).map((x) => x.trim()).filter(Boolean);
      const idx = list.findIndex((x) => x.toLowerCase() === modelId.toLowerCase());
      if (idx >= 0) list.splice(idx, 1);
      else list.push(modelId);
      studioForm.value.supportedModels = list.join(', ');
    }
    function isModelInSupported(modelId) {
      return String(studioForm.value.supportedModels || '').split(/[,，;\r\n]+/).some((x) => x.trim().toLowerCase() === modelId.toLowerCase());
    }

    async function publishCreatedEndpoints(ids) {
      // Only the endpoints from this create operation, never the historical shared catalog.
      const candidates = new Map();
      let failures = 0;
      for (const id of ids) {
        const sync = await zt(`/api/channels/custom-api/accounts/${encodeURIComponent(id)}/sync-models`, { method: 'POST', body: '{}' }).catch(() => null);
        if (!sync) { failures++; continue; }
        for (const model of sync.discoveredModels || []) {
          const name = String(model).trim();
          if (name && !name.includes('*')) candidates.set(JSON.stringify([id, name.toLowerCase()]), { accountId: id, unifiedModel: name, upstreamModel: name });
        }
      }
      const note = failures ? ` · ${failures} 个端点同步失败，请手动重试` : '';
      if (!candidates.size) return ' · 没有可自动发布的模型' + note;
      const models = [...candidates.values()].slice(0, 40);
      const result = await zt('/api/channels/custom-api/publish-to-router', {
        method: 'POST', body: JSON.stringify({ models, pinAccount: true, mode: 'create-or-append' }),
      }).catch(() => null);
      if (!result) return ' · 自动发布失败，端点已保存，请手动发布' + note;
      const more = candidates.size > models.length ? ` · 另有 ${candidates.size - models.length} 个可手动发布` : '';
      return ` · 已发布 ${result.createdCount + result.appendedCount} · 跳过 ${result.skippedCount || 0}${more}${note}`;
    }

    async function submitStudio() {
      if (studioSaving.value) return;
      const f = studioForm.value;
      if (!studioIsEdit.value && studioMode.value === 'batch') {
        studioSaving.value = true;
        try {
          const payload = batchMode.value === 'fleet'
            ? { mode: 'fleet', fleetText: f.fleetText, weight: Number(f.weight || 10), maxConcurrency: Number(f.maxConcurrency || 10), proxyMode: f.proxyMode, proxyId: f.proxyMode === 'bound' ? f.proxyId : null }
            : {
                mode: batchMode.value,
                namePrefix: f.name.trim() || '自定义API',
                baseUrl: f.baseUrl.trim(),
                upstreamProtocol: f.upstreamProtocol,
                authStyle: f.authStyle,
                supportedModels: f.supportedModels.trim(),
                modelMapping: serializeMappingRows(f.mappingRows),
                customHeaders: serializeHeaderRows(f.headerRows),
                weight: Number(f.weight || 10),
                maxConcurrency: Number(f.maxConcurrency || 10),
                proxyMode: f.proxyMode,
                proxyId: f.proxyMode === 'bound' ? f.proxyId : null,
                apiKeysText: f.apiKeysText,
              };
          const res = await zt('/api/channels/custom-api/accounts/batch', { method: 'POST', body: JSON.stringify(payload) });
          const pubNote = f.autoPublish ? await publishCreatedEndpoints((res.accounts || []).map(a => a.id)) : '';
          const skipped = Number(res.skippedCount || 0);
          const failed = res.errors?.length || 0;
          emit('notify', `批量导入：创建 ${res.createdCount} 个端点 · 跳过 ${skipped} · 错误 ${failed}${pubNote}`);
          studioOpen.value = false;
          await loadAll();
        } catch (err) {
          emit('notify', err.message || '批量导入失败');
        } finally {
          studioSaving.value = false;
        }
        return;
      }

      if (!f.baseUrl.trim()) { emit('notify', '请填写 Base URL / 接口地址'); studioTab.value = 'conn'; return; }
      if (!studioIsEdit.value && parsedStudioKeys.value.length === 0) { emit('notify', '请至少输入 1 把 API Key'); studioTab.value = 'conn'; return; }
      if (studioIsEdit.value && f.apiKeyMode !== 'keep' && parsedStudioKeys.value.length === 0) { emit('notify', '请输入要追加或替换的 API Key，或切回「保持不变」'); studioTab.value = 'conn'; return; }
      if (!studioExtraBodyValidation.value.valid) { emit('notify', `附加请求体 JSON 有误：${studioExtraBodyValidation.value.msg}`); studioTab.value = 'adv'; return; }

      studioSaving.value = true;
      try {
        const mappingStr = serializeMappingRows(f.mappingRows);
        const headersStr = serializeHeaderRows(f.headerRows);
        const cleanName = f.name.trim() || (() => { try { return new URL(f.baseUrl.trim().replace(/#$/, '')).hostname.replace(/^api\./i, ''); } catch { return '自定义API'; } })();

        if (!studioIsEdit.value) {
          const creds = {
            baseUrl: f.baseUrl.trim(),
            apiKey: parsedStudioKeys.value.join('\n'),
            upstreamProtocol: f.upstreamProtocol,
            authStyle: f.authStyle,
            supportedModels: f.supportedModels.trim(),
            modelMapping: mappingStr,
            customHeaders: headersStr,
            weight: String(Math.min(100, Math.max(1, Math.round(Number(f.weight || 10))))),
            balanceEndpoint: f.balanceEndpoint.trim(),
            keyStrategy: f.keyStrategy || 'round-robin',
            stripFields: String(f.stripFields || '').trim(),
            extraBodyMode: f.extraBodyMode === 'override' ? 'override' : 'default',
            timeoutMs: f.timeoutMs ? String(f.timeoutMs).trim() : '',
            extraBodyJson: f.extraBodyJson.trim(),
          };
          const res = await zt('/api/channels/custom-api/accounts', {
            method: 'POST',
            body: JSON.stringify({
              name: cleanName,
              enabled: true,
              proxyMode: f.proxyMode,
              proxyId: f.proxyMode === 'bound' ? f.proxyId : null,
              maxConcurrency: Math.max(1, Number(f.maxConcurrency || 10)),
              priority: Number(f.priority ?? 100),
              credentials: creds,
            }),
          });
          const newId = res?.account?.id;
          const pubNote = f.autoPublish && newId ? await publishCreatedEndpoints([newId]) : '';
          emit('notify', `端点「${cleanName}」创建成功${pubNote}`);
        } else {
          const credsPatch = {
            baseUrl: f.baseUrl.trim(),
            upstreamProtocol: f.upstreamProtocol,
            authStyle: f.authStyle,
            keyStrategy: f.keyStrategy || 'round-robin',
            extraBodyMode: f.extraBodyMode === 'override' ? 'override' : 'default',
            weight: String(Math.min(100, Math.max(1, Math.round(Number(f.weight || 10))))),
          };
          const clearKeys = [];
          const setOrClear = (k, val) => {
            const s = String(val ?? '').trim();
            if (s) credsPatch[k] = s;
            else { credsPatch[k] = ''; clearKeys.push(k); }
          };
          setOrClear('supportedModels', f.supportedModels);
          setOrClear('modelMapping', mappingStr);
          setOrClear('balanceEndpoint', f.balanceEndpoint);
          setOrClear('timeoutMs', f.timeoutMs);
          setOrClear('stripFields', f.stripFields);
          if (f.headersDirty) setOrClear('customHeaders', headersStr);
          if (f.extraBodyDirty) setOrClear('extraBodyJson', f.extraBodyJson);
          if (f.apiKeyMode === 'replace') credsPatch.apiKey = parsedStudioKeys.value.join('\n');

          await zt(`/api/channels/custom-api/accounts/${f.id}`, {
            method: 'PATCH',
            body: JSON.stringify({
              name: cleanName,
              proxyMode: f.proxyMode,
              proxyId: f.proxyMode === 'bound' ? f.proxyId : null,
              maxConcurrency: Math.max(1, Number(f.maxConcurrency || 10)),
              priority: Number(f.priority ?? 100),
              credentials: credsPatch,
              clearCredentialKeys: clearKeys,
            }),
          });
          let keyNote = '';
          if (f.apiKeyMode === 'append') {
            const kRes = await zt(`/api/channels/custom-api/accounts/${f.id}/keys`, {
              method: 'POST',
              body: JSON.stringify({ action: 'append', apiKeysText: f.apiKeysText }),
            });
            keyNote = ` · 追加 ${kRes.addedCount || 0} 把 Key（共 ${kRes.totalKeys || 0} 把）`;
          }
          emit('notify', `端点「${cleanName}」配置已更新${keyNote}`);
        }
        studioOpen.value = false;
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '保存端点失败');
      } finally {
        studioSaving.value = false;
      }
    }

    async function toggleEndpointEnabled(ep) {
      setBusy(`${ep.id}:toggle`, true);
      try {
        await zt(`/api/channels/custom-api/accounts/${ep.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !ep.enabled }) });
        emit('notify', `[${ep.name}] 已${!ep.enabled ? '启用' : '停用'}`);
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '切换状态失败');
      } finally {
        setBusy(`${ep.id}:toggle`, false);
      }
    }
    async function probeSingleEndpoint(ep) {
      setBusy(`${ep.id}:probe`, true);
      try {
        const res = await zt('/api/channels/custom-api/activities/probe_balance/run', { method: 'POST', body: JSON.stringify({ accountId: ep.id }) });
        const r = res?.result || res || {};
        emit('notify', `[${ep.name}] ${r.message || (r.success ? '探测正常' : '探测失败')}`);
        await loadAll();
      } catch (err) {
        emit('notify', `[${ep.name}] 探测失败：${err.message}`);
      } finally {
        setBusy(`${ep.id}:probe`, false);
      }
    }
    async function cloneEndpoint(ep) {
      setBusy(`${ep.id}:clone`, true);
      try {
        const res = await zt(`/api/channels/custom-api/accounts/${ep.id}/clone`, { method: 'POST', body: '{}' });
        emit('notify', `已复制新端点「${res?.account?.name || ep.name + ' (副本)'}」`);
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '复制端点失败');
      } finally {
        setBusy(`${ep.id}:clone`, false);
      }
    }
    async function deleteEndpoint(ep) {
      if (!cphConfirmDanger(`确定删除自定义 API 端点「${ep.name}」及其 ${ep.keyCount || 0} 把密钥吗？此操作不可撤销。`)) return;
      setBusy(`${ep.id}:del`, true);
      try {
        await zt(`/api/channels/custom-api/accounts/${ep.id}`, { method: 'DELETE' });
        emit('notify', `已删除端点「${ep.name}」`);
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '删除端点失败');
      } finally {
        setBusy(`${ep.id}:del`, false);
      }
    }
    async function runProbeAll() {
      if (probingAll.value || endpoints.value.length === 0) return;
      probingAll.value = true;
      try {
        const res = await zt('/api/channels/custom-api/probe-all', { method: 'POST', body: '{}' });
        emit('notify', `端点探测通过 ${res.okCount}/${res.total}${res.unverifiedCount ? ` · ${res.unverifiedCount} 个待验证` : ''}${res.avgLatencyMs ? ` · 均延迟 ${res.avgLatencyMs}ms` : ''}`);
        await loadAll();
      } catch (err) {
        emit('notify', `测速失败：${err.message}`);
      } finally {
        probingAll.value = false;
      }
    }
    async function syncEndpointModels(ep) {
      setBusy(`${ep.id}:sync`, true);
      try {
        const res = await zt(`/api/channels/custom-api/accounts/${ep.id}/sync-models`, { method: 'POST', body: '{}' });
        emit('notify', `[${ep.name}] 模型同步完成：共 ${res.fetchedCount ?? (res.discoveredModels || []).length} 个（新增 ${res.addedCount || 0}）`);
        await loadAll();
      } catch (err) {
        emit('notify', `[${ep.name}] 同步失败：${err.message}`);
      } finally {
        setBusy(`${ep.id}:sync`, false);
      }
    }

    function toggleSelectId(id) {
      const s = new Set(selectedIds.value);
      s.has(id) ? s.delete(id) : s.add(id);
      selectedIds.value = s;
    }
    function selectAllFiltered(flag) {
      if (!flag) { selectedIds.value = new Set(); return; }
      selectedIds.value = new Set(filteredEndpoints.value.map((e) => e.id));
    }
    const visibleSelection = computed(() => filteredEndpoints.value.filter(ep => selectedIds.value.has(ep.id)).map(ep => ep.id));
    async function runBulkAction(action, extra = {}) {
      const ids = visibleSelection.value;
      if (!ids.length) return emit('notify', '当前筛选中没有选中的端点');
      if (bulkBusy.value) return;
      if (action === 'delete' && !cphConfirmDanger(`确定批量删除选中的 ${ids.length} 个端点及其全部密钥吗？`)) return;
      bulkBusy.value = true;
      try {
        const res = await zt('/api/channels/custom-api/accounts/batch', { method: 'POST', body: JSON.stringify({ accountIds: ids, action, ...extra }) });
        emit('notify', `批量操作已完成（影响 ${res.affected ?? ids.length} 个端点）`);
        selectedIds.value = new Set();
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '批量操作失败');
      } finally {
        bulkBusy.value = false;
      }
    }

    function openKeyPoolDrawer(epId, openAppend = false) {
      keyPoolAccId.value = epId;
      keyPoolAppendOpen.value = openAppend;
      keyPoolAppendText.value = '';
      keyPoolAutoAssignOpen.value = false;
      keyPoolEditingFp.value = '';
      keyPoolAutoAssignIds.value = new Set(proxies.value.filter((p) => p.probeOk !== false).map((p) => p.id));
    }
    async function savePoolKeyStrategy(accId, nextStrategy) {
      if (!accId || keyPoolSavingStrategy.value) return;
      keyPoolSavingStrategy.value = true;
      try {
        await zt(`/api/channels/custom-api/accounts/${accId}`, {
          method: 'PATCH',
          body: JSON.stringify({ credentials: { keyStrategy: nextStrategy } }),
        });
        const metaS = CAPI_KEY_STRATEGIES.find((x) => x.value === nextStrategy);
        emit('notify', `池内密钥调度已切换为：${metaS ? metaS.short : nextStrategy}`);
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '切换密钥调度策略失败');
      } finally {
        keyPoolSavingStrategy.value = false;
      }
    }
    async function updateSingleKeyProfile(accId, k, patch) {
      if (!accId || !k) return;
      keyPoolSingleBusy.value = k.fingerprint;
      try {
        await zt(`/api/channels/custom-api/accounts/${accId}/keys`, {
          method: 'POST',
          body: JSON.stringify({ action: 'update-profile', fingerprint: k.fingerprint, ...patch }),
        });
        emit('notify', `Key #${k.index + 1} 独立配置已生效`);
        keyPoolEditingFp.value = '';
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '更新单 Key 配置失败');
      } finally {
        keyPoolSingleBusy.value = '';
      }
    }
    async function runAutoAssignKeyProxies(accId, mode) {
      if (!accId || keyPoolAutoBusy.value) return;
      keyPoolAutoBusy.value = true;
      try {
        const pickedIds = Array.from(keyPoolAutoAssignIds.value);
        const res = await zt(`/api/channels/custom-api/accounts/${accId}/keys`, {
          method: 'POST',
          body: JSON.stringify({ action: 'auto-assign-proxies', mode, ...(mode !== 'clear-all' && pickedIds.length > 0 ? { proxyIds: pickedIds } : {}) }),
        });
        emit('notify', mode === 'clear-all' ? `已将 ${res.assignedCount} 把 Key 恢复为继承端点代理` : `已自动为 ${res.assignedCount} 把 Key 独立派发代理通道`);
        keyPoolAutoAssignOpen.value = false;
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '一键分配代理失败');
      } finally {
        keyPoolAutoBusy.value = false;
      }
    }
    async function openBackupModal(startTab = 'export') {
      backupTab.value = startTab;
      backupModalOpen.value = true;
      if (startTab === 'export') await loadBackupExport();
    }
    async function loadBackupExport() {
      backupBusy.value = true;
      try {
        const res = await zt(`/api/channels/custom-api/export?includeSecrets=${backupIncludeSecrets.value ? '1' : '0'}`);
        backupExportJson.value = JSON.stringify(res, null, 2);
      } catch (err) {
        emit('notify', err.message || '导出配置失败');
      } finally {
        backupBusy.value = false;
      }
    }
    function downloadBackupJson() {
      if (!backupExportJson.value || typeof document === 'undefined') return;
      const blob = new Blob([backupExportJson.value], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `custom-api-backup-${backupIncludeSecrets.value ? 'full' : 'masked'}-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      emit('notify', '已下载自定义 API 备份文件');
    }
    async function submitBackupImport() {
      if (backupBusy.value || !backupImportText.value.trim()) return;
      let parsed;
      try { parsed = JSON.parse(backupImportText.value); } catch (e) { emit('notify', `JSON 格式错误：${e.message}`); return; }
      const impCount = Array.isArray(parsed?.endpoints) ? parsed.endpoints.length : null;
      if (!cphConfirmDanger(`确定从备份 JSON 恢复导入${impCount != null ? ` ${impCount} 个` : ''}自定义 API 端点吗？同名端点配置与密钥将被导入内容覆盖/合并，请先确认已导出当前配置备份。`)) return;
      backupBusy.value = true;
      try {
        const res = await zt('/api/channels/custom-api/import-json', { method: 'POST', body: JSON.stringify(parsed) });
        emit('notify', `JSON 导入完成：成功 ${res.importedCount} 个${res.errorCount ? ` · 跳过 ${res.errorCount} 个（${(res.errors || []).slice(0, 2).join('; ')}）` : ''}`);
        if (res.importedCount > 0) {
          backupModalOpen.value = false;
          backupImportText.value = '';
          await loadAll();
        }
      } catch (err) {
        emit('notify', err.message || '导入失败');
      } finally {
        backupBusy.value = false;
      }
    }
    async function probeKeyPool(accId) {
      if (!accId || keyPoolProbeBusy.value) return;
      keyPoolProbeBusy.value = true;
      try {
        const res = await zt(`/api/channels/custom-api/accounts/${accId}/probe-keys`, { method: 'POST', body: '{}' });
        emit('notify', [`目录检测通过 ${res.healthyKeys}/${res.totalKeys}`, res.unverifiedKeys && `${res.unverifiedKeys} 把需对话验证`, res.invalidKeys && `${res.invalidKeys} 把返回 401`, res.skippedKeys && `跳过 ${res.skippedKeys} 把停用 Key`].filter(Boolean).join(' · '));
        await loadAll();
      } catch (err) {
        emit('notify', `密钥检测失败：${err.message}`);
      } finally {
        keyPoolProbeBusy.value = false;
      }
    }
    async function clearKeyPoolCooldown(accId, fp = '') {
      if (!accId) return;
      try {
        if (fp) {
          await zt(`/api/channels/custom-api/accounts/${accId}/keys`, { method: 'POST', body: JSON.stringify({ action: 'clear-cooldown', fingerprint: fp }) });
          emit('notify', '已解除该把 Key 的冷却状态');
        } else {
          await zt(`/api/channels/custom-api/accounts/${accId}/clear-cooldown`, { method: 'POST', body: '{}' });
          emit('notify', '已解除该端点及全部 Key 的冷却与错误状态');
        }
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '解冻失败');
      }
    }
    async function pruneDeadKeys(accId) {
      if (!accId || keyPoolPruneBusy.value) return;
      if (!cphConfirmDanger('确定从该端点密钥池中移除最近一次检测或请求返回 HTTP 401 的 Key 吗？')) return;
      keyPoolPruneBusy.value = true;
      try {
        const res = await zt(`/api/channels/custom-api/accounts/${accId}/prune-dead-keys`, { method: 'POST', body: '{}' });
        emit('notify', res.removedCount > 0 ? `已清理 ${res.removedCount} 把失效 Key，剩余 ${res.remainingKeys} 把` : (res.message || '无失效 Key 可清理'));
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '清理失效 Key 失败');
      } finally {
        keyPoolPruneBusy.value = false;
      }
    }
    async function appendKeysToPool(accId) {
      if (!accId || keyPoolAppendBusy.value || !keyPoolAppendText.value.trim()) return;
      keyPoolAppendBusy.value = true;
      try {
        const res = await zt(`/api/channels/custom-api/accounts/${accId}/keys`, { method: 'POST', body: JSON.stringify({ action: 'append', apiKeysText: keyPoolAppendText.value }) });
        emit('notify', `已追加 ${res.addedCount || 0} 把新 Key${res.duplicateCount ? `（自动跳过 ${res.duplicateCount} 把重复）` : ''}，当前共 ${res.totalKeys} 把`);
        keyPoolAppendText.value = '';
        keyPoolAppendOpen.value = false;
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '追加 Key 失败');
      } finally {
        keyPoolAppendBusy.value = false;
      }
    }
    async function probeSingleKey(accId, k) {
      if (!accId || keyPoolSingleBusy.value) return;
      keyPoolSingleBusy.value = k.fingerprint;
      try {
        const res = await zt(`/api/channels/custom-api/accounts/${accId}/keys`, { method: 'POST', body: JSON.stringify({ action: 'probe-one', fingerprint: k.fingerprint }) });
        emit('notify', res.skipped || res.catalogOnly ? res.error : res.ok ? `Key #${k.index + 1} 目录可读 (${res.latencyMs}ms · ${res.proxyLabel || 'direct'})` : `Key #${k.index + 1} 异常 [${res.proxyLabel || 'direct'}] (HTTP ${res.statusCode})：${res.error || ''}`);
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '单 Key 检测失败');
      } finally {
        keyPoolSingleBusy.value = '';
      }
    }
    async function removeSingleKey(accId, k) {
      if (!cphConfirmDanger(`确定从密钥池中移除 Key #${k.index + 1} (${k.maskedKey}) 吗？`)) return;
      keyPoolSingleBusy.value = k.fingerprint;
      try {
        const res = await zt(`/api/channels/custom-api/accounts/${accId}/keys`, { method: 'POST', body: JSON.stringify({ action: 'remove', fingerprint: k.fingerprint }) });
        emit('notify', `已移除 Key #${k.index + 1}，池内剩余 ${res.remainingKeys} 把`);
        await loadAll();
      } catch (err) {
        emit('notify', err.message || '移除失败');
      } finally {
        keyPoolSingleBusy.value = '';
      }
    }

    function openTestModal(ep, keyIdx = '', presetModel = '') {
      const firstDisc = (ep.discoveredModels && ep.discoveredModels[0]) || '';
      const firstSup = String(ep.supportedModels || '').split(/[,，;\r\n]+/).map((x) => x.trim()).find((x) => x && !x.includes('*')) || '';
      const defModel = presetModel || firstSup || firstDisc || (models.value.find((m) => m.enabled)?.modelId) || 'gpt-4o-mini';
      const lowDef = String(defModel || '').toLowerCase();
      const autoMediaProto = /^(?:sora|veo|kling|runway|luma|seedance|cogvideo|hailuo|vidu|pixverse|pika)|(?:minimax|hunyuan|step|grok|jimeng|wanx?)[-_./].*video|^wan[-_.]?2\.[12]/i.test(lowDef)
        ? 'videos'
        : /dall-e|gpt-image|flux|sdxl|sd-?3|stable-diffusion|imagen|kolors|cogview|recraft|ideogram|seedream|qwen-image|z-image|grok-.*image|midjourney/i.test(lowDef)
          ? 'images'
          : (ep.upstreamProtocol === 'anthropic-messages' ? 'anthropic' : ep.upstreamProtocol === 'openai-responses' ? 'responses' : 'openai');
      testForm.value = {
        accountId: ep.id,
        model: defModel,
        protocol: autoMediaProto,
        keyIndex: keyIdx === '' ? '' : String(keyIdx),
        maxTokens: 128,
        size: autoMediaProto === 'videos' ? '1280x720' : '1024x1024',
        seconds: '5',
        prompt: autoMediaProto === 'images' || autoMediaProto === 'videos' ? 'A serene sunrise over misty mountains, cinematic natural light' : '请回复 OK 并简述你的模型身份。',
      };
      testResult.value = null;
      testModalOpen.value = true;
    }
    const testVideoPolling = ref(false);
    async function pollTestVideoStatus() {
      const vid = testResult.value?.video?.id;
      if (!vid || testVideoPolling.value) return;
      testVideoPolling.value = true;
      try {
        const qs = new URLSearchParams({ channelId: 'custom-api', accountId: testForm.value.accountId || '', model: testForm.value.model || '' });
        const admTok = typeof localStorage !== 'undefined' ? (localStorage.getItem('cph_admin_token') || '') : '';
        const resp = await fetch(`/api/test-video/${encodeURIComponent(vid)}?${qs.toString()}`, {
          credentials: 'include',
          headers: admTok ? { Authorization: `Bearer ${admTok}` } : {},
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          emit('notify', data?.error?.message || `查询视频状态失败 (HTTP ${resp.status})`, 'error');
          return;
        }
        const st = String(data?.status || data?.state || 'in_progress').toLowerCase();
        const prog = Number(data?.progress ?? (st === 'completed' ? 100 : 0)) || 0;
        const done = st === 'completed' || st === 'succeeded' || st === 'success';
        testResult.value = {
          ...testResult.value,
          video: {
            ...testResult.value.video,
            status: done ? 'completed' : st,
            progress: prog,
            contentUrl: done ? (data?.b64_json ? `data:video/mp4;base64,${data.b64_json}` : (data?.video_url || data?.url || `/api/test-video/${encodeURIComponent(vid)}/content?${qs.toString()}`)) : '',
            raw: data,
          },
          fullReply: `视频任务 ${vid} · 状态: ${done ? 'completed' : st} (${prog}%)`,
        };
      } catch (err) {
        emit('notify', err?.message || '轮询失败', 'error');
      } finally {
        testVideoPolling.value = false;
      }
    }
    const testModalEndpoint = computed(() => endpoints.value.find((e) => e.id === testForm.value.accountId) || null);
    const testCandidateModels = computed(() => {
      const ep = testModalEndpoint.value;
      const set = new Set();
      const out = [];
      const add = (m) => { const s = String(m || '').trim(); if (s && !s.includes('*') && !set.has(s)) { set.add(s); out.push(s); } };
      if (ep) {
        for (const s of String(ep.supportedModels || '').split(/[,，;\r\n]+/)) add(s);
        for (const d of (ep.discoveredModels || [])) add(d);
      }
      for (const m of models.value) if (m.enabled) add(m.modelId);
      return out.slice(0, 60);
    });
    async function runInteractiveTestChat() {
      if (testBusy.value || !testForm.value.accountId) return;
      testBusy.value = true;
      testResult.value = null;
      try {
        const payload = {
          model: testForm.value.model.trim(),
          protocol: testForm.value.protocol,
          prompt: testForm.value.prompt,
          maxTokens: Number(testForm.value.maxTokens || 128),
          ...(testForm.value.protocol === 'images' || testForm.value.protocol === 'videos' ? { size: testForm.value.size || (testForm.value.protocol === 'videos' ? '1280x720' : '1024x1024') } : {}),
          ...(testForm.value.protocol === 'videos' ? { seconds: String(testForm.value.seconds || '5') } : {}),
          ...(testForm.value.keyIndex !== '' ? { keyIndex: Number(testForm.value.keyIndex) } : {}),
        };
        const res = await zt(`/api/channels/custom-api/accounts/${testForm.value.accountId}/test-chat`, { method: 'POST', body: JSON.stringify(payload) });
        testResult.value = res;
        emit('notify', res.ok ? `测试成功 (${res.latencyMs}ms · ${res.model})` : `测试失败 (HTTP ${res.statusCode})`);
        await loadAll();
      } catch (err) {
        testResult.value = { ok: false, statusCode: 500, latencyMs: 0, fullReply: err.message || '请求失败' };
        emit('notify', err.message || '实测请求失败');
      } finally {
        testBusy.value = false;
      }
    }

    function switchPublishSource(id) {
      pubAccountId.value = id;
      pubPinAccount.value = Boolean(id);
      pubSelected.value = new Set();
      pubAliasMap.value = {};
      pubSearch.value = '';
    }
    function openPublishModal(accId = '') {
      pubAccountId.value = accId;
      pubPinAccount.value = Boolean(accId);
      pubSearch.value = '';
      pubPrefix.value = '';
      pubAliasMap.value = {};
      const initial = new Set();
      for (const m of pubAvailableModels.value.slice(0, 30)) if (!m.routed) initial.add(m.id);

      pubSelected.value = initial;
      showPublish.value = true;
    }
    async function syncInPublish() {
      if (pubSyncing.value || endpoints.value.length === 0) return;
      const source = pubAccountId.value;
      pubSyncing.value = true;
      try {
        const res = pubAccountId.value
          ? await zt(`/api/channels/custom-api/accounts/${pubAccountId.value}/sync-models`, { method: 'POST', body: '{}' })
          : await zt('/api/channels/custom-api/models/sync', { method: 'POST', body: '{}' });
        emit('notify', `已拉取 ${res.fetchedCount || 0} 个模型（新增 ${res.addedCount || 0}）`);
        await loadAll();
        if (!showPublish.value || source !== pubAccountId.value) return;
        const available = new Set(pubAvailableModels.value.map(m => m.id));
        pubSelected.value = new Set([...pubSelected.value].filter(id => available.has(id)));
      } catch (err) {
        emit('notify', `同步模型失败：${err.message}`);
      } finally {
        pubSyncing.value = false;
      }
    }
    function effectiveUnifiedName(upstreamId) {
      const custom = String(pubAliasMap.value[upstreamId] || '').trim();
      if (custom) return custom;
      const pre = String(pubPrefix.value || '').trim();
      return pre ? `${pre}${upstreamId}` : upstreamId;
    }
    async function submitPublish() {
      const picked = Array.from(pubSelected.value);
      if (!picked.length || pubBusy.value || pubSyncing.value) return;
      const available = new Set(pubAvailableModels.value.map(m => m.id));
      if (picked.some(id => !available.has(id))) return emit('notify', '模型目录已变化，请重新选择');
      const shown = new Set(pubFilteredModels.value.map(m => m.id));
      const hidden = picked.filter(id => !shown.has(id)).length;
      if (hidden && !window.confirm(`已选 ${picked.length} 个模型，其中 ${hidden} 个不在当前筛选中。确定全部发布？`)) return;
      pubBusy.value = true;
      try {
        const payloadModels = picked.map((up) => ({ upstreamModel: up, unifiedModel: effectiveUnifiedName(up) }));
        const res = await zt('/api/channels/custom-api/publish-to-router', {
          method: 'POST',
          body: JSON.stringify({ accountId: pubAccountId.value || undefined, pinAccount: Boolean(pubAccountId.value && pubPinAccount.value), models: payloadModels, mode: pubMode.value }),
        });
        emit('notify', `已同步到 /v1 全局路由：新建 ${res.createdCount} · 追加 ${res.appendedCount} · 跳过 ${res.skippedCount}`);
        showPublish.value = false;
        await loadAll();
      } catch (err) {
        emit('notify', `发布失败：${err.message}`);
      } finally {
        pubBusy.value = false;
      }
    }
    function togglePubModel(id) {
      const s = new Set(pubSelected.value);
      s.has(id) ? s.delete(id) : s.add(id);
      pubSelected.value = s;
    }
    function selectPubFilter(kind) {
      if (kind === 'none') { pubSelected.value = new Set(); return; }
      const s = new Set();
      for (const m of pubFilteredModels.value) {
        if (kind === 'all' || (kind === 'unrouted' && !m.routed)) s.add(m.id);
      }
      pubSelected.value = s;
    }

    async function copyEndpoint() {
      const url = `${origin}/v1`;
      const ok = await copyText(url);
      emit('notify', ok ? `已复制全局统一入口 ${url}` : '复制失败');
      if (ok) { copiedEp.value = true; setTimeout(() => { copiedEp.value = false; }, 1800); }
    }
    async function copyAny(txt, label) {
      const ok = await copyText(txt);
      emit('notify', ok ? `已复制 ${label}` : '复制失败');
    }
    const snippetText = computed(() => {
      const ep = snipScope.value === 'custom' ? `${origin}/custom-api/v1` : `${origin}/v1`;
      const baseNoV1 = snipScope.value === 'custom' ? `${origin}/custom-api` : origin;
      const sampleModel = (linkedRoutes.value[0] && linkedRoutes.value[0].unifiedModel) || (models.value.find((m) => m.enabled)?.modelId) || 'deepseek-chat';
      if (snipTab.value === 'openai') return `curl -X POST "${ep}/chat/completions" \\\n  -H "Authorization: Bearer <你的网关 API Key>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${sampleModel}","stream":true,"messages":[{"role":"user","content":"你好"}]}'`;
      if (snipTab.value === 'anthropic') return `curl -X POST "${ep}/messages" \\\n  -H "x-api-key: <你的网关 API Key>" \\\n  -H "anthropic-version: 2023-06-01" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${sampleModel}","max_tokens":1024,"stream":true,"messages":[{"role":"user","content":"你好"}]}'`;
      if (snipTab.value === 'responses') return `curl -X POST "${ep}/responses" \\\n  -H "Authorization: Bearer <你的网关 API Key>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${sampleModel}","stream":true,"input":"你好"}'`;
      if (snipTab.value === 'python') return `from openai import OpenAI\nclient = OpenAI(base_url="${ep}", api_key="<你的网关 API Key>")\nprint(client.chat.completions.create(model="${sampleModel}", messages=[{"role":"user","content":"你好"}]).choices[0].message.content)`;
      return `export ANTHROPIC_BASE_URL="${baseNoV1}"\nexport ANTHROPIC_AUTH_TOKEN="<你的网关 API Key>"\nexport OPENAI_BASE_URL="${ep}"\nexport OPENAI_API_KEY="<你的网关 API Key>"`;
    });

    onMounted(loadAll);

    const latTone = (ms) => (ms == null ? '' : ms <= 280 ? 'green' : ms <= 800 ? 'amber' : 'red');
    const protoBadge = (p) => p === 'auto' ? '全协议' : p === 'anthropic-messages' ? 'Anthropic' : p === 'openai-responses' ? 'Responses' : p === 'google-gemini' ? 'Gemini' : 'OpenAI';
    const keyStrategyShort = (s) => (CAPI_KEY_STRATEGIES.find((x) => x.value === s)?.short) || '轮询';
    const epHealthDot = (ep) => !ep.enabled ? 'off' : (ep.lastError || (ep.keyCount > 0 && ep.healthyKeys === 0)) ? 'err' : ep.cooledKeys > 0 ? 'warn' : 'ok';

    function renderQuickAdd(ep, modelId) {
      const model = models.value.find(m => m.modelId === modelId) || { modelId };
      const added = linkedRoutes.value.some(r => r.unifiedModel.toLowerCase() === modelId.toLowerCase() &&
        r.targets.some(t => t.channelId === 'custom-api' && t.accountId === ep.id && t.upstreamModel === modelId));
      return h(AddRoute, { channel: 'custom-api', model, endpoints: [ep], added,
        onNotify: msg => emit('notify', msg), onRefresh: loadAll });
    }

    function renderEndpointCard(ep) {
      const ks = Array.isArray(ep.keyStatuses) ? ep.keyStatuses : [];
      const disc = ep.catalog?.map(m => m.modelId) ?? ep.discoveredModels ?? [];
      const mapCount = parseMappingRows(ep.modelMapping).length;
      const dot = epHealthDot(ep);
      const isSel = selectedIds.value.has(ep.id);

      return h('article', { key: 'ep-' + ep.id, class: wt(['cph-capi-card', { disabled: !ep.enabled, selected: isSel }]) }, [
        h('div', { class: 'cph-capi-card-head' }, [
          h('div', { class: 'cph-capi-card-id' }, [
            bulkMode.value ? h('input', { type: 'checkbox', checked: isSel, style: { cursor: 'pointer', 'margin-right': '2px' }, onChange: () => toggleSelectId(ep.id) }) : null,
            h('span', { class: `cph-capi-dot ${dot}`, title: dot === 'ok' ? '健康运行中' : dot === 'warn' ? '部分 Key 冷却中' : dot === 'err' ? '最近请求报错或全部 Key 冷却' : '已停用' }),
            h('strong', { class: 'cph-capi-name', title: ep.name }, ep.name),
            h('button', {
              type: 'button',
              role: 'switch',
              'aria-checked': String(Boolean(ep.enabled)),
              class: wt(['cph-capi-switch', { on: ep.enabled }]),
              disabled: Boolean(busyMap.value[`${ep.id}:toggle`]),
              title: ep.enabled ? '点击停用端点' : '点击启用端点',
              onClick: () => toggleEndpointEnabled(ep),
            }, [h('span', { class: 'cph-capi-switch-thumb' })]),
          ]),
          h('div', { class: 'cph-capi-badges' }, [
            h('span', { class: 'pill blue', style: { 'font-size': '10.5px' } }, protoBadge(ep.upstreamProtocol)),
            ep.latencyMs != null ? h('span', { class: wt(['pill mono', latTone(ep.latencyMs)]), style: { 'font-size': '10.5px' } }, `${ep.latencyMs}ms`) : null,
            h('span', { class: wt(['pill', ep.proxyMode === 'bound' ? 'purple' : '']), style: { 'font-size': '10.5px' }, title: ep.proxyMode === 'bound' ? `代理强绑：${ep.proxyLabel}` : '服务器直连' }, ep.proxyMode === 'bound' ? `代理·${ep.proxyLabel}` : '直连'),
          ]),
        ]),
        h('div', { class: 'cph-capi-url-row' }, [
          h('span', { class: 'mono cph-capi-url', title: ep.baseUrl }, ep.baseUrl || '未填写 Base URL'),
          ep.baseUrl ? h('button', { type: 'button', class: 'cph-mini-icon-btn', title: '复制 Base URL', onClick: () => copyAny(ep.baseUrl, 'Base URL') }, [h(St, { name: 'copy', size: 12 })]) : null,
        ]),
        h('div', { class: 'cph-capi-meta-row tabular' }, [
          h('span', null, `并发 ${ep.inFlight || 0}/${ep.maxConcurrency || 10}`),
          h('span', null, `权重 ${ep.weight || 10} · P${ep.priority ?? 100}`),
          h('span', null, `今日 ${ep.todayRequests || 0}次 (${cphRateText(ep.todaySuccessRate, ep.todayRequests)}) · ${fmtTokCompact(ep.todayTokens)} tok`),
          ep.remainCredits != null ? h('span', { class: 'pill green', style: { 'font-size': '10.5px', padding: '0 6px' } }, `余额 ${ep.remainCredits}`) : null,
          ep.dedicatedProxyKeys > 0 ? h('span', { class: 'pill purple', style: { 'font-size': '10.5px', padding: '0 6px', cursor: 'pointer' }, title: '点击管理每把 Key 的独立代理通道', onClick: () => openKeyPoolDrawer(ep.id, false) }, `🌐 独享代理 ${ep.dedicatedProxyKeys}/${ep.keyCount} Key`) : null,
          ep.keyCount > 1 && ep.keyStrategy && ep.keyStrategy !== 'round-robin' ? h('span', { class: 'pill blue', style: { 'font-size': '10.5px', padding: '0 6px', cursor: 'pointer' }, onClick: () => openKeyPoolDrawer(ep.id, false) }, `池:${keyStrategyShort(ep.keyStrategy)}`) : null,
          ep.routeCount > 0 ? h('span', { class: 'pill blue', style: { 'font-size': '10.5px', padding: '0 6px', cursor: 'pointer' }, onClick: () => emit('open-router') }, `入 /v1 · ${ep.routeCount}`) : null,
          mapCount > 0 ? h('span', { class: 'pill amber', style: { 'font-size': '10.5px', padding: '0 6px', cursor: 'pointer' }, onClick: () => openEditStudio(ep, 'models') }, `映射 ${mapCount} 条`) : null,
        ]),
        h('div', { class: 'cph-capi-keys-strip' }, [
          ...ks.slice(0, 6).map((k) => {
            const hasOwnPx = k.proxyMode === 'bound' || k.proxyMode === 'direct';
            const tagName = k.label ? `#${k.index + 1} ${k.label}` : `#${k.index + 1}`;
            const pxIcon = k.proxyMode === 'bound' ? '🌐' : k.proxyMode === 'direct' ? '⚡' : '';
            const stateTxt = !k.enabled ? '停用' : k.dailyLimited ? '日限' : k.inCooldown ? k.cooldownRemainingSec + 's'
              : !k.lastStatus ? '待验证' : k.lastError ? '异常' : k.lastStatus >= 400 ? 'HTTP ' + k.lastStatus
              : k.lastLatencyMs ? k.lastLatencyMs + 'ms' : '正常';
            return h('button', {
              key: k.fingerprint,
              type: 'button',
              class: wt(['cph-key-chip mono', !k.enabled || !k.lastStatus ? 'muted' : k.dailyLimited || k.inCooldown ? 'cool' : (k.lastStatus >= 400 || k.lastError ? 'bad' : 'ok')]),
              title: `${tagName} (${k.maskedKey}) · 出口: ${k.proxyLabel || '继承'} · 权重 ${k.weight || 10}${k.dailyReqLimit ? ` · 今日 ${k.todayRequests}/${k.dailyReqLimit}` : ''} · 成功 ${k.successCount}/失败 ${k.failCount}${k.lastError ? ' · ' + k.lastError : ''}`,
              onClick: () => openKeyPoolDrawer(ep.id, false),
            }, `${tagName}${pxIcon ? ' ' + pxIcon : ''} ${stateTxt}`);
          }),
          ks.length > 6 ? h('button', { type: 'button', class: 'cph-key-chip', onClick: () => openKeyPoolDrawer(ep.id, false) }, `+${ks.length - 6} 把`) : null,
          h('button', { type: 'button', class: 'cph-key-chip add', title: '向该端点密钥池追加新 Key（不覆盖旧 Key）', onClick: () => openKeyPoolDrawer(ep.id, true) }, '+ 加 Key'),
        ]),
        disc.length > 0 ? h('div', { class: 'cph-capi-model-chips' }, [
          ...disc.slice(0, 5).map(mId => h('span', { key: mId, class: 'row', style: { gap: '3px', maxWidth: '100%', flexWrap: 'wrap' } }, [
            h('button', { type: 'button', class: 'cph-capi-mchip mono', title: `点击立即实测模型 ${mId}`, onClick: () => openTestModal(ep, '', mId) }, mId),
            renderQuickAdd(ep, mId),
          ])),
          disc.length > 5 ? h('button', { type: 'button', class: 'cph-capi-mchip more', onClick: () => openPublishModal(ep.id) }, `+${disc.length - 5} 模型`) : null,
        ]) : h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, ep.supportedModels ? `限定模型范围：${ep.supportedModels}` : '暂无具体模型，点击「模型」拉取端点清单'),
        ep.lastError ? h('div', { class: 'cph-capi-err-bar' }, [
          h('span', { class: 'cph-capi-err-text', title: ep.lastError }, `⚠ ${ep.lastError}`),
          h('button', { type: 'button', class: 'btn sm', style: { height: '22px', 'font-size': '11px', padding: '0 7px', 'flex-shrink': '0' }, onClick: () => clearKeyPoolCooldown(ep.id) }, '清错解冻'),
        ]) : null,
        h('div', { class: 'cph-capi-card-foot' }, [
          h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'wrap' } }, [
            h('button', { type: 'button', class: 'btn primary sm', style: { height: '27px', 'font-size': '11.5px' }, onClick: () => openTestModal(ep) }, [h(St, { name: 'play', size: 11 }), ' 实测对话']),
            h('button', { type: 'button', class: 'btn sm', style: { height: '27px', 'font-size': '11.5px' }, onClick: () => openKeyPoolDrawer(ep.id, false) }, [h(St, { name: 'key', size: 11 }), ` 密钥 (${ep.keyCount || 0})`]),
            h('button', { type: 'button', class: 'btn sm', style: { height: '27px', 'font-size': '11.5px' }, disabled: Boolean(busyMap.value[`${ep.id}:sync`]), onClick: () => syncEndpointModels(ep) }, [h(St, { name: 'refresh', size: 11 }), busyMap.value[`${ep.id}:sync`] ? ' 同步中' : ` 模型 (${disc.length})`]),
            h('button', { type: 'button', class: 'btn sm', style: { height: '27px', 'font-size': '11.5px' }, onClick: () => openPublishModal(ep.id) }, [h(St, { name: 'route', size: 11 }), ' 入 /v1']),
          ]),
          h('div', { class: 'row', style: { gap: '4px', 'flex-shrink': '0' } }, [
            h('button', { type: 'button', class: 'btn ghost sm', style: { height: '27px', 'font-size': '11.5px', padding: '0 7px' }, disabled: Boolean(busyMap.value[`${ep.id}:probe`]), title: '探测连通性、延迟与余额', onClick: () => probeSingleEndpoint(ep) }, busyMap.value[`${ep.id}:probe`] ? '测活中…' : '测活'),
            h('button', { type: 'button', class: 'btn ghost sm', style: { height: '27px', 'font-size': '11.5px', padding: '0 7px' }, title: '编辑连接、映射与请求头', onClick: () => openEditStudio(ep, 'conn') }, [h(St, { name: 'edit', size: 12 }), ' 编辑']),
            h('button', { type: 'button', class: 'btn ghost sm', style: { height: '27px', 'font-size': '11.5px', padding: '0 7px' }, title: '单独导出该端点凭证供他人导入使用', onClick: () => openCredExport(ep) }, [h(St, { name: 'upload', size: 12 }), ' 导出']),
            h('button', { type: 'button', class: 'btn ghost sm', style: { height: '27px', 'font-size': '11.5px', padding: '0 7px' }, disabled: Boolean(busyMap.value[`${ep.id}:clone`]), title: '复制当前端点配置与密钥为新端点', onClick: () => cloneEndpoint(ep) }, [h(St, { name: 'copy', size: 12 })]),
            h('button', { type: 'button', class: 'btn ghost sm text-rose', style: { height: '27px', 'font-size': '11.5px', padding: '0 7px' }, disabled: Boolean(busyMap.value[`${ep.id}:del`]), title: '删除端点', onClick: () => deleteEndpoint(ep) }, [h(St, { name: 'trash', size: 12 })]),
          ]),
        ]),
      ]);
    }

    function renderCompactTable() {
      return h('div', { class: 'panel', style: { overflow: 'hidden' } }, [
        h('div', { class: 'table-wrap' }, [
          h('table', { class: 'cph-capi-table' }, [
            h('thead', null, [
              h('tr', null, [
                bulkMode.value ? h('th', { style: { width: '32px' } }, [
                  h('input', { type: 'checkbox', checked: filteredEndpoints.value.length > 0 && filteredEndpoints.value.every((e) => selectedIds.value.has(e.id)), onChange: (ev) => selectAllFiltered(ev.target.checked) }),
                ]) : null,
                h('th', null, '端点名称与接口'),
                h('th', null, '协议 / 代理'),
                h('th', null, '密钥池'),
                h('th', null, '延迟 / 流量'),
                h('th', null, '状态'),
                h('th', { style: { 'text-align': 'right' } }, '快捷操作'),
              ]),
            ]),
            h('tbody', null, filteredEndpoints.value.map((ep) => h('tr', { key: 'row-' + ep.id }, [
              bulkMode.value ? h('td', null, [h('input', { type: 'checkbox', checked: selectedIds.value.has(ep.id), onChange: () => toggleSelectId(ep.id) })]) : null,
              h('td', null, [
                h('div', { class: 'row', style: { gap: '6px' } }, [
                  h('span', { class: `cph-capi-dot ${epHealthDot(ep)}` }),
                  h('strong', { style: { 'font-size': '13px' } }, ep.name),
                ]),
                h('div', { class: 'mono text-muted', style: { 'font-size': '11px', 'max-width': '280px', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }, title: ep.baseUrl }, ep.baseUrl),
              ]),
              h('td', null, [
                h('div', { class: 'row', style: { gap: '4px', 'flex-wrap': 'wrap' } }, [
                  h('span', { class: 'pill blue', style: { 'font-size': '10.5px' } }, protoBadge(ep.upstreamProtocol)),
                  h('span', { class: wt(['pill', ep.proxyMode === 'bound' ? 'purple' : '']), style: { 'font-size': '10.5px' } }, ep.proxyMode === 'bound' ? ep.proxyLabel : '直连'),
                ]),
              ]),
              h('td', { class: 'tabular' }, [
                h('button', { type: 'button', class: 'btn sm', style: { height: '24px', 'font-size': '11px' }, onClick: () => openKeyPoolDrawer(ep.id, false) }, `${ep.healthyKeys}/${ep.keyCount} 把${ep.cooledKeys ? ` (❄${ep.cooledKeys})` : ''}`),
              ]),
              h('td', { class: 'tabular' }, [
                h('div', { class: 'mono', style: { 'font-size': '12px' } }, ep.latencyMs != null ? `${ep.latencyMs}ms` : '—'),
                h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, `${ep.todayRequests || 0}次 · ${fmtTokCompact(ep.todayTokens)}`),
              ]),
              h('td', null, [
                h('button', { type: 'button', role: 'switch', 'aria-checked': String(Boolean(ep.enabled)), class: wt(['cph-capi-switch', { on: ep.enabled }]), onClick: () => toggleEndpointEnabled(ep) }, [h('span', { class: 'cph-capi-switch-thumb' })]),
              ]),
              h('td', { style: { 'text-align': 'right', 'white-space': 'nowrap' } }, [
                h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '4px' } }, [
                  h('button', { type: 'button', class: 'btn primary sm', style: { height: '25px', 'font-size': '11px' }, onClick: () => openTestModal(ep) }, '实测'),
                  h('button', { type: 'button', class: 'btn sm', style: { height: '25px', 'font-size': '11px' }, onClick: () => openEditStudio(ep, 'conn') }, '编辑'),
                  h('button', { type: 'button', class: 'btn sm', style: { height: '25px', 'font-size': '11px' }, title: '单独导出该端点凭证', onClick: () => openCredExport(ep) }, '导出'),
                  h('button', { type: 'button', class: 'btn sm', style: { height: '25px', 'font-size': '11px' }, onClick: () => openPublishModal(ep.id) }, '入/v1'),
                  h('button', { type: 'button', class: 'btn ghost sm text-rose', style: { height: '25px', padding: '0 6px' }, onClick: () => deleteEndpoint(ep) }, [h(St, { name: 'trash', size: 12 })]),
                ]),
              ]),
            ]))),
          ]),
        ]),
      ]);
    }

    return () => h('div', { style: { '--pod-accent': '#0F766E', '--pod-tint': '#CCFBF1' } }, [
      h('header', { class: 'page-header' }, [
        h('div', { class: 'page-header-inner' }, [
          h('div', { class: 'page-header-top' }, [
            h('div', { class: 'page-identity' }, [
              h('div', { class: 'ch-badge lg', style: { background: '#CCFBF1', color: '#0F766E', 'border-color': '#99F6E4' } }, 'API'),
              h('div', { style: { 'min-width': '0', flex: '1' } }, [
                h('div', { class: 'page-title-row' }, [
                  h('h1', { class: 'page-title' }, '自定义 API 池'),
                  h('span', { class: 'pill', style: { background: '#CCFBF1', color: '#0F766E', 'border-color': '#99F6E4' } }, '四协议统一 /v1'),
                  h('button', { type: 'button', class: wt(['pill', linkedRoutes.value.length > 0 ? 'green' : 'amber']), style: { cursor: 'pointer', border: '1px solid currentColor' }, title: '跳转全局路由管理', onClick: () => emit('open-router') }, loading.value ? '已入全局路由 … 条 →' : `已入全局路由 ${linkedRoutes.value.length} 条 →`),
                ]),
                h('p', { class: 'page-desc' }, '一站式管理官方与三方中转上游：支持 OpenAI / Anthropic / Responses / Gemini 四协议互转、每把 Key 独立派发代理通道与权重日限保护。'),
              ]),
            ]),
            h('div', { class: 'header-actions' }, [
              h('button', { type: 'button', class: ['endpoint-pill mono', { copied: copiedEp.value }], title: `复制全局统一入口：${origin}/v1`, onClick: copyEndpoint }, [
                h('span', { class: 'ep-label' }, '统一入口'), h('span', { class: 'ep-val' }, '/v1'), h(St, { name: copiedEp.value ? 'check' : 'copy', size: 13 }),
              ]),
              h('button', { type: 'button', class: 'btn primary sm', style: { height: '32px' }, onClick: () => openCreateStudio('single') }, [h(St, { name: 'plus', size: 13 }), ' 添加端点']),
              h('button', { type: 'button', class: 'btn sm', style: { height: '32px' }, onClick: () => openCreateStudio('batch') }, [h(St, { name: 'upload', size: 13 }), ' 批量导入']),
              h('button', { type: 'button', class: 'btn sm', style: { height: '32px' }, onClick: openCredImport }, [h(St, { name: 'key', size: 13 }), ' 导入凭证']),
              h('button', { type: 'button', class: 'btn sm', style: { height: '32px' }, onClick: () => openPublishModal('') }, [h(St, { name: 'route', size: 13 }), ' 发布到 /v1']),
              h('button', { type: 'button', class: 'btn success sm', style: { height: '32px' }, disabled: probingAll.value || endpoints.value.length === 0, onClick: runProbeAll }, [h(St, { name: 'refresh', size: 13 }), probingAll.value ? ' 测速中…' : ' 全池测速']),
              h('button', { type: 'button', class: 'btn ghost sm', style: { height: '32px' }, onClick: () => openBackupModal('export') }, [h(St, { name: 'external', size: 13 }), ' 备份/恢复']),
              h('button', { type: 'button', class: 'btn ghost sm', style: { height: '32px' }, onClick: () => { showSnippets.value = true; } }, [h(St, { name: 'code', size: 13 }), ' 接入代码']),
            ]),
          ]),
          h('nav', { class: 'tabs-bar' }, [
            h('button', { type: 'button', class: ['tab-btn', { active: tab.value === 'accounts' }], onClick: () => setTab('accounts') }, [h(St, { name: 'server', size: 14 }), h('span', null, '端点工作台'), h('span', { class: 'tab-count' }, loading.value ? '…' : String(endpoints.value.length))]),
            h('button', { type: 'button', class: ['tab-btn', { active: tab.value === 'models' }], onClick: () => setTab('models') }, [h(St, { name: 'cpu', size: 14 }), h('span', null, '模型与路由'), h('span', { class: 'tab-count' }, loading.value ? '…' : String(models.value.length))]),
            h('button', { type: 'button', class: ['tab-btn', { active: tab.value === 'reports' }], onClick: () => setTab('reports') }, [h(St, { name: 'chart', size: 14 }), h('span', null, '调用报表')]),
            h('button', { type: 'button', class: ['tab-btn', { active: tab.value === 'logs' }], onClick: () => setTab('logs') }, [h(St, { name: 'log', size: 14 }), h('span', null, '请求流水')]),
          ]),
        ]),
      ]),

      h('div', { class: 'workspace-body' }, [
        loading.value && endpoints.value.length === 0
          ? cphSkeleton(h, '正在加载自定义 API 工作台…', 5)
          : loadError.value && endpoints.value.length === 0
            ? h('div', { class: 'panel', style: { padding: '28px', 'text-align': 'center' } }, [
                h('div', { class: 'text-rose', style: { 'margin-bottom': '10px' } }, loadError.value),
                h('button', { type: 'button', class: 'btn primary sm', onClick: loadAll }, '重试加载'),
              ])
          : tab.value === 'accounts'
            ? h('div', null, [
                h('div', { class: 'cph-capi-grid' }, [
                  h('div', { class: 'kpi-card' }, [
                    h('div', { class: 'kpi-label' }, '运行端点 / 总数'),
                    h('div', { class: 'kpi-value tabular' }, [h('span', null, String(enabledCount.value)), h('span', { class: 'kpi-sub', style: { 'margin-left': '4px' } }, `/ ${endpoints.value.length}`)]),
                    h('div', { class: 'text-muted tabular', style: { 'font-size': '11.5px' } }, `绑代理 ${boundProxyCount.value} · 异常/冷却 ${errorOrCoolCount.value}`),
                  ]),
                  h('div', { class: 'kpi-card' }, [
                    h('div', { class: 'kpi-label' }, '可调度 Key'),
                    h('div', { class: 'kpi-value tabular text-emerald' }, [
                      h('span', null, String(healthyKeys.value)),
                      h('span', { class: 'kpi-sub', style: { 'margin-left': '4px' } }, `/ ${totalKeys.value} 把`),
                      cooledKeys.value > 0 ? h('span', { class: 'pill red', style: { 'margin-left': '6px', 'font-size': '11px' } }, `❄${cooledKeys.value}`) : null,
                    ]),
                    h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '已排除停用、冷却及达到日限的 Key'),
                  ]),
                  h('div', { class: 'kpi-card' }, [
                    h('div', { class: 'kpi-label' }, '全池延迟 & 今日流量'),
                    h('div', { class: 'kpi-value tabular text-accent' }, [
                      h('span', null, runtime.value.avgLatencyMs != null ? `${runtime.value.avgLatencyMs}ms` : '—'),
                      h('span', { class: 'pill blue', style: { 'margin-left': '6px', 'font-size': '11px' } }, `今日 ${runtime.value.todayRequests || 0}次`),
                    ]),
                    h('div', { class: 'text-muted tabular', style: { 'font-size': '11.5px' } }, `消耗 ${fmtTokCompact(runtime.value.todayTokens)} tok · 成功率 ${cphRateText(runtime.value.todaySuccessRate, runtime.value.todayRequests)}`),
                  ]),
                  h('div', { class: 'kpi-card cph-kpi-click', onClick: () => emit('open-router') }, [
                    h('div', { class: 'kpi-label' }, '池内策略 & /v1 路由'),
                    h('div', { class: 'kpi-value tabular' }, [h('span', { class: 'pill blue', style: { 'font-size': '13px' } }, strategyMeta.value.short)]),
                    h('div', { class: 'text-muted tabular', style: { 'font-size': '11.5px' } }, `已关联 ${linkedRoutes.value.length} 条统一路由 · 去管理 →`),
                  ]),
                ]),

                h('div', { class: 'cph-capi-toolbar' }, [
                  h('div', { class: 'cph-capi-toolbar-left' }, [
                    h('div', { class: 'segmented' }, [
                      { id: 'all', l: '全部', c: endpoints.value.length },
                      { id: 'enabled', l: '运行中', c: enabledCount.value },
                      { id: 'disabled', l: '停用', c: endpoints.value.length - enabledCount.value },
                      { id: 'issue', l: '异常/冷却', c: errorOrCoolCount.value },
                      { id: 'bound', l: '绑代理', c: boundProxyCount.value },
                    ].map((f) => h('button', { key: f.id, type: 'button', class: ['seg-btn', { active: filterStatus.value === f.id }], onClick: () => { filterStatus.value = f.id; } }, [h('span', null, f.l), h('span', { class: 'seg-count' }, String(f.c))]))),
                    h('div', { class: 'search-box', style: { 'min-width': '180px' } }, [
                      h(St, { name: 'search', size: 13, class: 'search-icon' }),
                      h('input', { class: 'input', style: { height: '30px', 'font-size': '12px' }, type: 'search', 'aria-label': '搜索端点，空格分隔多个关键词', placeholder: '端点 / 域名 / 模型…', value: searchQ.value, onInput: (ev) => { searchQ.value = ev.target.value; } }),
                    ]),
                  ]),
                  h('div', { class: 'cph-capi-toolbar-right' }, [
                    h('select', { class: 'select', style: { height: '30px', 'font-size': '12px', width: 'auto', 'min-width': '118px', padding: '0 24px 0 8px' }, title: '池内多端点调度算法', disabled: savingCfg.value, value: cfg.value.loadBalanceStrategy, onChange: (ev) => { cfg.value.loadBalanceStrategy = ev.target.value; savePolicy(ev.target.value, cfg.value.sessionAffinityTtlSec); } }, CAPI_STRATEGIES.map((st) => h('option', { key: st.value, value: st.value }, `调度：${st.short}`))),
                    h('div', { class: 'segmented' }, [
                      h('button', { type: 'button', class: ['seg-btn', { active: viewMode.value === 'cards' }], onClick: () => { viewMode.value = 'cards'; } }, '卡片'),
                      h('button', { type: 'button', class: ['seg-btn', { active: viewMode.value === 'table' }], onClick: () => { viewMode.value = 'table'; } }, '列表'),
                    ]),
                    h('button', { type: 'button', class: wt(['btn sm', { primary: bulkMode.value }]), style: { height: '30px' }, onClick: () => { bulkMode.value = !bulkMode.value; if (!bulkMode.value) selectedIds.value = new Set(); } }, bulkMode.value ? '退出批量' : '批量管理'),
                    h('button', { type: 'button', class: 'btn ghost sm', style: { height: '30px' }, onClick: () => { showAdvPolicy.value = !showAdvPolicy.value; } }, showAdvPolicy.value ? '收起高级 ▴' : '高级 ▾'),
                  ]),
                ]),

                showAdvPolicy.value ? h('section', { class: 'panel', style: { 'margin-bottom': '12px' } }, [
                  h('div', { class: 'panel-body cph-capi-adv-strip' }, [
                    h('div', { class: 'field', style: { margin: 0, 'min-width': '200px' } }, [
                      h('label', null, '会话粘性 TTL'),
                      h('select', { class: 'select', disabled: savingCfg.value, value: String(cfg.value.sessionAffinityTtlSec ?? 0), onChange: (ev) => { const v = Number(ev.target.value); cfg.value.sessionAffinityTtlSec = v; savePolicy(cfg.value.loadBalanceStrategy, v); } }, CAPI_STICKY_OPTS.map((op) => h('option', { key: String(op.value), value: String(op.value) }, op.label))),
                    ]),
                    h('div', { class: 'field', style: { margin: 0, width: '130px' } }, [
                      h('label', null, '新端点默认并发'),
                      h('input', { class: 'input tabular', type: 'number', min: '1', max: '50', value: cfg.value.defaultMaxConcurrency ?? 10, onChange: (ev) => { cfg.value.defaultMaxConcurrency = Number(ev.target.value) || 10; savePolicy(); } }),
                    ]),
                    h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'margin-left': 'auto' } }, [
                      h('button', { type: 'button', class: 'btn sm', onClick: () => emit('open-global-proxies') }, [h(St, { name: 'shield', size: 13 }), ` 全局代理池 (${proxies.value.length})`]),
                      h('button', { type: 'button', class: 'btn sm', onClick: () => { if (typeof window !== 'undefined') window.location.hash = '#settings/retry'; emit('open-global-settings'); } }, [h(St, { name: 'settings', size: 13 }), ' 全局重试与冷却设置 →']),
                      h('button', { type: 'button', class: 'btn ghost sm', onClick: () => emit('open-global-settings') }, [h(St, { name: 'key', size: 13 }), ' 网关 API Keys']),
                    ]),
                  ]),
                ]) : null,

                bulkMode.value && selectedIds.value.size > 0 ? h('div', { class: 'cph-capi-bulk-bar' }, [
                  h('div', { class: 'row', style: { gap: '8px' } }, [
                    h('span', { class: 'pill blue' }, `当前选中 ${visibleSelection.value.length} 个端点`),
                    selectedIds.value.size > visibleSelection.value.length ? h('span', { class: 'text-muted' }, `另有 ${selectedIds.value.size - visibleSelection.value.length} 个已隐藏，不参与操作`) : null,
                    h('button', { type: 'button', class: 'btn ghost sm', onClick: () => selectAllFiltered(true) }, '全选当前'),
                    h('button', { type: 'button', class: 'btn ghost sm', onClick: () => selectAllFiltered(false) }, '清空'),
                  ]),
                  h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                    h('select', { class: 'select', style: { height: '28px', width: '165px', 'font-size': '12px', padding: '0 22px 0 8px' }, value: bulkProxyVal.value, onChange: (ev) => { bulkProxyVal.value = ev.target.value; } }, [
                      h('option', { value: '__direct__' }, '批量设为：直连'),
                      ...proxies.value.map((px) => h('option', { key: px.id, value: px.id }, `绑代理：${px.label}`)),
                    ]),
                    h('button', { type: 'button', class: 'btn sm', disabled: bulkBusy.value || !visibleSelection.value.length, onClick: () => runBulkAction('bind-proxy', { proxyMode: bulkProxyVal.value === '__direct__' ? 'direct' : 'bound', proxyId: bulkProxyVal.value === '__direct__' ? null : bulkProxyVal.value }) }, '应用代理'),
                    h('button', { type: 'button', class: 'btn sm', disabled: bulkBusy.value || !visibleSelection.value.length, onClick: () => runBulkAction('enable') }, '批量启用'),
                    h('button', { type: 'button', class: 'btn sm', disabled: bulkBusy.value || !visibleSelection.value.length, onClick: () => runBulkAction('disable') }, '批量停用'),
                    h('button', { type: 'button', class: 'btn sm', disabled: bulkBusy.value || !visibleSelection.value.length, onClick: () => runBulkAction('clear-cooldown') }, '批量解冻'),
                    h('button', { type: 'button', class: 'btn danger sm', disabled: bulkBusy.value || !visibleSelection.value.length, onClick: () => runBulkAction('delete') }, '批量删除'),
                  ]),
                ]) : null,

                endpoints.value.length === 0
                  ? h('section', { class: 'panel cph-capi-onboard' }, [
                      h('div', { class: 'cph-capi-onboard-head' }, [
                        h('div', { class: 'ch-badge lg', style: { background: '#CCFBF1', color: '#0F766E', 'border-color': '#99F6E4' } }, 'API'),
                        h('div', null, [
                          h('h2', { style: { margin: 0, 'font-size': '16px', color: 'var(--ink)' } }, '接入你的第一个自定义 API 端点'),
                          h('p', { class: 'text-muted', style: { margin: '4px 0 0', 'font-size': '12.5px' } }, '点击下方任意供应商模板快速预填，或直接粘贴 cURL / .env 一键导入，自动支持多 Key 池与三协议互转。'),
                        ]),
                      ]),
                      h('div', { class: 'cph-capi-preset-grid' }, CAPI_PRESETS.slice(0, 8).map((pr) => h('button', {
                        key: pr.label,
                        type: 'button',
                        class: 'cph-capi-preset-tile',
                        onClick: () => openCreateStudio('single', pr),
                      }, [
                        h('div', { class: 'row', style: { 'justify-content': 'space-between', width: '100%' } }, [
                          h('strong', { style: { 'font-size': '13px', color: 'var(--ink)' } }, pr.label),
                          h('span', { class: 'pill blue', style: { 'font-size': '10px', padding: '0 6px' } }, pr.tag),
                        ]),
                        h('div', { class: 'mono text-muted', style: { 'font-size': '11px', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap', width: '100%', 'text-align': 'left' } }, pr.baseUrl),
                      ]))),
                      h('div', { class: 'row', style: { gap: '8px', 'justify-content': 'center', 'margin-top': '14px' } }, [
                        h('button', { type: 'button', class: 'btn primary', onClick: () => openCreateStudio('single') }, [h(St, { name: 'plus', size: 14 }), ' 自定义地址 / 粘贴 cURL']),
                        h('button', { type: 'button', class: 'btn', onClick: () => openCreateStudio('batch') }, [h(St, { name: 'upload', size: 14 }), ' 批量导入多 Key / 多供应商']),
                      ]),
                    ])
                  : filteredEndpoints.value.length === 0
                    ? h('div', { class: 'panel' }, [
                        h('div', { class: 'empty-state' }, [
                          h('div', { class: 'empty-icon' }, [h(St, { name: 'search', size: 18 })]),
                          h('div', { class: 'empty-title' }, '当前筛选条件下没有匹配端点'),
                          h('div', { class: 'empty-desc' }, '可以清空搜索词或切回「全部」状态查看全部端点。'),
                          h('button', { type: 'button', class: 'btn primary sm', onClick: () => { filterStatus.value = 'all'; searchQ.value = ''; } }, '重置筛选'),
                        ]),
                      ])
                    : viewMode.value === 'table'
                      ? renderCompactTable()
                      : h('div', { class: 'cph-capi-card-grid' }, filteredEndpoints.value.map(renderEndpointCard)),
              ])
            : tab.value === 'models'
              ? h('div', null, [
                  h('section', { class: 'panel', style: { 'margin-bottom': '12px' } }, [
                    h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
                      h('div', null, [
                        h('div', { class: 'panel-title' }, `已挂载到 /v1 全局智能路由 (${linkedRoutes.value.length} 条)`),
                        h('div', { class: 'panel-subtitle' }, '发布到全局路由后，客户端只需用统一模型名调用 /v1，自动按顺位与故障转移调度'),
                      ]),
                      h('div', { class: 'row', style: { gap: '6px' } }, [
                        h('button', { type: 'button', class: 'btn primary sm', onClick: () => openPublishModal('') }, [h(St, { name: 'route', size: 13 }), ' 选取模型发布到 /v1']),
                        h('button', { type: 'button', class: 'btn sm', onClick: () => emit('open-router') }, '前往全局路由管理 →'),
                      ]),
                    ]),
                    linkedRoutes.value.length > 0 ? h('div', { class: 'panel-body', style: { display: 'flex', 'flex-wrap': 'wrap', gap: '6px' } }, linkedRoutes.value.map((r) => {
                      const capiTargets = (r.targets || []).filter((t) => t.channelId === 'custom-api');
                      return h('button', {
                        key: r.id,
                        type: 'button',
                        class: 'cph-capi-route-pill',
                        title: `点击前往全局路由查看 ${r.unifiedModel}`,
                        onClick: () => emit('open-router'),
                      }, [
                        h('span', { class: 'mono', style: { 'font-weight': '600' } }, r.unifiedModel),
                        capiTargets[0] && capiTargets[0].upstreamModel !== r.unifiedModel ? h('span', { class: 'text-muted mono', style: { 'font-size': '11px' } }, `→ ${capiTargets[0].upstreamModel}`) : null,
                        h('span', { class: wt(['pill', r.enabled ? 'green' : 'red']), style: { 'font-size': '10px', padding: '0 5px' } }, `${capiTargets.length} 目标`),
                      ]);
                    })) : h('div', { class: 'panel-body text-muted', style: { 'font-size': '12.5px' } }, '尚未将自定义 API 模型发布到全局 /v1 路由，点击右上角「选取模型发布到 /v1」即可一键配置。'),
                  ]),
                  comps.ModelsTab ? h(comps.ModelsTab, { routeEndpoints: endpoints.value, channelMeta: meta.value, models: models.value, accounts: accounts.value, onRefresh: loadAll, onNotify: (m) => emit('notify', m) }) : null,
                ])
              : tab.value === 'reports'
                ? (comps.ReportsTab ? h(comps.ReportsTab, { channelId: 'custom-api', onNotify: (m) => emit('notify', m) }) : null)
                : (comps.LogsTab ? h(comps.LogsTab, { channelId: 'custom-api', onNotify: (m) => emit('notify', m) }) : null),
      ]),

      /* MODAL 1: Unified Add / Edit / Batch Endpoint Studio */
      studioOpen.value ? h('div', { class: 'modal-mask', onClick: (ev) => { if (ev.target === ev.currentTarget) closeStudio(); } }, [
        h('div', { class: 'modal-box cph-capi-studio-modal' }, [
          h('div', { class: 'modal-header' }, [
            h('div', { class: 'row', style: { gap: '10px', 'flex-wrap': 'wrap' } }, [
              h('div', { class: 'modal-title' }, studioIsEdit.value ? `编辑自定义 API 端点 — ${studioForm.value.name}` : '添加自定义 API 端点'),
              !studioIsEdit.value ? h('div', { class: 'segmented' }, [
                h('button', { type: 'button', class: ['seg-btn', { active: studioMode.value === 'single' }], onClick: () => { studioMode.value = 'single'; } }, '单端点配置'),
                h('button', { type: 'button', class: ['seg-btn', { active: studioMode.value === 'batch' }], onClick: () => { studioMode.value = 'batch'; } }, '批量导入'),
              ]) : null,
            ]),
            h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': '关闭', onClick: closeStudio }, [h(St, { name: 'close', size: 16 })]),
          ]),

          h('div', { class: 'cph-capi-studio-body' }, [
            !studioIsEdit.value && studioMode.value === 'batch' ? h('div', null, [
              h('div', { class: 'segmented', style: { 'margin-bottom': '10px' } }, [
                h('button', { type: 'button', class: ['seg-btn', { active: batchMode.value === 'merge' }], onClick: () => { batchMode.value = 'merge'; } }, '合并单端点多 Key 池（推荐）'),
                h('button', { type: 'button', class: ['seg-btn', { active: batchMode.value === 'split' }], onClick: () => { batchMode.value = 'split'; } }, '多 Key 拆分为独立端点'),
                h('button', { type: 'button', class: ['seg-btn', { active: batchMode.value === 'fleet' }], onClick: () => { batchMode.value = 'fleet'; } }, '多供应商文本批导'),
              ]),
              batchMode.value !== 'fleet' ? h('div', null, [
                h('div', { class: 'cph-capi-preset-bar', style: { 'margin-bottom': '10px' } }, CAPI_PRESETS.map((pr) => h('button', { key: pr.label, type: 'button', class: 'cph-capi-pchip', onClick: () => applyStudioPreset(pr) }, pr.label))),
                h('div', { class: 'cph-capi-form-grid' }, [
                  h('div', { class: 'field' }, [h('label', null, '端点名称 / 前缀'), h('input', { class: 'input', value: studioForm.value.name, onInput: (ev) => { studioForm.value.name = ev.target.value; }, placeholder: '如 DeepSeek' })]),
                  h('div', { class: 'field' }, [h('label', null, 'Base URL / 接口地址'), h('input', { class: 'input mono', value: studioForm.value.baseUrl, onInput: (ev) => { studioForm.value.baseUrl = ev.target.value; }, placeholder: 'https://api.deepseek.com' })]),
                  h('div', { class: 'field' }, [
                    h('label', null, '上游协议'),
                    h('select', { class: 'select', value: studioForm.value.upstreamProtocol, onChange: (ev) => { studioForm.value.upstreamProtocol = ev.target.value; } }, [
                      h('option', { value: 'auto' }, '全协议自动透传 (Chat / Responses / 生图 / 语音 / 视频)'),
                      h('option', { value: 'openai-chat' }, 'OpenAI 兼容 (/chat/completions)'),
                      h('option', { value: 'anthropic-messages' }, 'Anthropic 原生 (/v1/messages)'),
                      h('option', { value: 'openai-responses' }, 'OpenAI Responses (/v1/responses)'),
                      h('option', { value: 'google-gemini' }, 'Google Gemini 原生 (:generateContent)'),
                    ]),
                  ]),
                  h('div', { class: 'field' }, [
                    h('label', null, '出口网络'),
                    h('select', {
                      class: 'select',
                      value: studioForm.value.proxyMode === 'auto' ? '__auto__' : (studioForm.value.proxyMode === 'bound' ? studioForm.value.proxyId : '__direct__'),
                      onChange: (ev) => {
                        const v = ev.target.value;
                        if (v === '__auto__') { studioForm.value.proxyMode = 'auto'; studioForm.value.proxyId = ''; }
                        else if (v === '__direct__') { studioForm.value.proxyMode = 'direct'; studioForm.value.proxyId = ''; }
                        else { studioForm.value.proxyMode = 'bound'; studioForm.value.proxyId = v; }
                      },
                    }, [
                      proxies.value.length > 0 ? h('option', { value: '__auto__' }, formatAutoProxyLabel(nextProxyHint.value)) : null,
                      h('option', { value: '__direct__' }, '服务器直连'),
                      ...proxies.value.map((px) => h('option', { key: px.id, value: px.id }, `[${px.protocol}] ${px.label}${px.latencyMs ? ` · ${px.latencyMs}ms` : ''}`)),
                    ]),
                  ]),
                ]),
                h('div', { class: 'field' }, [
                  h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '4px' } }, [
                    h('label', { style: { margin: 0 } }, `粘贴多个 API Keys（已识别 ${parsedStudioKeys.value.length} 把，自动去重）`),
                    h('button', { type: 'button', class: 'btn success sm', disabled: detectingPre.value, onClick: runPrecheckDetect }, detectingPre.value ? '探测中…' : '🔍 探测连通与模型'),
                  ]),
                  h('textarea', { class: 'textarea mono', rows: '4', value: studioForm.value.apiKeysText, onInput: (ev) => { studioForm.value.apiKeysText = ev.target.value; }, placeholder: 'sk-key-1\nsk-key-2\nsk-key-3' }),
                ]),
              ]) : h('div', { class: 'field' }, [
                h('label', null, '多供应商列表（每行：名称 | BaseURL | APIKey | 协议(可选) | 模型(可选) | 权重(可选)）'),
                h('textarea', { class: 'textarea mono', rows: '7', value: studioForm.value.fleetText, onInput: (ev) => { studioForm.value.fleetText = ev.target.value; }, placeholder: 'DeepSeek | https://api.deepseek.com | sk-xxx | openai-chat | deepseek-* | 20\nAnthropic | https://api.anthropic.com | sk-ant-xxx | anthropic-messages | claude-* | 15' }),
              ]),
              h('label', { class: 'row', style: { cursor: 'pointer', gap: '8px', 'font-size': '12.5px', 'font-weight': '600' } }, [
                h('input', { type: 'checkbox', checked: studioForm.value.autoPublish, onChange: (ev) => { studioForm.value.autoPublish = ev.target.checked; } }),
                h('span', null, '仅同步本次导入的端点，最多自动发布 40 个模型到 /v1'),
              ]),
            ]) :

            h('div', null, [
              !studioIsEdit.value ? h('div', { class: 'cph-capi-quickfill' }, [
                h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px', 'margin-bottom': '6px' } }, [
                  h('span', { style: { 'font-size': '11.5px', 'font-weight': '600', color: 'var(--ink-secondary)' } }, '一键预填常见供应商：'),
                  h('button', { type: 'button', class: 'btn ghost sm', style: { height: '24px', 'font-size': '11.5px' }, onClick: () => { studioShowCurl.value = !studioShowCurl.value; } }, [h(St, { name: 'zap', size: 12 }), studioShowCurl.value ? ' 收起 cURL 导入' : ' 粘贴 cURL / .env 解析']),
                ]),
                h('div', { class: 'cph-capi-preset-bar' }, CAPI_PRESETS.map((pr) => h('button', {
                  key: pr.label,
                  type: 'button',
                  class: wt(['cph-capi-pchip', { active: studioForm.value.baseUrl === pr.baseUrl && studioForm.value.upstreamProtocol === pr.proto }]),
                  onClick: () => applyStudioPreset(pr),
                }, pr.label))),
                studioShowCurl.value ? h('div', { style: { 'margin-top': '8px', 'padding-top': '8px', 'border-top': '1px dashed var(--border)' } }, [
                  h('div', { class: 'row', style: { gap: '8px', 'align-items': 'stretch' } }, [
                    h('textarea', { class: 'textarea mono', rows: '2', style: { flex: '1', 'font-size': '11.5px' }, value: curlPasteText.value, onInput: (ev) => { curlPasteText.value = ev.target.value; }, placeholder: '粘贴 curl https://.../v1/chat/completions -H "Authorization: Bearer sk-..." 或 OPENAI_BASE_URL=... OPENAI_API_KEY=...' }),
                    h('button', { type: 'button', class: 'btn primary sm', style: { 'align-self': 'flex-end', height: '32px' }, onClick: applyCurlImport }, '解析填入 ↓'),
                  ]),
                ]) : null,
              ]) : null,

              h('div', { class: 'cph-modal-tabs' }, [
                h('button', { type: 'button', class: ['cph-mtab', { active: studioTab.value === 'conn' }], onClick: () => { studioTab.value = 'conn'; } }, '① 连接与密钥'),
                h('button', { type: 'button', class: ['cph-mtab', { active: studioTab.value === 'models' }], onClick: () => { studioTab.value = 'models'; } }, `② 模型与映射${studioForm.value.mappingRows.length ? ` (${studioForm.value.mappingRows.length})` : ''}`),
                h('button', { type: 'button', class: ['cph-mtab', { active: studioTab.value === 'adv' }], onClick: () => { studioTab.value = 'adv'; } }, `③ 高级与请求头${studioForm.value.headerRows.length ? ` (${studioForm.value.headerRows.length})` : ''}`),
              ]),

              studioTab.value === 'conn' ? h('div', null, [
                h('div', { class: 'cph-capi-form-grid' }, [
                  h('div', { class: 'field' }, [
                    h('label', null, '端点名称'),
                    h('input', { class: 'input', value: studioForm.value.name, onInput: (ev) => { studioForm.value.name = ev.target.value; }, placeholder: '如 DeepSeek 官方 / 日日新' }),
                  ]),
                  h('div', { class: 'field' }, [
                    h('label', null, 'Base URL / 接口地址（末尾加 # 禁用自动补全）'),
                    h('input', { class: 'input mono', value: studioForm.value.baseUrl, onInput: (ev) => { studioForm.value.baseUrl = ev.target.value; }, placeholder: 'https://api.deepseek.com 或 https://relay.com/v1' }),
                  ]),
                ]),

                studioUrlPreview.value ? h('div', { class: 'cph-capi-url-preview mono' }, [
                  h('div', null, [h('span', { class: 'cph-up-tag' }, 'POST 对话'), ' ', studioUrlPreview.value.chat]),
                  h('div', null, [h('span', { class: 'cph-up-tag muted' }, 'GET 模型'), ' ', studioUrlPreview.value.models]),
                ]) : null,

                h('div', { class: 'field' }, [
                  h('label', null, '上游协议格式（全协议自动可按入站原生透传 Chat / Responses / Messages / 生图 / 语音 / 视频）'),
                  h('div', { class: 'cph-capi-proto-grid cph-capi-proto-5' }, [
                    { v: 'auto', t: '全协议自动', s: 'Chat/Resp/图/音/视' },
                    { v: 'openai-chat', t: 'OpenAI Chat', s: '/chat/completions' },
                    { v: 'anthropic-messages', t: 'Anthropic 原生', s: '/v1/messages' },
                    { v: 'openai-responses', t: 'Responses', s: '/v1/responses' },
                    { v: 'google-gemini', t: 'Google Gemini', s: ':generateContent' },
                  ].map((po) => h('button', {
                    key: po.v,
                    type: 'button',
                    class: wt(['cph-capi-proto-card', { active: studioForm.value.upstreamProtocol === po.v }]),
                    onClick: () => { studioForm.value.upstreamProtocol = po.v; },
                  }, [h('strong', null, po.t), h('span', { class: 'mono' }, po.s)]))),
                ]),

                h('div', { class: 'cph-capi-form-grid' }, [
                  h('div', { class: 'field' }, [
                    h('label', null, '鉴权 Header 方式'),
                    h('select', { class: 'select', value: studioForm.value.authStyle, onChange: (ev) => { studioForm.value.authStyle = ev.target.value; } }, [
                      h('option', { value: 'auto' }, '自动适配（OpenAI→Bearer / Anthropic→x-api-key / Gemini→x-goog-api-key）'),
                      h('option', { value: 'bearer' }, 'Authorization: Bearer <key>'),
                      h('option', { value: 'x-api-key' }, 'x-api-key: <key>'),
                      h('option', { value: 'x-goog-api-key' }, 'x-goog-api-key: <key>（Gemini 原生）'),
                      h('option', { value: 'raw' }, 'Authorization: <key>（无 Bearer 前缀）'),
                    ]),
                  ]),
                  h('div', { class: 'field' }, [
                    h('label', null, '端点默认出口网络（每把 Key 还可在密钥池单独派代理）'),
                    h('select', {
                      class: 'select',
                      value: studioForm.value.proxyMode === 'auto' ? '__auto__' : (studioForm.value.proxyMode === 'bound' ? studioForm.value.proxyId : '__direct__'),
                      onChange: (ev) => {
                        const v = ev.target.value;
                        if (v === '__auto__') { studioForm.value.proxyMode = 'auto'; studioForm.value.proxyId = ''; }
                        else if (v === '__direct__') { studioForm.value.proxyMode = 'direct'; studioForm.value.proxyId = ''; }
                        else { studioForm.value.proxyMode = 'bound'; studioForm.value.proxyId = v; }
                      },
                    }, [
                      !studioIsEdit.value && proxies.value.length > 0 ? h('option', { value: '__auto__' }, formatAutoProxyLabel(nextProxyHint.value)) : null,
                      h('option', { value: '__direct__' }, '服务器直连'),
                      ...proxies.value.map((px) => h('option', { key: px.id, value: px.id }, `[${px.protocol}] ${px.label}${px.probeOk === false ? ' [离线]' : px.latencyMs ? ` · ${px.latencyMs}ms` : ''}`)),
                    ]),
                  ]),
                ]),

                h('div', { class: 'field' }, [
                  h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '5px', gap: '8px', 'flex-wrap': 'wrap' } }, [
                    h('label', { style: { margin: 0 } }, studioIsEdit.value
                      ? `API Key 密钥池（当前已存 ${studioForm.value.existingKeyCount} 把）`
                      : `API Key 密钥池（已识别 ${parsedStudioKeys.value.length} 把，多行/逗号自动轮询）`),
                    studioIsEdit.value ? h('div', { class: 'segmented' }, [
                      h('button', { type: 'button', class: ['seg-btn', { active: studioForm.value.apiKeyMode === 'keep' }], onClick: () => { studioForm.value.apiKeyMode = 'keep'; } }, '保持不变'),
                      h('button', { type: 'button', class: ['seg-btn', { active: studioForm.value.apiKeyMode === 'append' }], onClick: () => { studioForm.value.apiKeyMode = 'append'; } }, '追加新 Key'),
                      h('button', { type: 'button', class: ['seg-btn', { active: studioForm.value.apiKeyMode === 'replace' }], onClick: () => { studioForm.value.apiKeyMode = 'replace'; } }, '覆盖全部'),
                    ]) : null,
                  ]),
                  studioIsEdit.value && studioForm.value.apiKeyMode === 'keep'
                    ? h('div', { class: 'cph-capi-key-keep-box' }, [
                        h('span', { class: 'mono text-muted', style: { 'font-size': '11.5px', flex: '1', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' } }, studioForm.value.existingMaskedKeys.length ? `已存：${studioForm.value.existingMaskedKeys.join(', ')}` : '已存密钥保持不变'),
                        h('button', { type: 'button', class: 'btn sm', onClick: () => { const id = studioForm.value.id; if (closeStudio()) openKeyPoolDrawer(id, false); } }, '打开密钥池单把管理 →'),
                      ])
                    : h('textarea', {
                        class: 'textarea mono',
                        rows: '3',
                        value: studioForm.value.apiKeysText,
                        onInput: (ev) => { studioForm.value.apiKeysText = ev.target.value; },
                        placeholder: studioIsEdit.value && studioForm.value.apiKeyMode === 'append'
                          ? '粘贴新 Key，或按行指定独立代理：sk-xxx | 备注 | 代理名或direct | 权重 | 日限次'
                          : 'sk-key-1\nsk-key-2 | 美西主号 | 代理名 | 20（也支持直接粘贴纯 Key 列表）',
                      }),
                ]),

                h('div', { class: 'cph-capi-detect-bar' }, [
                  h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap' } }, [
                    h('span', { style: { 'font-size': '12px', color: 'var(--ink-secondary)' } }, '探测模型目录和鉴权方式。实际调用权限请用「测试对话」确认。'),
                    h('button', { type: 'button', class: 'btn success sm', disabled: detectingPre.value, onClick: runPrecheckDetect }, [h(St, { name: 'zap', size: 12 }), detectingPre.value ? ' 智能探测中…' : ' 一键智能探测']),
                  ]),
                  preDetectResult.value ? h('div', { class: wt(['cph-capi-detect-res', preDetectResult.value.ok ? 'ok' : 'fail']) }, [
                    h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap', 'justify-content': 'space-between' } }, [
                      h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                        h('span', { class: wt(['pill', preDetectResult.value.catalogOnly || preDetectResult.value.modelsEndpointUnsupported ? 'amber' : preDetectResult.value.ok ? 'green' : 'red']) }, preDetectResult.value.catalogOnly ? '仅公开目录' : preDetectResult.value.modelsEndpointUnsupported ? '仅服务器可达' : preDetectResult.value.ok ? '目录可读' : '探测失败'),
                        preDetectResult.value.latencyMs ? h('span', { class: 'pill mono' }, `${preDetectResult.value.latencyMs}ms`) : null,
                        preDetectResult.value.modelsCount ? h('span', { class: 'pill blue' }, `${preDetectResult.value.modelsCount} 模型`) : null,
                        preDetectResult.value.balance ? h('span', { class: 'pill green' }, `余额 ${preDetectResult.value.balance.remain} ${preDetectResult.value.balance.unit}`) : null,
                      ]),
                      preDetectResult.value.ok && (preDetectResult.value.detectedProtocol !== studioForm.value.upstreamProtocol || (preDetectResult.value.detectedAuthStyle && preDetectResult.value.detectedAuthStyle !== studioForm.value.authStyle && studioForm.value.authStyle !== 'auto'))
                        ? h('button', { type: 'button', class: 'btn primary sm', style: { height: '24px', 'font-size': '11px' }, onClick: applyDetectedProtocolAndAuth }, `应用推荐：${protoBadge(preDetectResult.value.detectedProtocol)} / ${preDetectResult.value.detectedAuthStyle}`)
                        : null,
                    ]),
                    h('div', { class: 'text-muted', style: { 'margin-top': '4px', 'font-size': '11.5px' } }, preDetectResult.value.message || ''),
                    (preDetectResult.value.models || preDetectResult.value.sampleModels || []).length > 0 ? h('div', { style: { 'margin-top': '6px' } }, [
                      h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-bottom': '4px' } }, '点击模型可加入/移出「限定支持模型」：'),
                      h('div', { class: 'cph-capi-model-chips', style: { 'max-height': '84px', 'overflow-y': 'auto' } }, (preDetectResult.value.models || preDetectResult.value.sampleModels || []).slice(0, 30).map((mId) => h('button', {
                        key: mId,
                        type: 'button',
                        class: wt(['cph-capi-mchip mono', { picked: isModelInSupported(mId) }]),
                        onClick: () => toggleSupportedModelChip(mId),
                      }, (isModelInSupported(mId) ? '✓ ' : '+ ') + mId))),
                    ]) : null,
                  ]) : null,
                ]),

                !studioIsEdit.value ? h('label', { class: 'row', style: { cursor: 'pointer', gap: '8px', 'margin-top': '10px', 'font-size': '12.5px', 'font-weight': '600' } }, [
                  h('input', { type: 'checkbox', checked: studioForm.value.autoPublish, onChange: (ev) => { studioForm.value.autoPublish = ev.target.checked; } }),
                  h('span', null, '保存后同步远端模型，最多自动发布 40 个到 /v1'),
                ]) : null,
              ]) :

              studioTab.value === 'models' ? h('div', null, [
                h('div', { class: 'field' }, [
                  h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '4px', gap: '6px', 'flex-wrap': 'wrap' } }, [
                    h('label', { style: { margin: 0 } }, '限定支持模型（留空按同步目录，显式填 * 允许全部）'),
                    h('div', { class: 'row', style: { gap: '4px', 'flex-wrap': 'wrap' } }, [
                      h('button', { type: 'button', class: 'cph-capi-pchip', onClick: () => { studioForm.value.supportedModels = ''; } }, '清空限制'),
                      ...['deepseek-*', 'claude-*', 'gpt-*', 'glm-*', 'gemini-*'].map((pat) => h('button', { key: pat, type: 'button', class: 'cph-capi-pchip mono', onClick: () => toggleSupportedModelChip(pat) }, pat)),
                    ]),
                  ]),
                  h('input', { class: 'input mono', value: studioForm.value.supportedModels, onInput: (ev) => { studioForm.value.supportedModels = ev.target.value; }, placeholder: '例如 deepseek-*, claude-sonnet-4-6（未同步且无映射时留空才通配）' }),
                  studioCandidateModels.value.length > 0 ? h('div', { style: { 'margin-top': '6px' } }, [
                    h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap', marginBottom: '6px' } }, [
                      h('input', { type: 'search', class: 'input', style: { flex: '1 1 155px', height: '30px' }, placeholder: '搜索发现的模型', 'aria-label': '搜索发现的模型', value: modelQuery.value,
                        onInput: ev => { modelQuery.value = ev.target.value; modelLimit.value = 48; } }),
                      h('span', { class: 'text-muted' }, `匹配 ${visibleModels.value.length} / ${studioCandidateModels.value.length}`),
                      visibleModels.value.length > modelLimit.value ? h('button', { type: 'button', class: 'btn sm', onClick: () => { modelLimit.value += 48; } }, '显示更多') : null,
                    ]),
                    h('div', { class: 'cph-capi-model-chips', style: { maxHeight: '150px', overflowY: 'auto' } }, visibleModels.value.slice(0, modelLimit.value).map((mId) => h('button', {
                      key: mId,
                      type: 'button',
                      class: wt(['cph-capi-mchip mono', { picked: isModelInSupported(mId) }]),
                      onClick: () => toggleSupportedModelChip(mId),
                    }, (isModelInSupported(mId) ? '✓ ' : '+ ') + mId))),
                  ]) : null,
                ]),

                h('div', { class: 'field', style: { 'margin-top': '12px' } }, [
                  h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '6px', gap: '6px', 'flex-wrap': 'wrap' } }, [
                    h('label', { style: { margin: 0 } }, '可视化模型名映射（入站请求名 → 发往上游的实际模型名）'),
                    h('div', { class: 'row', style: { gap: '4px' } }, [
                      h('button', { type: 'button', class: 'cph-capi-pchip mono', onClick: () => { studioForm.value.mappingRows = [...studioForm.value.mappingRows, { id: _rowUid++, from: 'claude-*', to: 'anthropic/claude-*' }]; } }, '+ 通配模板'),
                      h('button', { type: 'button', class: 'btn primary sm', style: { height: '24px', 'font-size': '11.5px' }, onClick: () => { studioForm.value.mappingRows = [...studioForm.value.mappingRows, { id: _rowUid++, from: '', to: '' }]; } }, '+ 添加映射'),
                    ]),
                  ]),
                  studioForm.value.mappingRows.length === 0
                    ? h('div', { class: 'cph-capi-empty-mini' }, '暂未配置映射规则（模型名将原样透传给上游）。如需把 claude-sonnet-4-6 映射到上游特定名称，点右上角「+ 添加映射」。')
                    : h('div', { class: 'cph-capi-kv-list' }, studioForm.value.mappingRows.map((row, idx) => h('div', { key: row.id, class: 'cph-capi-kv-row' }, [
                        h('input', { class: 'input mono', placeholder: '入站模型（如 claude-*）', value: row.from, onInput: (ev) => { row.from = ev.target.value; } }),
                        h('span', { class: 'text-muted', style: { 'font-weight': '700' } }, '→'),
                        h('input', { class: 'input mono', placeholder: '上游实际模型（如 anthropic/claude-*）', value: row.to, onInput: (ev) => { row.to = ev.target.value; } }),
                        h('button', { type: 'button', class: 'btn ghost sm text-rose', style: { padding: '0 7px' }, onClick: () => { studioForm.value.mappingRows.splice(idx, 1); } }, [h(St, { name: 'trash', size: 12 })]),
                      ]))),
                ]),

                h('div', { class: 'cph-capi-sandbox' }, [
                  h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                    h('span', { style: { 'font-size': '12px', 'font-weight': '600', color: 'var(--ink)' } }, '⚡ 映射实时沙盒'),
                    h('input', { class: 'input mono', style: { flex: '1', 'min-width': '160px', height: '28px', 'font-size': '12px' }, placeholder: '输入任意请求模型名测试匹配效果…', value: mappingSandboxInput.value, onInput: (ev) => { mappingSandboxInput.value = ev.target.value; } }),
                  ]),
                  mappingSandboxResult.value ? h('div', { class: 'row', style: { gap: '8px', 'margin-top': '6px', 'flex-wrap': 'wrap', 'font-size': '12px' } }, [
                    h('span', { class: wt(['pill', mappingSandboxResult.value.tier === 'blocked' ? 'red' : mappingSandboxResult.value.tier === 'exact' ? 'green' : 'blue']) },
                      mappingSandboxResult.value.tier === 'exact' ? '精确匹配' : mappingSandboxResult.value.tier === 'glob' ? '通配匹配' : mappingSandboxResult.value.tier === 'discovered' ? '已同步目录命中' : mappingSandboxResult.value.tier === 'wildcard' ? '全通配放行' : '未在限定模型内(拦截)'),
                    mappingSandboxResult.value.tier !== 'blocked' ? h('span', { class: 'mono' }, `实际发往上游：${mappingSandboxResult.value.mapped}`) : null,
                    mappingSandboxResult.value.mappedBy ? h('span', { class: 'text-muted mono', style: { 'font-size': '11px' } }, `(规则 ${mappingSandboxResult.value.mappedBy})`) : null,
                  ]) : null,
                ]),
              ]) :

              h('div', null, [
                h('div', { class: 'field' }, [
                  h('label', null, '池内多 Key 调度算法（单端点多把 Key 之间的流量分配方式）'),
                  h('select', { class: 'select', value: studioForm.value.keyStrategy, onChange: (ev) => { studioForm.value.keyStrategy = ev.target.value; } }, CAPI_KEY_STRATEGIES.map((ks) => h('option', { key: ks.value, value: ks.value }, ks.label))),
                ]),
                h('div', { class: 'cph-capi-form-grid-3' }, [
                  h('div', { class: 'field' }, [h('label', null, '端点权重 (1-100)'), h('input', { class: 'input tabular', type: 'number', min: '1', max: '100', value: studioForm.value.weight, onInput: (ev) => { studioForm.value.weight = Number(ev.target.value) || 10; } })]),
                  h('div', { class: 'field' }, [h('label', null, '主备优先级 (越小越先)'), h('input', { class: 'input tabular', type: 'number', min: '1', max: '9999', value: studioForm.value.priority, onInput: (ev) => { studioForm.value.priority = Number(ev.target.value) || 100; } })]),
                  h('div', { class: 'field' }, [h('label', null, '最大并发上限'), h('input', { class: 'input tabular', type: 'number', min: '1', max: '200', value: studioForm.value.maxConcurrency, onInput: (ev) => { studioForm.value.maxConcurrency = Number(ev.target.value) || 10; } })]),
                ]),
                h('div', { class: 'cph-capi-form-grid' }, [
                  h('div', { class: 'field' }, [h('label', null, '单次上游超时上限 ms（留空跟随全局）'), h('input', { class: 'input tabular', type: 'number', min: '1000', max: '300000', value: studioForm.value.timeoutMs, onInput: (ev) => { studioForm.value.timeoutMs = ev.target.value; }, placeholder: '如 90000' })]),
                  h('div', { class: 'field' }, [h('label', null, '自定义余额查询路径（留空自动探测）'), h('input', { class: 'input mono', value: studioForm.value.balanceEndpoint, onInput: (ev) => { studioForm.value.balanceEndpoint = ev.target.value; }, placeholder: '如 /user/balance 或完整 URL' })]),
                ]),
                h('div', { class: 'field' }, [
                  h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '6px', gap: '6px', 'flex-wrap': 'wrap' } }, [
                    h('label', { style: { margin: 0 } }, '可视化自定义请求头（可选）'),
                    h('div', { class: 'row', style: { gap: '4px', 'flex-wrap': 'wrap' } }, [
                      h('button', { type: 'button', class: 'cph-capi-pchip', onClick: () => { studioForm.value.headerRows = [...studioForm.value.headerRows, { id: _rowUid++, key: 'HTTP-Referer', value: origin }, { id: _rowUid++, key: 'X-Title', value: 'ChannelProxyHub' }]; studioForm.value.headersDirty = true; } }, '+ OpenRouter 归因头'),
                      h('button', { type: 'button', class: 'cph-capi-pchip', onClick: () => { studioForm.value.headerRows = [...studioForm.value.headerRows, { id: _rowUid++, key: 'anthropic-beta', value: 'prompt-caching-2024-07-31' }]; studioForm.value.headersDirty = true; } }, '+ Anthropic Beta'),
                      h('button', { type: 'button', class: 'btn sm', style: { height: '24px', 'font-size': '11.5px' }, onClick: () => { studioForm.value.headerRows = [...studioForm.value.headerRows, { id: _rowUid++, key: '', value: '' }]; studioForm.value.headersDirty = true; } }, '+ 添加 Header'),
                    ]),
                  ]),
                  studioForm.value.headerRows.length === 0
                    ? h('div', { class: 'cph-capi-empty-mini' }, '未设置自定义请求头（例如 OpenRouter 的 HTTP-Referer / X-Title 可在此添加）。')
                    : h('div', { class: 'cph-capi-kv-list' }, studioForm.value.headerRows.map((row, idx) => h('div', { key: row.id, class: 'cph-capi-kv-row' }, [
                        h('input', { class: 'input mono', placeholder: 'Header 名称（如 HTTP-Referer）', value: row.key, onInput: (ev) => { row.key = ev.target.value; studioForm.value.headersDirty = true; } }),
                        h('span', { class: 'text-muted' }, ':'),
                        h('input', { class: 'input mono', placeholder: 'Header 值', value: row.value, onInput: (ev) => { row.value = ev.target.value; studioForm.value.headersDirty = true; } }),
                        h('button', { type: 'button', class: 'btn ghost sm text-rose', style: { padding: '0 7px' }, onClick: () => { studioForm.value.headerRows.splice(idx, 1); studioForm.value.headersDirty = true; } }, [h(St, { name: 'trash', size: 12 })]),
                      ]))),
                ]),
                h('div', { class: 'field' }, [
                  h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '4px', gap: '6px', 'flex-wrap': 'wrap' } }, [
                    h('label', { style: { margin: 0 } }, '请求体字段剥离 stripFields（兼容严格上游防 400）'),
                    h('div', { class: 'row', style: { gap: '4px', 'flex-wrap': 'wrap' } }, ['frequency_penalty', 'presence_penalty', 'store', 'parallel_tool_calls', 'reasoning'].map((sf) => h('button', {
                      key: sf,
                      type: 'button',
                      class: 'cph-capi-pchip mono',
                      onClick: () => {
                        const arr = String(studioForm.value.stripFields || '').split(/[,，;\r\n]+/).map((x) => x.trim()).filter(Boolean);
                        const i = arr.indexOf(sf);
                        if (i >= 0) arr.splice(i, 1); else arr.push(sf);
                        studioForm.value.stripFields = arr.join(', ');
                      },
                    }, sf))),
                  ]),
                  h('input', { class: 'input mono', value: studioForm.value.stripFields, onInput: (ev) => { studioForm.value.stripFields = ev.target.value; }, placeholder: '逗号分隔需要发往上游前自动删除的字段，如 frequency_penalty, store' }),
                ]),
                h('div', { class: 'field', style: { 'margin-bottom': 0 } }, [
                  h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '5px', gap: '6px', 'flex-wrap': 'wrap' } }, [
                    h('label', { style: { margin: 0 } }, '请求体附加参数 JSON'),
                    h('div', { class: 'row', style: { gap: '6px' } }, [
                      h('div', { class: 'segmented' }, [
                        h('button', { type: 'button', class: ['seg-btn', { active: studioForm.value.extraBodyMode !== 'override' }], onClick: () => { studioForm.value.extraBodyMode = 'default'; } }, '缺省填充'),
                        h('button', { type: 'button', class: ['seg-btn', { active: studioForm.value.extraBodyMode === 'override' }], onClick: () => { studioForm.value.extraBodyMode = 'override'; } }, '强制覆盖'),
                      ]),
                      !studioExtraBodyValidation.value.empty
                        ? h('span', { class: wt(['pill', studioExtraBodyValidation.value.valid ? 'green' : 'red']), style: { 'font-size': '10.5px' } }, studioExtraBodyValidation.value.valid ? `✓ ${studioExtraBodyValidation.value.msg}` : `✗ ${studioExtraBodyValidation.value.msg}`)
                        : null,
                    ]),
                  ]),
                  h('textarea', {
                    class: 'textarea mono',
                    rows: '3',
                    value: studioForm.value.extraBodyJson,
                    onInput: (ev) => { studioForm.value.extraBodyJson = ev.target.value; studioForm.value.extraBodyDirty = true; },
                    placeholder: '{"temperature": 0.7, "max_tokens": 4096}',
                  }),
                ]),
              ]),
            ]),
          ]),

          h('div', { class: 'cph-capi-studio-foot' }, [
            h('button', { type: 'button', class: 'btn', onClick: closeStudio }, '取消'),
            h('button', { type: 'button', class: 'btn primary', disabled: studioSaving.value, onClick: submitStudio },
              studioSaving.value ? '正在保存…' : (studioIsEdit.value ? '保存修改' : studioMode.value === 'batch' ? (batchMode.value === 'fleet' ? '批量导入多供应商' : batchMode.value === 'merge' ? `创建多 Key 池 (${parsedStudioKeys.value.length})` : `拆分导入 ${parsedStudioKeys.value.length} 个端点`) : (studioForm.value.autoPublish ? '保存并接入 /v1' : '创建端点'))),
          ]),
        ]),
      ]) : null,

      /* MODAL 2: Per-Key Proxy & Traffic Command Center Drawer */
      keyPoolEndpoint.value ? h('div', { class: 'modal-mask', onClick: (ev) => { if (ev.target === ev.currentTarget) keyPoolAccId.value = ''; } }, [
        h('div', { class: 'modal-box cph-capi-kp-modal' }, [
          h('div', { class: 'modal-header' }, [
            h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
              h('div', { class: 'modal-title' }, `${keyPoolEndpoint.value.name} — 密钥池与独立代理调度 (${keyPoolEndpoint.value.keyCount} 把)`),
              h('span', { class: 'pill green' }, `可调度 ${keyPoolEndpoint.value.healthyKeys}/${keyPoolEndpoint.value.enabledKeys ?? keyPoolEndpoint.value.keyCount}`),
              keyPoolEndpoint.value.dedicatedProxyKeys > 0 ? h('span', { class: 'pill purple' }, `🌐 独享代理 ${keyPoolEndpoint.value.dedicatedProxyKeys} 把`) : null,
              keyPoolEndpoint.value.cooledKeys > 0 ? h('span', { class: 'pill red' }, `❄ 冷却 ${keyPoolEndpoint.value.cooledKeys}`) : null,
            ]),
            h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': '关闭', onClick: () => { keyPoolAccId.value = ''; } }, [h(St, { name: 'close', size: 16 })]),
          ]),

          h('div', { class: 'cph-capi-kp-bar' }, [
            h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
              h('select', {
                class: 'select',
                style: { height: '28px', 'font-size': '12px', width: 'auto', 'min-width': '165px', padding: '0 24px 0 8px' },
                title: '单端点多把 Key 之间的调度算法',
                disabled: keyPoolSavingStrategy.value,
                value: keyPoolEndpoint.value.keyStrategy || 'round-robin',
                onChange: (ev) => savePoolKeyStrategy(keyPoolEndpoint.value.id, ev.target.value),
              }, CAPI_KEY_STRATEGIES.map((ks) => h('option', { key: ks.value, value: ks.value }, `池内策略：${ks.short}`))),
              h('button', { type: 'button', class: 'btn primary sm', style: { height: '28px' }, onClick: () => { keyPoolAppendOpen.value = !keyPoolAppendOpen.value; if (keyPoolAppendOpen.value) keyPoolAutoAssignOpen.value = false; } }, [h(St, { name: 'plus', size: 12 }), keyPoolAppendOpen.value ? ' 收起追加' : ' 追加新 Key']),
              h('button', { type: 'button', class: wt(['btn sm', { primary: keyPoolAutoAssignOpen.value }]), style: { height: '28px' }, onClick: () => { keyPoolAutoAssignOpen.value = !keyPoolAutoAssignOpen.value; if (keyPoolAutoAssignOpen.value) keyPoolAppendOpen.value = false; } }, [h(St, { name: 'shield', size: 12 }), ' 一键派发代理']),
            ]),
            h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
              h('button', { type: 'button', class: 'btn success sm', style: { height: '28px' }, disabled: keyPoolProbeBusy.value, onClick: () => probeKeyPool(keyPoolEndpoint.value.id) }, keyPoolProbeBusy.value ? '并发检测中…' : '全池按各自代理探活'),
              h('button', { type: 'button', class: 'btn sm', style: { height: '28px' }, onClick: () => clearKeyPoolCooldown(keyPoolEndpoint.value.id) }, '全池解冻'),
              h('button', { type: 'button', class: 'btn danger sm', style: { height: '28px' }, disabled: keyPoolPruneBusy.value, onClick: () => pruneDeadKeys(keyPoolEndpoint.value.id) }, keyPoolPruneBusy.value ? '清理中…' : '清理失效 Key'),
            ]),
          ]),

          /* 1-Click Auto-Assign Proxies Panel */
          keyPoolAutoAssignOpen.value ? h('div', { class: 'cph-capi-autoassign-box' }, [
            h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '6px', gap: '8px', 'flex-wrap': 'wrap' } }, [
              h('strong', { style: { 'font-size': '12.5px', color: 'var(--ink)' } }, `🌐 选择要参与自动派发的全局代理节点（已选 ${keyPoolAutoAssignIds.value.size} / ${proxies.value.length} 个）`),
              h('div', { class: 'row', style: { gap: '5px' } }, [
                h('button', { type: 'button', class: 'cph-capi-pchip', onClick: () => { keyPoolAutoAssignIds.value = new Set(proxies.value.filter((p) => p.probeOk !== false).map((p) => p.id)); } }, '选全部在线'),
                h('button', { type: 'button', class: 'cph-capi-pchip', onClick: () => { keyPoolAutoAssignIds.value = new Set(proxies.value.map((p) => p.id)); } }, '全选'),
                h('button', { type: 'button', class: 'cph-capi-pchip', onClick: () => emit('open-global-proxies') }, '管理全局代理池 →'),
              ]),
            ]),
            proxies.value.length === 0
              ? h('div', { class: 'text-muted', style: { 'font-size': '12px', 'margin-bottom': '8px' } }, '全局代理池为空，请先点击右上角「管理全局代理池」添加 SOCKS5 / HTTP 节点。')
              : h('div', { class: 'cph-capi-model-chips', style: { 'margin-bottom': '8px', 'max-height': '84px', 'overflow-y': 'auto' } }, proxies.value.map((px) => {
                  const picked = keyPoolAutoAssignIds.value.has(px.id);
                  return h('button', {
                    key: px.id,
                    type: 'button',
                    class: wt(['cph-capi-mchip', { picked }]),
                    onClick: () => { const s = new Set(keyPoolAutoAssignIds.value); s.has(px.id) ? s.delete(px.id) : s.add(px.id); keyPoolAutoAssignIds.value = s; },
                  }, `${picked ? '✓ ' : ''}[${px.protocol}] ${px.label}${px.probeOk === false ? ' (离线)' : px.latencyMs ? ` · ${px.latencyMs}ms` : ''}`);
                })),
            h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
              h('button', { type: 'button', class: 'btn primary sm', disabled: keyPoolAutoBusy.value || proxies.value.length === 0, onClick: () => runAutoAssignKeyProxies(keyPoolEndpoint.value.id, 'round-robin') }, keyPoolAutoBusy.value ? '分配中…' : '全池按序轮询派发（1对1隔离IP）'),
              h('button', { type: 'button', class: 'btn sm', disabled: keyPoolAutoBusy.value || proxies.value.length === 0, onClick: () => runAutoAssignKeyProxies(keyPoolEndpoint.value.id, 'only-unassigned') }, '仅为未绑代理的 Key 补派'),
              h('button', { type: 'button', class: 'btn ghost sm', disabled: keyPoolAutoBusy.value, onClick: () => runAutoAssignKeyProxies(keyPoolEndpoint.value.id, 'clear-all') }, '全部恢复继承端点默认'),
            ]),
          ]) : null,

          /* Inline Append Key Box (supports structured Key | Label | Proxy | Weight | DailyLimit!) */
          keyPoolAppendOpen.value ? h('div', { class: 'cph-capi-append-box' }, [
            h('div', { style: { 'font-size': '12px', 'font-weight': '600', 'margin-bottom': '5px', color: 'var(--ink)' } }, '追加新 Key 到当前池（保留已有密钥并自动去重 · 支持顺手指定独立代理与权重）：'),
            h('div', { class: 'row', style: { gap: '8px', 'align-items': 'stretch' } }, [
              h('textarea', { class: 'textarea mono', rows: '3', style: { flex: '1', 'font-size': '11.5px' }, value: keyPoolAppendText.value, onInput: (ev) => { keyPoolAppendText.value = ev.target.value; }, placeholder: '支持纯 Key（每行一把），也支持结构化格式：\nsk-key-a | 美西主号 | 节点名称或ID | 20 | 500\nsk-key-b | 直连备用 | direct | 10' }),
              h('button', { type: 'button', class: 'btn primary sm', style: { 'align-self': 'flex-end', height: '32px' }, disabled: keyPoolAppendBusy.value || !keyPoolAppendText.value.trim(), onClick: () => appendKeysToPool(keyPoolEndpoint.value.id) }, keyPoolAppendBusy.value ? '追加中…' : '确认追加'),
            ]),
          ]) : null,

          /* Per-Key Interactive Table */
          h('div', { class: 'table-wrap', style: { 'max-height': '430px', 'overflow-y': 'auto' } }, [
            h('table', { class: 'cph-capi-kp-table' }, [
              h('thead', null, [
                h('tr', null, [
                  h('th', { style: { width: '74px' } }, '启停 / #'),
                  h('th', null, '密钥 / 备注 / 权重日限'),
                  h('th', { style: { 'min-width': '195px' } }, '独立代理通道（Fail-Closed）'),
                  h('th', null, '健康状态与今日用量'),
                  h('th', { style: { 'text-align': 'right' } }, '单 Key 操作'),
                ]),
              ]),
              h('tbody', null, (keyPoolEndpoint.value.keyStatuses || []).map((k) => {
                const isEditing = keyPoolEditingFp.value === k.fingerprint;
                const pxSelectVal = k.proxyMode === 'direct' ? '__direct__' : (k.proxyMode === 'bound' && k.proxyId ? k.proxyId : '__inherit__');
                const rowBusy = keyPoolSingleBusy.value === k.fingerprint;
                return h('tr', { key: k.fingerprint, class: { 'cph-kp-muted': !k.enabled } }, [
                  h('td', null, [
                    h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'nowrap' } }, [
                      h('button', {
                        type: 'button',
                        role: 'switch',
                        'aria-checked': String(Boolean(k.enabled)),
                        class: wt(['cph-capi-switch sm', { on: k.enabled }]),
                        disabled: rowBusy,
                        title: k.enabled ? '点击暂停使用该把 Key' : '点击重新启用该把 Key',
                        onClick: () => updateSingleKeyProfile(keyPoolEndpoint.value.id, k, { enabled: !k.enabled }),
                      }, [h('span', { class: 'cph-capi-switch-thumb' })]),
                      h('span', { class: 'mono', style: { 'font-weight': '600', 'font-size': '12px' } }, `#${k.index + 1}`),
                    ]),
                  ]),
                  h('td', null, [
                    h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                      h('span', { class: 'mono', style: { 'font-size': '12px', 'font-weight': '600' } }, k.maskedKey),
                      k.label && !isEditing ? h('span', { class: 'pill blue', style: { 'font-size': '10.5px', padding: '0 6px' } }, k.label) : null,
                    ]),
                    !isEditing ? h('div', { class: 'row text-muted tabular', style: { gap: '6px', 'font-size': '11px', 'margin-top': '3px', 'flex-wrap': 'wrap' } }, [
                      h('span', null, `权重 ${k.weight || 10}`),
                      h('span', null, k.dailyReqLimit ? `日限 ${k.todayRequests || 0}/${k.dailyReqLimit} 次` : '不限日次数'),
                      h('button', {
                        type: 'button',
                        class: 'cph-inline-link',
                        onClick: () => { keyPoolEditingFp.value = k.fingerprint; keyPoolEditDraft.value = { label: k.label || '', weight: k.weight || 10, dailyReqLimit: k.dailyReqLimit ? String(k.dailyReqLimit) : '' }; },
                      }, '编辑备注/权重'),
                    ]) : h('div', { class: 'cph-kp-inline-edit' }, [
                      h('input', { class: 'input', style: { width: '100px', height: '24px', 'font-size': '11.5px', padding: '0 6px' }, placeholder: '备注名', value: keyPoolEditDraft.value.label, onInput: (ev) => { keyPoolEditDraft.value.label = ev.target.value; } }),
                      h('input', { class: 'input tabular', type: 'number', min: '1', max: '100', style: { width: '58px', height: '24px', 'font-size': '11.5px', padding: '0 5px' }, title: '权重(1-100)', value: keyPoolEditDraft.value.weight, onInput: (ev) => { keyPoolEditDraft.value.weight = Number(ev.target.value) || 10; } }),
                      h('input', { class: 'input tabular', type: 'number', min: '0', style: { width: '68px', height: '24px', 'font-size': '11.5px', padding: '0 5px' }, placeholder: '日限次', title: '每日请求上限（留空不限）', value: keyPoolEditDraft.value.dailyReqLimit, onInput: (ev) => { keyPoolEditDraft.value.dailyReqLimit = ev.target.value; } }),
                      h('button', { type: 'button', class: 'btn primary sm', style: { height: '24px', 'font-size': '11px', padding: '0 7px' }, disabled: rowBusy, onClick: () => updateSingleKeyProfile(keyPoolEndpoint.value.id, k, { label: keyPoolEditDraft.value.label, weight: keyPoolEditDraft.value.weight, dailyReqLimit: keyPoolEditDraft.value.dailyReqLimit === '' ? null : Number(keyPoolEditDraft.value.dailyReqLimit) }) }, '保存'),
                      h('button', { type: 'button', class: 'btn ghost sm', style: { height: '24px', 'font-size': '11px', padding: '0 6px' }, onClick: () => { keyPoolEditingFp.value = ''; } }, '取消'),
                    ]),
                  ]),
                  h('td', null, [
                    h('select', {
                      class: wt(['select cph-kp-proxy-sel', { dedicated: k.proxyMode === 'bound', direct: k.proxyMode === 'direct' }]),
                      disabled: rowBusy,
                      value: pxSelectVal,
                      title: '为该把 Key 单独指定出口代理通道（Fail-Closed 严禁回退裸连）',
                      onChange: (ev) => {
                        const v = ev.target.value;
                        if (v === '__inherit__') updateSingleKeyProfile(keyPoolEndpoint.value.id, k, { proxyMode: 'inherit', proxyId: null });
                        else if (v === '__direct__') updateSingleKeyProfile(keyPoolEndpoint.value.id, k, { proxyMode: 'direct', proxyId: null });
                        else updateSingleKeyProfile(keyPoolEndpoint.value.id, k, { proxyMode: 'bound', proxyId: v });
                      },
                    }, [
                      h('option', { value: '__inherit__' }, `继承端点 (${keyPoolEndpoint.value.proxyLabel || '直连'})`),
                      h('option', { value: '__direct__' }, '⚡ 强制服务器直连'),
                      ...proxies.value.map((px) => h('option', { key: px.id, value: px.id }, `🌐 [${px.protocol}] ${px.label}${px.probeOk === false ? ' [离线]' : px.latencyMs ? ` · ${px.latencyMs}ms` : ''}`)),
                    ]),
                  ]),
                  h('td', null, [
                    h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'wrap' } }, [
                      !k.enabled
                        ? h('span', { class: 'pill' }, '已停用')
                        : k.dailyLimited
                          ? h('span', { class: 'pill amber' }, '今日达限')
                          : k.inCooldown
                            ? h('span', { class: 'pill red' }, `❄ ${k.cooldownRemainingSec}s`)
                            : !k.lastStatus ? h('span', { class: 'pill' }, '待验证')
                              : k.lastError && k.lastStatus < 400 ? h('span', { class: 'pill amber' }, '响应异常')
                              : k.lastStatus >= 400 ? h('span', { class: 'pill red' }, `HTTP ${k.lastStatus}`)
                              : h('span', { class: 'pill green' }, '最近请求正常'),
                      k.lastLatencyMs != null ? h('span', { class: 'mono text-muted', style: { 'font-size': '11px' } }, `${k.lastLatencyMs}ms`) : null,
                    ]),
                    h('div', { class: 'text-muted tabular', style: { 'font-size': '11px', 'margin-top': '2px' } }, `今日 ${k.todayRequests || 0} 次 · 进行中 ${k.inFlight || 0} · ${fmtTokCompact(k.todayTokens)} tok · ✓${k.successCount}/✗${k.failCount}`),
                    k.lastError ? h('div', { class: 'text-rose', style: { 'font-size': '10.5px', 'max-width': '190px', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }, title: k.lastError }, k.lastError) : null,
                  ]),
                  h('td', { style: { 'text-align': 'right', 'white-space': 'nowrap' } }, [
                    h('div', { class: 'row', style: { gap: '4px', 'justify-content': 'flex-end' } }, [
                      h('button', { type: 'button', class: 'btn sm', style: { height: '24px', 'font-size': '11px', padding: '0 7px' }, disabled: rowBusy || !k.enabled, title: '通过该 Key 专属代理通道探测连通性', onClick: () => probeSingleKey(keyPoolEndpoint.value.id, k) }, rowBusy ? '测中' : '单测'),
                      h('button', { type: 'button', class: 'btn sm', style: { height: '24px', 'font-size': '11px', padding: '0 7px' }, onClick: () => { const ep = keyPoolEndpoint.value; keyPoolAccId.value = ''; openTestModal(ep, k.index); } }, '对话'),
                      k.inCooldown ? h('button', { type: 'button', class: 'btn sm', style: { height: '24px', 'font-size': '11px', padding: '0 7px' }, onClick: () => clearKeyPoolCooldown(keyPoolEndpoint.value.id, k.fingerprint) }, '解冻') : null,
                      (keyPoolEndpoint.value.keyCount || 0) > 1 ? h('button', { type: 'button', class: 'btn ghost sm text-rose', style: { height: '24px', padding: '0 6px' }, title: '移除该把 Key', onClick: () => removeSingleKey(keyPoolEndpoint.value.id, k) }, [h(St, { name: 'trash', size: 11 })]) : null,
                    ]),
                  ]),
                ]);
              })),
            ]),
          ]),
        ]),
      ]) : null,

      /* MODAL 3: Interactive Test-Chat Diagnostics */
      testModalOpen.value && testModalEndpoint.value ? h('div', { class: 'modal-mask', onClick: (ev) => { if (ev.target === ev.currentTarget) testModalOpen.value = false; } }, [
        h('div', { class: 'modal-box', style: { 'max-width': '650px' } }, [
          h('div', { class: 'modal-header' }, [
            h('div', { class: 'modal-title' }, `端点对话实测 — ${testModalEndpoint.value.name}`),
            h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': '关闭', onClick: () => { testModalOpen.value = false; } }, [h(St, { name: 'close', size: 16 })]),
          ]),
          testCandidateModels.value.length > 0 ? h('div', { style: { 'margin-bottom': '10px' } }, [
            h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-bottom': '4px' } }, '快捷点选模型：'),
            h('div', { class: 'cph-capi-model-chips', style: { 'max-height': '64px', 'overflow-y': 'auto' } }, testCandidateModels.value.slice(0, 16).map((m) => h('button', {
              key: m,
              type: 'button',
              class: wt(['cph-capi-mchip mono', { picked: testForm.value.model === m }]),
              onClick: () => { testForm.value.model = m; },
            }, m))),
          ]) : null,
          h('div', { class: 'cph-capi-form-grid', style: { 'margin-bottom': '10px' } }, [
            h('div', { class: 'field', style: { margin: 0 } }, [
              h('label', null, '测试模型（可自填）'),
              h('input', { class: 'input mono', list: 'cph-capi-test-models', value: testForm.value.model, onInput: (ev) => { testForm.value.model = ev.target.value; }, placeholder: 'deepseek-chat / claude-sonnet-4-5' }),
              h('datalist', { id: 'cph-capi-test-models' }, testCandidateModels.value.map((m) => h('option', { key: m, value: m }))),
            ]),
            h('div', { class: 'field', style: { margin: 0 } }, [
              h('label', null, '入站测试协议（支持对话 / 生图 / 生视频）'),
              h('select', {
                class: 'select',
                value: testForm.value.protocol,
                onChange: (ev) => {
                  const nextP = ev.target.value;
                  testForm.value.protocol = nextP;
                  if (nextP === 'videos') testForm.value.size = '1280x720';
                  else if (nextP === 'images') testForm.value.size = '1024x1024';
                },
              }, [
                h('option', { value: 'openai' }, 'OpenAI Chat (/v1/chat/completions)'),
                h('option', { value: 'anthropic' }, 'Anthropic (/v1/messages)'),
                h('option', { value: 'responses' }, 'OpenAI Responses (/v1/responses)'),
                h('option', { value: 'images' }, 'OpenAI 生图 (/v1/images/generations)'),
                h('option', { value: 'videos' }, 'OpenAI 生视频 (/v1/videos · Sora/Veo)'),
              ]),
            ]),
            h('div', { class: 'field', style: { margin: 0 } }, [
              h('label', null, `指定 Key（共 ${testModalEndpoint.value.keyCount || 1} 把）`),
              h('select', { class: 'select', value: testForm.value.keyIndex, onChange: (ev) => { testForm.value.keyIndex = ev.target.value; } }, [
                h('option', { value: '' }, '按池内策略选择可用 Key'),
                ...(testModalEndpoint.value.keyStatuses || []).map((k) => h('option', { key: k.fingerprint, value: String(k.index), disabled: !k.healthy }, `Key #${k.index + 1}${k.label ? '·' + k.label : ''} (${k.maskedKey}) [${k.proxyLabel || '继承'}]${!k.enabled ? ' [停用]' : k.inCooldown ? ' [冷却中]' : k.dailyLimited ? ' [今日达限]' : ''}`)),
              ]),
            ]),
            testForm.value.protocol === 'images' || testForm.value.protocol === 'videos'
              ? h('div', { class: 'field', style: { margin: 0 } }, [
                  h('label', null, testForm.value.protocol === 'videos' ? '画幅尺寸 · 时长(s)' : '图片尺寸 (size)'),
                  h('div', { class: 'row', style: { gap: '6px' } }, [
                    h('select', { class: 'select mono', style: { flex: 1 }, value: testForm.value.size || '1024x1024', onChange: (ev) => { testForm.value.size = ev.target.value; } },
                      testForm.value.protocol === 'videos'
                        ? [h('option', { value: '1280x720' }, '1280x720'), h('option', { value: '720x1280' }, '720x1280'), h('option', { value: '1920x1080' }, '1920x1080')]
                        : [h('option', { value: '1024x1024' }, '1024x1024'), h('option', { value: '1536x1024' }, '1536x1024'), h('option', { value: '1024x1536' }, '1024x1536'), h('option', { value: '1792x1024' }, '1792x1024')]
                    ),
                    testForm.value.protocol === 'videos'
                      ? h('input', { class: 'input tabular', style: { width: '68px' }, type: 'number', min: '4', max: '12', value: testForm.value.seconds || '5', onInput: (ev) => { testForm.value.seconds = ev.target.value; } })
                      : null,
                  ]),
                ])
              : h('div', { class: 'field', style: { margin: 0 } }, [
                  h('label', null, 'Max Tokens'),
                  h('input', { class: 'input tabular', type: 'number', min: '8', max: '4096', value: testForm.value.maxTokens, onInput: (ev) => { testForm.value.maxTokens = Number(ev.target.value) || 128; } }),
                ]),
          ]),
          h('div', { class: 'field' }, [
            h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '4px' } }, [
              h('label', { style: { margin: 0 } }, '提示词 (Prompt)'),
              h('div', { class: 'row', style: { gap: '4px' } }, [
                { l: '连通打招呼', p: '请回复 OK 并简述你的模型身份。' },
                { l: 'JSON 格式', p: '请仅输出合法 JSON：{"status":"ok","model":"你的名字"}' },
                { l: '代码测试', p: '用 Python 写一行快速排序函数。' },
              ].map((pr) => h('button', { key: pr.l, type: 'button', class: 'cph-capi-pchip', onClick: () => { testForm.value.prompt = pr.p; } }, pr.l))),
            ]),
            h('textarea', { class: 'textarea', rows: '3', value: testForm.value.prompt, onInput: (ev) => { testForm.value.prompt = ev.target.value; } }),
          ]),
          testResult.value ? h('div', { class: wt(['cph-capi-test-res', testResult.value.ok ? 'ok' : 'fail']) }, [
            h('div', { class: 'row', style: { gap: '6px', 'margin-bottom': '6px', 'flex-wrap': 'wrap', 'justify-content': 'space-between' } }, [
              h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                h('span', { class: wt(['pill', testResult.value.ok ? 'green' : 'red']) }, testResult.value.ok ? `HTTP ${testResult.value.statusCode} · 成功` : `HTTP ${testResult.value.statusCode} · 失败`),
                h('span', { class: 'pill mono' }, `${testResult.value.latencyMs}ms`),
                testResult.value.keyIndex != null ? h('span', { class: 'pill blue mono' }, `Key #${testResult.value.keyIndex + 1}${testResult.value.keyLabel ? ' · ' + testResult.value.keyLabel : ''}`) : null,
                testResult.value.proxyLabel ? h('span', { class: 'pill purple mono' }, `出口：${testResult.value.proxyLabel}`) : null,
                testResult.value.mappedModel && testResult.value.mappedModel !== testResult.value.model ? h('span', { class: 'pill amber mono' }, `映射→${testResult.value.mappedModel}`) : null,
                testResult.value.usage ? h('span', { class: 'text-muted mono', style: { 'font-size': '11px' } }, `in=${testResult.value.usage.prompt_tokens ?? testResult.value.usage.input_tokens ?? 0} out=${testResult.value.usage.completion_tokens ?? testResult.value.usage.output_tokens ?? 0}`) : null,
              ]),
              h('button', { type: 'button', class: 'btn ghost sm', style: { height: '22px', 'font-size': '11px' }, onClick: () => copyAny(testResult.value.fullReply || testResult.value.replyPreview || '', '实测回复') }, '复制'),
            ]),
            testResult.value.resolvedUrl ? h('div', { class: 'mono text-muted', style: { 'font-size': '11px', 'margin-bottom': '6px', 'word-break': 'break-all' } }, `上游请求：POST ${testResult.value.resolvedUrl}`) : null,
            Array.isArray(testResult.value.images) && testResult.value.images.length > 0
              ? h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fill, minmax(160px, 1fr))', gap: '8px', 'margin-bottom': '8px' } }, testResult.value.images.map((im, idx) => {
                  const src = im.b64_json ? `data:image/png;base64,${im.b64_json}` : im.url;
                  return h('div', { key: idx, style: { border: '1px solid var(--border)', 'border-radius': '6px', overflow: 'hidden', background: '#fff' } }, [
                    src ? h('img', { src, alt: 'generated', style: { width: '100%', 'max-height': '200px', 'object-fit': 'contain', display: 'block', cursor: 'zoom-in' }, onClick: () => window.open(src, '_blank', 'noopener,noreferrer') }) : null,
                  ]);
                }))
              : null,
            testResult.value.video?.id
              ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '8px', 'margin-bottom': '8px', padding: '8px 10px', border: '1px solid var(--border)', 'border-radius': '6px', background: 'var(--surface, #fff)' } }, [
                  h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px', 'flex-wrap': 'wrap' } }, [
                    h('span', { class: 'mono', style: { 'font-size': '12px' } }, `任务 ID: ${testResult.value.video.id} · ${testResult.value.video.status} (${testResult.value.video.progress || 0}%)`),
                    h('button', { type: 'button', class: 'btn sm', disabled: testVideoPolling.value, onClick: pollTestVideoStatus }, testVideoPolling.value ? '查询中…' : '刷新视频状态'),
                  ]),
                  testResult.value.video.contentUrl
                    ? h('video', { src: testResult.value.video.contentUrl, controls: true, playsinline: true, style: { width: '100%', 'max-height': '240px', 'border-radius': '6px', background: '#000' } })
                    : null,
                ])
              : null,
            h('pre', { class: 'mono', style: { margin: 0, 'white-space': 'pre-wrap', 'word-break': 'break-word', 'font-size': '12px', color: 'var(--ink)', 'max-height': '200px', 'overflow-y': 'auto' } }, testResult.value.fullReply || testResult.value.replyPreview || '无文本返回'),
          ]) : null,
          h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '8px' } }, [
            h('button', { type: 'button', class: 'btn', onClick: () => { testModalOpen.value = false; } }, '关闭'),
            h('button', { type: 'button', class: 'btn primary', disabled: testBusy.value || !testForm.value.model.trim(), onClick: runInteractiveTestChat }, testBusy.value ? '正在发送实测…' : '发送对话实测'),
          ]),
        ]),
      ]) : null,

      /* MODAL 4: Upgraded Publish to Router (/v1) Modal with Alias/Prefix */
      showPublish.value ? h('div', { class: 'modal-mask', onClick: (ev) => { if (ev.target === ev.currentTarget && !pubBusy.value) showPublish.value = false; } }, [
        h('div', { class: 'modal-box', style: { 'max-width': '720px' } }, [
          h('div', { class: 'modal-header' }, [
            h('div', { class: 'modal-title' }, '同步并发布自定义 API 模型到 /v1 全局路由'),
            h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': '关闭', disabled: pubBusy.value, onClick: () => { showPublish.value = false; } }, [h(St, { name: 'close', size: 16 })]),
          ]),
          h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'margin-bottom': '10px' } }, [
            h('select', { class: 'select', style: { flex: '1', 'min-width': '200px' }, value: pubAccountId.value, disabled: pubSyncing.value || pubBusy.value, onChange: ev => switchPublishSource(ev.target.value) }, [
              h('option', { value: '' }, '所有自定义 API 端点汇聚列表'),
              ...endpoints.value.map((a) => h('option', { key: a.id, value: a.id }, a.name)),
            ]),
            h('button', { type: 'button', class: 'btn sm', disabled: pubBusy.value || pubSyncing.value || endpoints.value.length === 0, onClick: syncInPublish }, [h(St, { name: 'refresh', size: 13 }), pubSyncing.value ? ' 拉取中…' : ' 拉取远端 /models']),
          ]),
          h('div', { class: 'cph-capi-form-grid-3', style: { 'margin-bottom': '10px' } }, [
            h('div', { class: 'field', style: { margin: 0 } }, [
              h('label', null, '已有同名路由时'),
              h('select', { class: 'select', value: pubMode.value, onChange: (ev) => { pubMode.value = ev.target.value; } }, [
                h('option', { value: 'create-or-append' }, '追加为新顺位目标（推荐）'),
                h('option', { value: 'create-only' }, '仅创建尚不存在的路由'),
              ]),
            ]),
            h('div', { class: 'field', style: { margin: 0 } }, [
              h('label', null, '统一路由名前缀（可选防冲突）'),
              h('input', { class: 'input mono', value: pubPrefix.value, onInput: (ev) => { pubPrefix.value = ev.target.value; }, placeholder: '如 relay/ 或留空' }),
            ]),
            h('div', { class: 'field', style: { margin: 0, display: 'flex', 'align-items': 'flex-end', 'padding-bottom': '6px' } }, [
              pubAccountId.value ? h('label', { class: 'row', style: { cursor: 'pointer', gap: '6px', 'font-size': '12px' } }, [
                h('input', { type: 'checkbox', checked: pubPinAccount.value, onChange: (ev) => { pubPinAccount.value = ev.target.checked; } }),
                h('span', null, '精确绑定此端点'),
              ]) : h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '指向整个自定义 API 池'),
            ]),
          ]),
          h('div', { class: 'row', style: { gap: '6px', 'margin-bottom': '8px', 'flex-wrap': 'wrap' } }, [
            h('input', { class: 'input mono', style: { flex: '1', 'min-width': '160px' }, placeholder: '过滤模型名…', value: pubSearch.value, onInput: (ev) => { pubSearch.value = ev.target.value; } }),
            h('button', { type: 'button', class: 'btn sm', onClick: () => selectPubFilter('unrouted') }, '仅选未入路由'),
            h('button', { type: 'button', class: 'btn sm', onClick: () => selectPubFilter('all') }, '全选当前'),
            h('button', { type: 'button', class: 'btn sm', onClick: () => selectPubFilter('none') }, '清空'),
            h('span', { class: 'pill blue' }, `已选 ${pubSelected.value.size}`),
          ]),
          h('div', { class: 'cph-capi-pub-list' }, [
            pubFilteredModels.value.length === 0
              ? h('div', { class: 'text-muted', style: { 'text-align': 'center', padding: '24px 12px', 'font-size': '12.5px' } }, '暂无可选模型，请先点击右上角「拉取远端 /models」')
              : pubFilteredModels.value.map((m) => {
                  const checked = pubSelected.value.has(m.id);
                  return h('div', { key: m.id, class: wt(['cph-capi-pub-row', { checked }]) }, [
                    h('label', { class: 'row', style: { gap: '7px', flex: '1', 'min-width': 0, cursor: 'pointer' } }, [
                      h('input', { type: 'checkbox', checked, onChange: () => togglePubModel(m.id) }),
                      h('span', { class: 'mono', style: { overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap', 'font-size': '12px' }, title: m.id }, m.id),
                      m.routed ? h('span', { class: 'pill green', style: { 'font-size': '10px', padding: '0 5px', 'flex-shrink': '0' } }, '已入路由') : null,
                    ]),
                    pubAccountId.value && pubPinAccount.value && effectiveUnifiedName(m.id) === m.id && endpointByIdForQuickAdd.value ? renderQuickAdd(endpointByIdForQuickAdd.value, m.id) : null,
                    checked ? h('div', { class: 'row', style: { gap: '5px', 'flex-shrink': '0' } }, [
                      h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, '→ /v1'),
                      h('input', {
                        class: 'input mono',
                        style: { width: '175px', height: '24px', 'font-size': '11.5px', padding: '0 6px' },
                        placeholder: effectiveUnifiedName(m.id),
                        value: pubAliasMap.value[m.id] ?? '',
                        onInput: (ev) => { pubAliasMap.value = { ...pubAliasMap.value, [m.id]: ev.target.value }; },
                      }),
                    ]) : null,
                  ]);
                }),
          ]),
          h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '8px', 'margin-top': '12px' } }, [
            h('button', { type: 'button', class: 'btn', disabled: pubBusy.value, onClick: () => { showPublish.value = false; } }, '取消'),
            h('button', { type: 'button', class: 'btn primary', disabled: pubBusy.value || pubSyncing.value || pubSelected.value.size === 0, onClick: submitPublish }, pubBusy.value ? '发布中…' : `确认发布 ${pubSelected.value.size} 个模型到 /v1`),
          ]),
        ]),
      ]) : null,

      /* MODAL 6: Portable JSON Backup & Restore Modal */
      backupModalOpen.value ? h('div', { class: 'modal-mask', onClick: (ev) => { if (ev.target === ev.currentTarget) backupModalOpen.value = false; } }, [
        h('div', { class: 'modal-box', style: { 'max-width': '680px' } }, [
          h('div', { class: 'modal-header' }, [
            h('div', { class: 'row', style: { gap: '10px', 'flex-wrap': 'wrap' } }, [
              h('div', { class: 'modal-title' }, '自定义 API 池备份与 JSON 迁移恢复'),
              h('div', { class: 'segmented' }, [
                h('button', { type: 'button', class: ['seg-btn', { active: backupTab.value === 'export' }], onClick: () => { backupTab.value = 'export'; loadBackupExport(); } }, '导出配置'),
                h('button', { type: 'button', class: ['seg-btn', { active: backupTab.value === 'import' }], onClick: () => { backupTab.value = 'import'; } }, 'JSON 导入恢复'),
              ]),
            ]),
            h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': '关闭', onClick: () => { backupModalOpen.value = false; } }, [h(St, { name: 'close', size: 16 })]),
          ]),
          backupTab.value === 'export' ? h('div', null, [
            h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap', 'margin-bottom': '10px' } }, [
              h('label', { class: 'row', style: { gap: '7px', cursor: 'pointer', 'font-size': '12.5px', 'font-weight': '600' } }, [
                h('input', { type: 'checkbox', checked: backupIncludeSecrets.value, onChange: (ev) => { backupIncludeSecrets.value = ev.target.checked; loadBackupExport(); } }),
                h('span', null, '包含完整未脱敏 API Key（用于本人迁移恢复；分享模板请勿勾选）'),
              ]),
              h('div', { class: 'row', style: { gap: '6px' } }, [
                h('button', { type: 'button', class: 'btn sm', disabled: backupBusy.value, onClick: () => copyAny(backupExportJson.value, '配置 JSON') }, [h(St, { name: 'copy', size: 12 }), ' 复制']),
                h('button', { type: 'button', class: 'btn primary sm', disabled: backupBusy.value, onClick: downloadBackupJson }, '下载 .json'),
              ]),
            ]),
            h('textarea', { class: 'textarea mono', rows: '12', readonly: true, style: { 'font-size': '11.5px', background: '#0f172a', color: '#e2e8f0' }, value: backupBusy.value ? '正在生成导出包…' : backupExportJson.value }),
          ]) : h('div', null, [
            h('div', { class: 'text-muted', style: { 'font-size': '12px', 'margin-bottom': '8px' } }, '粘贴此前导出的 JSON 备份（包含端点、每把 Key 的备注/权重/日限与代理名称），系统将自动按代理名称重新匹配绑定：'),
            h('textarea', { class: 'textarea mono', rows: '11', style: { 'font-size': '11.5px' }, value: backupImportText.value, onInput: (ev) => { backupImportText.value = ev.target.value; }, placeholder: '{"format":"cph-custom-api-bundle-v2","endpoints":[...]}' }),
            h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '8px', 'margin-top': '10px' } }, [
              h('button', { type: 'button', class: 'btn', onClick: () => { backupModalOpen.value = false; } }, '取消'),
              h('button', { type: 'button', class: 'btn primary', disabled: backupBusy.value || !backupImportText.value.trim(), onClick: submitBackupImport }, backupBusy.value ? '正在导入…' : '一键恢复导入'),
            ]),
          ]),
        ]),
      ]) : null,

      /* MODAL 5: Snippets Modal */
      showSnippets.value ? h('div', { class: 'modal-mask', onClick: (ev) => { if (ev.target === ev.currentTarget) showSnippets.value = false; } }, [
        h('div', { class: 'modal-box', style: { 'max-width': '640px' } }, [
          h('div', { class: 'modal-header' }, [
            h('div', { class: 'modal-title' }, '自定义 API 接入代码（统一走全局 /v1 路由）'),
            h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': '关闭', onClick: () => { showSnippets.value = false; } }, [h(St, { name: 'close', size: 16 })]),
          ]),
          h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap', 'margin-bottom': '10px' } }, [
            h('div', { class: 'segmented' }, [
              h('button', { type: 'button', class: ['seg-btn', { active: snipScope.value === 'global' }], onClick: () => { snipScope.value = 'global'; } }, '全局统一 /v1'),
              h('button', { type: 'button', class: ['seg-btn', { active: snipScope.value === 'custom' }], onClick: () => { snipScope.value = 'custom'; } }, '专池 /custom-api/v1'),
            ]),
            h('div', { class: 'segmented' }, [
              { id: 'openai', l: 'OpenAI' }, { id: 'anthropic', l: 'Anthropic' }, { id: 'responses', l: 'Responses' }, { id: 'python', l: 'Python' }, { id: 'env', l: 'CLI Env' },
            ].map((tb) => h('button', { key: tb.id, type: 'button', class: ['seg-btn', { active: snipTab.value === tb.id }], onClick: () => { snipTab.value = tb.id; } }, tb.l))),
          ]),
          h('pre', { class: 'mono', style: { background: '#0f172a', color: '#e2e8f0', padding: '12px', 'border-radius': '8px', 'overflow-x': 'auto', 'font-size': '12px', margin: '0 0 12px' } }, snippetText.value),
          h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '8px' } }, [
            h('button', { type: 'button', class: 'btn sm', onClick: () => { showSnippets.value = false; } }, '关闭'),
            h('button', { type: 'button', class: 'btn primary sm', onClick: () => copyAny(snippetText.value, '接入代码') }, [h(St, { name: 'copy', size: 13 }), ' 复制代码']),
          ]),
        ]),
      ]) : null,

      /* MODAL 6: Portable Account Credential Export/Import */
      credModalMode.value && globalThis.__CPH_PRO__?.AccountCredentialModal
        ? h(globalThis.__CPH_PRO__.AccountCredentialModal, {
            mode: credModalMode.value,
            channelId: 'custom-api',
            channelName: '自定义 API 池',
            account: credModalAccount.value,
            proxies: proxies.value,
            onClose: () => { credModalMode.value = ''; credModalAccount.value = null; },
            onImported: () => { loadAll(); emit('refresh-sidebar'); },
            onNotify: (msg, lv) => emit('notify', msg, lv),
          })
        : null,
    ]);
  },
});
}



export function create_ActivitiesTabPro() {
  const R = globalThis.__CPH_RUNTIME__;
  const { defineComponent, ref, computed, watch, onMounted, createVNode: h } = R.vue;
  const api = R.apiFetch;
  const Icon = R.Icon;

  const KIND_INFO = {
    daily_checkin: { label: '每日签到', badge: '每日签到', cls: 'green', desc: '每天 00:00（北京时间）重置，适合开启定时自动签到或一键补签。' },
    scheduled_recurring: { label: '长期固定时段活动', badge: '周期/时段', cls: 'amber', desc: '每周 / 每日固定窗口或阶段性活动，支持每项独立 Cron 与生效起止日期。' },
    one_time: { label: '一次性活动', badge: '一次性', cls: 'purple', desc: '单账号仅领一次的新手/首登礼包，已永久领过的账号将自动跳过。' },
    query: { label: '余额与探测', badge: '探测/查询', cls: 'blue', desc: '只读积分同步、套餐探测与运维检查，不混入每日领奖流程。' },
  };

  function classifyLocal(act) {
    if (act && act.scheduleKind && KIND_INFO[act.scheduleKind]) return act.scheduleKind;
    if (!act) return 'query';
    if (act.category === 'quota' || act.category === 'maintenance' || /get_activity_status|preview_plans|probe_balance|user_profile|caller_identity|get_captcha_config/.test(act.id || '')) return 'query';
    if (act.category === 'checkin') return 'daily_checkin';
    if (/first_login|claim_rewards|newbie|one_time/i.test(act.id || '')) return 'one_time';
    return 'scheduled_recurring';
  }

  function fmtShortTime(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    const now = new Date();
    const hm = d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === now.toDateString() ? `今日 ${hm}` : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }

  return defineComponent({
    name: 'ActivitiesTabPro',
    props: { channelMeta: Object, accounts: Array, config: Object },
    emits: ['refresh', 'notify'],
    setup(props, { emit }) {
      const subTab = ref('daily_checkin');
      const loading = ref(true);
      const probing = ref(false);
      const runningKey = ref('');
      const savingCfg = ref(false);
      const latestByAcc = ref({});
      const previewsByAcc = ref({});
      const recentLogs = ref([]);
      const recentLogLimit = ref(50);
      const supportsPreview = ref(false);
      const selectedAccId = ref('');
      const schedDrafts = ref({});
      const cfgForm = ref({
        autoCheckinEnabled: false,
        checkinCron: '',
        autoClaimEnabled: false,
        claimCron: '',
      });

      const allActs = computed(() => (props.channelMeta?.activities || []).map((a) => ({
        ...a,
        _kind: classifyLocal(a),
      })));
      const enabledAccounts = computed(() => (props.accounts || []).filter((a) => a.enabled));

      const grouped = computed(() => ({
        daily_checkin: allActs.value.filter((a) => a._kind === 'daily_checkin'),
        scheduled_recurring: allActs.value.filter((a) => a._kind === 'scheduled_recurring'),
        one_time: allActs.value.filter((a) => a._kind === 'one_time'),
        query: allActs.value.filter((a) => a._kind === 'query'),
      }));

      function syncDraftsFromConfig() {
        const cfg = props.config || {};
        cfgForm.value = {
          autoCheckinEnabled: Boolean(cfg.autoCheckinEnabled),
          checkinCron: cfg.checkinCron || props.channelMeta?.defaultCheckinCron || '5 9 * * *',
          autoClaimEnabled: Boolean(cfg.autoClaimEnabled),
          claimCron: cfg.claimCron || props.channelMeta?.defaultClaimCron || '10 9 * * *',
        };
        const exMap = {};
        for (const ex of (cfg.extraSchedules || [])) {
          if (ex && ex.activityId && !exMap[ex.activityId]) exMap[ex.activityId] = ex;
        }
        const nextDrafts = {};
        for (const a of allActs.value) {
          if (a._kind === 'scheduled_recurring' || (a._kind === 'daily_checkin' && !a.isPrimaryCheckin)) {
            const ex = exMap[a.id];
            nextDrafts[a.id] = {
              enabled: Boolean(ex?.enabled),
              cron: ex?.cron || a.recommendedCron || '10 9 * * *',
              label: ex?.label || '',
              windowStart: ex?.windowStart || '',
              windowEnd: ex?.windowEnd || '',
              hasSaved: Boolean(ex),
            };
          }
        }
        schedDrafts.value = nextDrafts;
      }

      function pickInitialTab() {
        if (grouped.value.daily_checkin.length > 0) subTab.value = 'daily_checkin';
        else if (grouped.value.scheduled_recurring.length > 0) subTab.value = 'scheduled_recurring';
        else if (grouped.value.one_time.length > 0) subTab.value = 'one_time';
        else subTab.value = 'query';
      }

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
        } catch (err) {
          emit('notify', err?.message || '加载活动数据失败', 'error');
        } finally {
          loading.value = false;
        }
      }

      function accountStatusFor(accId, act) {
        const last = latestByAcc.value?.[accId]?.[act.id] || null;
        const prev = previewsByAcc.value?.[accId]?.[act.id] || null;
        if (act._kind === 'one_time') {
          if (last && (last.everSucceeded || last.success)) {
            return { state: 'done', label: '已永久领取', cls: 'green', detail: last.rewardSummary || last.message || fmtShortTime(last.lastSuccessAt || last.createdAt), ts: last.lastSuccessAt || last.createdAt };
          }
          if (prev?.status === 'completed') {
            return { state: 'done', label: '已永久领取', cls: 'green', detail: prev.detail || prev.label, ts: prev.checkedAt };
          }
          if (prev?.status === 'claimable') {
            return { state: 'pending', label: '可领取', cls: 'amber', detail: prev.detail || prev.label, ts: prev.checkedAt };
          }
          if (prev?.status === 'ineligible') {
            return { state: 'ineligible', label: prev.label || '不满足条件', cls: '', detail: prev.detail || '', ts: prev.checkedAt };
          }
          if (last && !last.success) {
            return { state: 'failed', label: '上次失败', cls: 'red', detail: last.message, ts: last.createdAt };
          }
          return { state: 'pending', label: '未领取', cls: 'amber', detail: '尚未领取此一次性活动', ts: null };
        }
        if (act._kind === 'query') {
          if (!last) return { state: 'idle', label: '未执行', cls: '', detail: '', ts: null };
          return last.success
            ? { state: 'done', label: '成功', cls: 'green', detail: last.rewardSummary || last.message, ts: last.createdAt }
            : { state: 'failed', label: '失败', cls: 'red', detail: last.message, ts: last.createdAt };
        }
        if (prev && prev.checkedAt && (!last || !last.isToday || prev.checkedAt >= last.createdAt)) {
          if (prev.status === 'completed') return { state: 'done', label: prev.label || '今日已完成', cls: 'green', detail: prev.detail || '', ts: prev.checkedAt };
          if (prev.status === 'claimable') return { state: 'pending', label: prev.label || '可领取', cls: 'amber', detail: prev.detail || '', ts: prev.checkedAt };
          if (prev.status === 'ineligible') return { state: 'ineligible', label: prev.label || '暂未开窗', cls: '', detail: prev.detail || '', ts: prev.checkedAt };
        }
        if (last?.isToday && (last.skipped || last.rawDetail?.skipped || ['网页态跳过', '无活动'].includes(last.rewardSummary))) return { state: 'ineligible', label: '跳过', cls: '', detail: last.message, ts: last.createdAt };
        if (last && (last.isTodaySuccess || (last.isToday && last.success))) {
          return { state: 'done', label: '今日已完成', cls: 'green', detail: last.rewardSummary || last.message, ts: last.createdAt };
        }
        if (last && last.isToday && !last.success) {
          return { state: 'failed', label: '今日失败', cls: 'red', detail: last.message, ts: last.createdAt };
        }
        return { state: 'pending', label: '今日待执行', cls: 'amber', detail: last ? `上次: ${fmtShortTime(last.createdAt)}` : '尚未执行', ts: last?.createdAt || null };
      }

      function summarizeAct(act) {
        let done = 0; let pending = 0; let failed = 0; let ineligible = 0;
        const accRows = enabledAccounts.value.map((acc) => {
          const st = accountStatusFor(acc.id, act);
          if (st.state === 'done') done++;
          else if (st.state === 'failed') { failed++; pending++; }
          else if (st.state === 'ineligible') ineligible++;
          else pending++;
          return { acc, st };
        });
        return { total: enabledAccounts.value.length, done, pending, failed, ineligible, accRows };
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
          emit('notify', `实时探测完成：已检查 ${res.probedAccounts || 0} 个启用账号的可领活动`);
        } catch (err) {
          emit('notify', err?.message || '活动探测失败', 'error');
        } finally {
          probing.value = false;
        }
      }

      async function runActivity(act, opts = {}) {
        const key = `${act.id}:${opts.accountId || (opts.onlyPending ? 'pending' : 'all')}`;
        if (runningKey.value) return;
        runningKey.value = key;
        try {
          const body = {};
          if (opts.accountId) body.accountId = opts.accountId;
          if (opts.onlyPending) body.onlyPending = true;
          const res = await api(`/api/channels/${props.channelMeta.id}/activities/${act.id}/run`, {
            method: 'POST',
            body: JSON.stringify(body),
            timeoutMs: 120000,
          });
          const capTasks = typeof R.extractCaptchaTasks === 'function'
            ? R.extractCaptchaTasks(res, {
                channelId: props.channelMeta.id,
                channelName: props.channelMeta.name,
                activityId: act.id,
                activityName: act.name,
                accountId: opts.accountId || '',
              })
            : [];
          if (capTasks.length > 0 && typeof R.resolveCheckinCaptchas === 'function') {
            const capOut = await R.resolveCheckinCaptchas(capTasks, { notify: (m, l) => emit('notify', m, l) });
            const preOk = res.batch ? (res.results || []).filter((x) => x.success && !x.skipped).length : 0;
            const totalCnt = res.batch ? Math.max((res.results || []).length, capTasks.length) : 1;
            emit('notify', `[${act.name}] 签到与滑块核验完成：成功 ${preOk + capOut.succeeded} / ${totalCnt}`, (preOk + capOut.succeeded) > 0 ? 'success' : 'warn');
          } else if (res.batch) {
            const list = Array.isArray(res.results) ? res.results : [];
            const ok = list.filter((x) => x.success).length;
            const fail = list.length - ok;
            if (list.length === 0) {
              emit('notify', opts.onlyPending ? `[${act.name}] 所有启用账号均已完成，无需重复领取` : `[${act.name}] 当前没有可执行的启用账号`);
            } else {
              emit('notify', `[${act.name}] 执行完成：成功 ${ok} / 失败 ${fail}`, fail > 0 ? 'warn' : 'success');
            }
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

      async function saveMainSchedule() {
        if (savingCfg.value) return;
        savingCfg.value = true;
        try {
          await api(`/api/channels/${props.channelMeta.id}/config`, {
            method: 'PATCH',
            body: JSON.stringify({
              autoCheckinEnabled: cfgForm.value.autoCheckinEnabled,
              checkinCron: cfgForm.value.checkinCron.trim(),
              autoClaimEnabled: cfgForm.value.autoClaimEnabled,
              claimCron: cfgForm.value.claimCron.trim(),
            }),
          });
          emit('notify', '专区主定时配置已保存并生效');
          emit('refresh');
        } catch (err) {
          emit('notify', err?.message || '保存定时失败', 'error');
        } finally {
          savingCfg.value = false;
        }
      }

      async function saveActivitySchedule(actId, remove = false) {
        if (savingCfg.value) return;
        const draft = schedDrafts.value[actId];
        if (!draft && !remove) return;
        savingCfg.value = true;
        try {
          const existing = Array.isArray(props.config?.extraSchedules) ? [...props.config.extraSchedules] : [];
          const filtered = existing.filter((x) => x && x.activityId !== actId);
          if (!remove) {
            filtered.push({
              activityId: actId,
              cron: String(draft.cron || '').trim(),
              enabled: Boolean(draft.enabled),
              ...(String(draft.label || '').trim() ? { label: String(draft.label).trim() } : {}),
              ...(String(draft.windowStart || '').trim() ? { windowStart: String(draft.windowStart).trim() } : {}),
              ...(String(draft.windowEnd || '').trim() ? { windowEnd: String(draft.windowEnd).trim() } : {}),
            });
          }
          await api(`/api/channels/${props.channelMeta.id}/config`, {
            method: 'PATCH',
            body: JSON.stringify({ extraSchedules: filtered }),
          });
          emit('notify', remove ? '已移除该活动独立定时' : '活动独立定时与生效时段已保存');
          emit('refresh');
        } catch (err) {
          emit('notify', err?.message || '保存活动定时失败', 'error');
        } finally {
          savingCfg.value = false;
        }
      }

      watch(() => props.channelMeta?.id, () => {
        syncDraftsFromConfig();
        pickInitialTab();
        loadActivities();
      }, { immediate: true });
      watch(() => props.config, () => { syncDraftsFromConfig(); }, { deep: true });
      watch(() => props.accounts, (list) => {
        const arr = list || [];
        if (!arr.length) { selectedAccId.value = ''; return; }
        if (!arr.some((a) => a.id === selectedAccId.value)) {
          selectedAccId.value = (arr.find((a) => a.enabled) || arr[0]).id;
        }
      }, { immediate: true });
      onMounted(() => { loadActivities(); });

      function renderActivityCard(act) {
        const sum = summarizeAct(act);
        const kindMeta = KIND_INFO[act._kind] || KIND_INFO.query;
        const draft = schedDrafts.value[act.id];
        const isOneTime = act._kind === 'one_time';
        const isQuery = act._kind === 'query';
        const busyAll = runningKey.value === `${act.id}:all`;
        const busyPending = runningKey.value === `${act.id}:pending`;

        return h('div', { key: act.id, class: 'cph-act-card' }, [
          h('div', { class: 'cph-act-card-head' }, [
            h('div', { style: { 'min-width': '0', flex: '1' } }, [
              h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap', 'margin-bottom': '4px' } }, [
                h('span', { class: `pill ${kindMeta.cls}`, style: { 'font-size': '10.5px' } }, act.frequencyLabel || kindMeta.badge),
                act.isPrimaryCheckin ? h('span', { class: 'pill blue', style: { 'font-size': '10px' } }, '主签到') : null,
                act.includedInPrimaryCheckin ? h('span', { class: 'pill', style: { 'font-size': '10px' } }, '已含于主签到') : null,
                h('span', { class: 'mono text-muted', style: { 'font-size': '11px' } }, act.id),
              ]),
              h('div', { class: 'cph-act-title' }, act.name),
            ]),
            !isQuery ? h('span', { class: `pill ${sum.pending === 0 && sum.total > 0 ? 'green' : sum.failed > 0 ? 'red' : 'amber'} tabular` },
              isOneTime ? `已领 ${sum.done}/${sum.total}` : `今日 ${sum.done}/${sum.total}`
            ) : null,
          ]),
          h('div', { class: 'cph-act-desc' }, act.description || ''),
          act.windowHint ? h('div', { class: 'cph-act-hint' }, `⏰ ${act.windowHint}`) : null,
          h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
            !isQuery && act.supportsBatch ? h('button', {
              type: 'button',
              class: 'btn primary sm',
              disabled: Boolean(runningKey.value) || sum.total === 0,
              onClick: () => runActivity(act, { onlyPending: true }),
            }, busyPending ? '执行中...' : (isOneTime ? `仅补领未领账号 (${sum.pending})` : `一键补签/补领 (${sum.pending})`)) : null,
            act.supportsBatch ? h('button', {
              type: 'button',
              class: isQuery ? 'btn primary sm' : 'btn sm',
              disabled: Boolean(runningKey.value) || sum.total === 0,
              onClick: () => runActivity(act, { onlyPending: false }),
            }, busyAll ? '执行中...' : (isQuery ? '批量查询/刷新' : '全量执行')) : null,
          ]),
          // Per-activity independent schedule editor for recurring / secondary daily tasks
          draft ? h('div', { class: 'cph-act-sched' }, [
            h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px' } }, [
              h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px', 'font-weight': '600' } }, [
                h('input', {
                  type: 'checkbox',
                  checked: draft.enabled,
                  onChange: (ev) => { draft.enabled = Boolean(ev.target.checked); },
                }),
                '启用独立固定时段定时',
              ]),
              draft.hasSaved ? h('span', { class: `pill ${draft.enabled ? 'green' : ''}`, style: { 'font-size': '10px' } }, draft.enabled ? '已挂载' : '已暂停') : h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, '未单独配置'),
            ]),
            h('div', { class: 'cph-act-sched-row' }, [
              h('input', {
                class: 'input mono',
                style: { width: '132px', height: '28px', 'font-size': '11.5px' },
                value: draft.cron,
                placeholder: act.recommendedCron || '10 19 * * 1',
                title: '北京时间 5 位 Cron（分 时 日 月 周）',
                onInput: (ev) => { draft.cron = ev.target.value; },
              }),
              h('input', {
                class: 'input',
                style: { width: '126px', height: '28px', 'font-size': '11.5px' },
                value: draft.windowStart,
                placeholder: '开始 YYYY-MM-DD',
                title: '可选：生效开始日期（北京时间）',
                onInput: (ev) => { draft.windowStart = ev.target.value; },
              }),
              h('input', {
                class: 'input',
                style: { width: '126px', height: '28px', 'font-size': '11.5px' },
                value: draft.windowEnd,
                placeholder: '结束 YYYY-MM-DD',
                title: '可选：生效结束日期（北京时间）',
                onInput: (ev) => { draft.windowEnd = ev.target.value; },
              }),
            ]),
            h('div', { class: 'cph-act-sched-row' }, [
              h('input', {
                class: 'input',
                style: { flex: '1', 'min-width': '120px', height: '28px', 'font-size': '11.5px' },
                value: draft.label,
                placeholder: '备注（如：每周一晚特惠 / 暑期活动）',
                onInput: (ev) => { draft.label = ev.target.value; },
              }),
              h('button', { type: 'button', class: 'btn sm primary', disabled: savingCfg.value, onClick: () => saveActivitySchedule(act.id, false) }, '保存定时'),
              draft.hasSaved ? h('button', { type: 'button', class: 'btn sm ghost', disabled: savingCfg.value, onClick: () => saveActivitySchedule(act.id, true) }, '移除') : null,
            ]),
          ]) : null,
          // Per-account compact status chips
          sum.accRows.length > 0 ? h('div', { class: 'cph-act-acc-chips' }, sum.accRows.map(({ acc, st }) =>
            h('button', {
              key: acc.id,
              type: 'button',
              class: `pill ${st.cls}`,
              style: { cursor: 'pointer', 'font-size': '11px', border: '1px solid var(--border)' },
              title: `${acc.name} · ${st.label}${st.detail ? ' · ' + st.detail : ''}（点击单号执行）`,
              disabled: Boolean(runningKey.value),
              onClick: () => runActivity(act, { accountId: acc.id }),
            }, `${acc.name}: ${st.label}`)
          )) : h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '当前专区暂无启用账号'),
        ]);
      }

      return () => {
        const dailyActs = grouped.value.daily_checkin;
        const recActs = grouped.value.scheduled_recurring;
        const oneTimeActs = grouped.value.one_time;
        const queryActs = grouped.value.query;
        const dailyPrimary = dailyActs.find((a) => a.isPrimaryCheckin) || dailyActs[0];
        const dailySum = dailyPrimary ? summarizeAct(dailyPrimary) : { total: enabledAccounts.value.length, done: 0, pending: 0 };
        const oneTimePending = oneTimeActs.reduce((s, a) => s + summarizeAct(a).pending, 0);
        const oneTimeDone = oneTimeActs.reduce((s, a) => s + summarizeAct(a).done, 0);
        const activeSchedCount = (props.config?.extraSchedules || []).filter((x) => x && x.enabled).length;
        const selAcc = (props.accounts || []).find((a) => a.id === selectedAccId.value) || null;

        const TABS = [
          { id: 'daily_checkin', label: '每日签到', count: dailyActs.length },
          { id: 'scheduled_recurring', label: '长期固定时段', count: recActs.length },
          { id: 'one_time', label: '一次性活动', count: oneTimeActs.length },
          { id: 'query', label: '余额与探测', count: queryActs.length },
          { id: 'accounts', label: '逐号明细与流水', count: (props.accounts || []).length },
        ];

        return h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
          // Top KPI summary
          h('div', { class: 'kpi-grid' }, [
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, '每日签到（今日进度）'),
              h('div', { class: 'kpi-value text-emerald tabular' }, dailyActs.length ? `${dailySum.done} / ${dailySum.total}` : '无签到项'),
              h('div', { class: 'kpi-sub' }, cfgForm.value.autoCheckinEnabled ? `自动定时 ${cfgForm.value.checkinCron}` : '未开每日自动签到'),
            ]),
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, '长期固定时段活动'),
              h('div', { class: 'kpi-value text-accent tabular' }, `${recActs.length} 项`),
              h('div', { class: 'kpi-sub' }, `独立时段定时 ${activeSchedCount} 条 · 每日套件 ${cfgForm.value.autoClaimEnabled ? '开启' : '关闭'}`),
            ]),
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, '一次性活动（防重复领）'),
              h('div', { class: 'kpi-value tabular', style: { color: oneTimePending > 0 ? '#b45309' : '#059669' } }, oneTimeActs.length ? `待领 ${oneTimePending} · 已领 ${oneTimeDone}` : '无一次性活动'),
              h('div', { class: 'kpi-sub' }, '领取成功后永久跳过，不随次日重置'),
            ]),
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, '启用账号 / 探测能力'),
              h('div', { class: 'kpi-value tabular' }, `${enabledAccounts.value.length} / ${(props.accounts || []).length}`),
              h('div', { class: 'kpi-sub' }, supportsPreview.value ? '支持官方实时活动探测' : '按执行流水与余额核验'),
            ]),
          ]),

          // Subtab bar + toolbar
          h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '10px', 'flex-wrap': 'wrap' } }, [
            h('div', { class: 'segmented', role: 'tablist' }, TABS.map((tb) =>
              h('button', {
                key: tb.id,
                type: 'button',
                class: ['seg-btn', { active: subTab.value === tb.id }],
                onClick: () => { subTab.value = tb.id; },
              }, [h('span', null, tb.label), h('span', { class: 'seg-count' }, String(tb.count))])
            )),
            h('div', { class: 'row', style: { gap: '6px' } }, [
              supportsPreview.value ? h('button', {
                type: 'button',
                class: 'btn sm',
                disabled: probing.value,
                onClick: () => probeAll(null),
              }, [h(Icon, { name: 'search', size: 13 }), probing.value ? ' 探测中...' : ' 实时探测可领活动']) : null,
              h('button', { type: 'button', class: 'btn sm', disabled: loading.value, onClick: loadActivities }, [h(Icon, { name: 'refresh', size: 13 }), ' 刷新']),
            ]),
          ]),

          // Daily Check-in tab
          subTab.value === 'daily_checkin' ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
            dailyActs.length > 0 ? h('div', { class: 'panel' }, [
              h('div', { class: 'panel-body', style: { display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', gap: '10px', 'flex-wrap': 'wrap' } }, [
                h('div', { class: 'row', style: { gap: '10px', 'flex-wrap': 'wrap' } }, [
                  h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-weight': '600', 'font-size': '13px' } }, [
                    h('input', { type: 'checkbox', checked: cfgForm.value.autoCheckinEnabled, onChange: (ev) => { cfgForm.value.autoCheckinEnabled = Boolean(ev.target.checked); } }),
                    '开启每日定时自动签到（北京时间）',
                  ]),
                  h('input', {
                    class: 'input mono',
                    style: { width: '140px', height: '30px', 'font-size': '12px' },
                    value: cfgForm.value.checkinCron,
                    placeholder: '5 9 * * *',
                    onInput: (ev) => { cfgForm.value.checkinCron = ev.target.value; },
                  }),
                ]),
                h('button', { type: 'button', class: 'btn primary sm', disabled: savingCfg.value, onClick: saveMainSchedule }, savingCfg.value ? '保存中...' : '保存每日签到定时'),
              ]),
            ]) : null,
            dailyActs.length > 0
              ? h('div', { class: 'cph-act-grid' }, dailyActs.map(renderActivityCard))
              : h('div', { class: 'panel' }, [h('div', { class: 'empty-state' }, [h('div', { class: 'empty-title' }, '该专区没有每日签到任务'), h('div', { class: 'empty-desc' }, '可切换至其他分类查看或前往「AI 助手」巡检全站活动。')])]),
          ]) : null,

          // Scheduled recurring tab
          subTab.value === 'scheduled_recurring' ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
            recActs.length > 0 ? h('div', { class: 'panel' }, [
              h('div', { class: 'panel-body', style: { display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', gap: '10px', 'flex-wrap': 'wrap' } }, [
                h('div', { class: 'row', style: { gap: '10px', 'flex-wrap': 'wrap' } }, [
                  h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-weight': '600', 'font-size': '13px' } }, [
                    h('input', { type: 'checkbox', checked: cfgForm.value.autoClaimEnabled, onChange: (ev) => { cfgForm.value.autoClaimEnabled = Boolean(ev.target.checked); } }),
                    '开启每日周期套件统一巡检',
                  ]),
                  h('input', {
                    class: 'input mono',
                    style: { width: '140px', height: '30px', 'font-size': '12px' },
                    value: cfgForm.value.claimCron,
                    placeholder: '10 9 * * *',
                    onInput: (ev) => { cfgForm.value.claimCron = ev.target.value; },
                  }),
                  h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '每周/限时窗口活动请在下方对应卡片设置独立 Cron 与起止日期'),
                ]),
                h('button', { type: 'button', class: 'btn primary sm', disabled: savingCfg.value, onClick: saveMainSchedule }, savingCfg.value ? '保存中...' : '保存套件定时'),
              ]),
            ]) : null,
            recActs.length > 0
              ? h('div', { class: 'cph-act-grid' }, recActs.map(renderActivityCard))
              : h('div', { class: 'panel' }, [h('div', { class: 'empty-state' }, [h('div', { class: 'empty-title' }, '该专区暂无长期固定时段活动')])]),
          ]) : null,

          // One-time tab
          subTab.value === 'one_time' ? (
            oneTimeActs.length > 0
              ? h('div', { class: 'cph-act-grid' }, oneTimeActs.map(renderActivityCard))
              : h('div', { class: 'panel' }, [h('div', { class: 'empty-state' }, [h('div', { class: 'empty-title' }, '该专区暂无内置一次性活动'), h('div', { class: 'empty-desc' }, '临时一次性活动也可直接在侧边栏「AI 助手」中通过项目内模型巡检并协助领取。')])])
          ) : null,

          // Query tab
          subTab.value === 'query' ? (
            queryActs.length > 0
              ? h('div', { class: 'cph-act-grid' }, queryActs.map(renderActivityCard))
              : h('div', { class: 'panel' }, [h('div', { class: 'empty-state' }, [h('div', { class: 'empty-title' }, '该专区暂无查询/探测动作')])])
          ) : null,

          // Account details + recent logs tab
          subTab.value === 'accounts' ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
            h('div', { class: 'panel' }, [
              h('div', { class: 'panel-header' }, [
                h('div', { class: 'panel-title' }, '单账号活动进度矩阵'),
                h('div', { class: 'row', style: { gap: '8px' } }, [
                  h('select', {
                    class: 'input',
                    style: { width: '240px', height: '30px', 'font-size': '12px' },
                    value: selectedAccId.value,
                    onChange: (ev) => { selectedAccId.value = ev.target.value; },
                  }, (props.accounts || []).map((a) => h('option', { key: a.id, value: a.id }, `${a.name}${a.enabled ? '' : ' [已停用]'}`))),
                  supportsPreview.value && selAcc ? h('button', { type: 'button', class: 'btn sm', disabled: probing.value, onClick: () => probeAll(selAcc.id) }, '探测该号') : null,
                ]),
              ]),
              h('div', { class: 'table-wrap' }, [
                h('table', null, [
                  h('thead', null, [h('tr', null, [h('th', null, '分类'), h('th', null, '活动名称'), h('th', null, '状态'), h('th', null, '详情 / 最近记录'), h('th', null, '操作')])]),
                  h('tbody', null, selAcc ? allActs.value.map((act) => {
                    const st = accountStatusFor(selAcc.id, act);
                    const km = KIND_INFO[act._kind] || KIND_INFO.query;
                    return h('tr', { key: act.id }, [
                      h('td', null, [h('span', { class: `pill ${km.cls}`, style: { 'font-size': '10.5px' } }, act.frequencyLabel || km.badge)]),
                      h('td', null, [h('strong', null, act.name), h('div', { class: 'mono text-muted', style: { 'font-size': '11px' } }, act.id)]),
                      h('td', null, [h('span', { class: `pill ${st.cls}` }, st.label)]),
                      h('td', { style: { 'max-width': '340px', 'font-size': '12px', color: 'var(--ink-secondary)' } }, st.detail || '—'),
                      h('td', null, [h('button', { type: 'button', class: 'btn sm', disabled: Boolean(runningKey.value), onClick: () => runActivity(act, { accountId: selAcc.id }) }, '执行')]),
                    ]);
                  }) : [h('tr', null, [h('td', { colspan: '5', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '暂无账号')])]),
                ]),
              ]),
            ]),
            h('div', { class: 'panel' }, [
              h('div', { class: 'panel-header' }, [h('div', { class: 'panel-title' }, `近期执行流水（最近 ${recentLogs.value.length} 条）`)]),
              h('div', { class: 'table-wrap' }, [
                h('table', null, [
                  h('thead', null, [h('tr', null, [h('th', null, '时间'), h('th', null, '账号'), h('th', null, '活动'), h('th', null, '结果'), h('th', null, '摘要')])]),
                  h('tbody', null, recentLogs.value.length ? recentLogs.value.slice(0, recentLogLimit.value).map((lg) =>
                    h('tr', { key: lg.id }, [
                      h('td', { class: 'tabular text-muted', style: { 'font-size': '11.5px', 'white-space': 'nowrap' } }, fmtShortTime(lg.createdAt)),
                      h('td', null, lg.accountName || lg.accountId),
                      h('td', null, lg.activityName || lg.activityId),
                      h('td', null, [h('span', { class: `pill ${lg.skipped ? '' : lg.success ? 'green' : 'red'}` }, lg.skipped ? '跳过' : lg.success ? ((lg.alreadyCompleted ?? lg.already_completed) ? '已完成' : '成功') : '失败')]),
                      h('td', { style: { 'font-size': '12px', color: 'var(--ink-secondary)' } }, (lg.rewardSummary ? `[${lg.rewardSummary}] ` : '') + (lg.message || '')),
                    ])
                  ) : [h('tr', null, [h('td', { colspan: '5', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, loading.value ? '正在加载执行流水…' : '暂无执行流水')])]),
                ]),
              ]),
              recentLogs.value.length > recentLogLimit.value
                ? h('div', { style: { padding: '10px 2px 2px', 'text-align': 'center' } }, [
                    h('button', { type: 'button', class: 'btn sm', onClick: () => { recentLogLimit.value += 50; } }, `显示更多（已显示 ${recentLogLimit.value} / ${recentLogs.value.length}）`),
                  ])
                : null,
            ]),
          ]) : null,
        ]);
      };
    },
  });
}

export function create_AiAssistantView() {
  const R = globalThis.__CPH_RUNTIME__;
  const { defineComponent, ref, computed, onMounted, nextTick, createVNode: h } = R.vue;
  const api = R.apiFetch;
  const Icon = R.Icon;
  const fmtTok = cphFmtTokSmart;

  const QUICK_PROMPTS = [
    '帮我查一下全站所有未领取的一次性活动，列出待领账号并准备领取方案',
    '检查今天全站所有专区的每日签到完成情况，哪些账号还没签？',
    '帮我实时探测各专区当前可领取的活动与最新奖励',
    '列出所有长期固定时段活动，帮我建议每个活动的最佳 Cron 定时方案',
  ];

  const STORAGE_KEY = 'cph_ai_assistant_model_v1';

  return defineComponent({
    name: 'AiAssistantView',
    emits: ['notify', 'open-channel', 'refresh-sidebar'],
    setup(_props, { emit }) {
      const models = ref([]);
      const selectedModelKey = ref(typeof localStorage !== 'undefined' ? (localStorage.getItem(STORAGE_KEY) || '') : '');
      const allowAutoExecute = ref(false);
      const loadingModels = ref(true);
      const loadingCatalog = ref(true);
      const modelQuery = ref('');
      const catalog = ref(null);
      const sending = ref(false);
      const inputText = ref('');
      const messagesEl = ref(null);
      const executingActionId = ref('');
      const expandedTraceKey = ref('');
      const messages = ref([
        {
          id: 'welcome',
          role: 'assistant',
          content: ['你好！我是项目内置的「AI 活动巡检与领取助手」。', '', '我可以直接调用本面板配置的模型和内部活动工具，帮你：', '1. 巡检全站每个专区的「每日签到」「一次性活动」「长期固定时段活动」', '2. 找出还没领的新手/一次性活动并协助一键领取（默认采用确认卡片，更安全）', '3. 实时探测可领活动，或把长期活动直接固化保存为面板内部定时任务', '', '请先在右上角确认使用的模型，或直接点击下方快捷指令开始。'].join('\n'),
          toolTrace: [],
          pendingActions: [],
        },
      ]);

      // Dedupe by key, then by label (same model surfaced via several channels/accounts)
      const dedupedModels = computed(() => {
        const seenKey = new Set(), seenLabel = new Set(), out = [];
        for (const m of models.value) {
          const label = String(m.label || m.model || m.key || '').trim().toLowerCase();
          if (seenKey.has(m.key) || (label && seenLabel.has(label))) continue;
          seenKey.add(m.key); if (label) seenLabel.add(label); out.push(m);
        }
        return out;
      });
      const filteredModels = computed(() => {
        const q = modelQuery.value.trim().toLowerCase();
        const list = q
          ? dedupedModels.value.filter((m) => `${m.label || ''} ${m.model || ''} ${m.channelId || ''}`.toLowerCase().includes(q))
          : dedupedModels.value;
        const capped = list.slice(0, 80);
        const sel = dedupedModels.value.find((m) => m.key === selectedModelKey.value);
        if (sel && !capped.some((m) => m.key === sel.key)) capped.unshift(sel);
        return capped;
      });
      const selectedModelObj = computed(() => dedupedModels.value.find((m) => m.key === selectedModelKey.value) || dedupedModels.value[0] || null);

      async function loadModels() {
        loadingModels.value = true;
        try {
          const res = await api('/api/assistant/models');
          models.value = Array.isArray(res.models) ? res.models : [];
          if (dedupedModels.value.length > 0 && !dedupedModels.value.some((m) => m.key === selectedModelKey.value)) {
            selectedModelKey.value = dedupedModels.value[0].key;
          }
        } catch (err) {
          emit('notify', err?.message || '加载可用模型失败', 'error');
        } finally {
          loadingModels.value = false;
        }
      }

      async function loadCatalog() {
        loadingCatalog.value = true;
        try {
          catalog.value = await api('/api/global/activities/catalog');
        } catch {
          // ignore
        } finally {
          loadingCatalog.value = false;
        }
      }

      function scrollToBottom() {
        nextTick(() => {
          if (messagesEl.value) {
            messagesEl.value.scrollTop = messagesEl.value.scrollHeight;
          }
        });
      }

      function onModelChange(key) {
        selectedModelKey.value = key;
        try { localStorage.setItem(STORAGE_KEY, key); } catch {}
      }

      async function sendMessage(preset = null) {
        const text = String(preset != null ? preset : inputText.value).trim();
        if (!text || sending.value) return;
        const mObj = selectedModelObj.value;
        if (!mObj) {
          emit('notify', '项目内暂无可用模型，请先在反代专区或自定义 API 中启用至少一个账号与模型', 'warn');
          return;
        }
        if (preset == null) inputText.value = '';
        messages.value.push({ id: `u_${Date.now()}`, role: 'user', content: text });
        scrollToBottom();
        sending.value = true;
        try {
          const historyPayload = messages.value
            .filter((m) => m.id !== 'welcome' && !m.isError)
            .map((m) => ({ role: m.role, content: m.content }));
          const res = await api('/api/assistant/chat', {
            method: 'POST',
            timeoutMs: 180000,
            body: JSON.stringify({
              model: mObj.model,
              ...(mObj.channelId ? { channelId: mObj.channelId } : {}),
              allowAutoExecute: allowAutoExecute.value,
              messages: historyPayload,
            }),
          });
          messages.value.push({
            id: `a_${Date.now()}`,
            role: 'assistant',
            content: res.reply || '已完成处理。',
            model: res.model,
            toolTrace: Array.isArray(res.toolTrace) ? res.toolTrace : [],
            pendingActions: Array.isArray(res.pendingActions) ? res.pendingActions.map((a) => ({ ...a, _result: null, _error: '' })) : [],
            usage: res.usage || null,
          });
          if (allowAutoExecute.value && (res.toolTrace || []).some((t) => t.name === 'run_channel_activity' || t.name === 'configure_activity_schedule')) {
            void loadCatalog();
            emit('refresh-sidebar');
          }
          scrollToBottom();
        } catch (err) {
          messages.value.push({
            id: `e_${Date.now()}`,
            role: 'assistant',
            content: `调用模型失败：${err?.message || '未知错误'}`,
            isError: true,
            toolTrace: [],
            pendingActions: [],
          });
          scrollToBottom();
        } finally {
          sending.value = false;
        }
      }

      async function executePendingAction(action) {
        if (executingActionId.value) return;
        executingActionId.value = action.actionId;
        action._error = '';
        try {
          const res = await api('/api/assistant/execute-action', {
            method: 'POST',
            timeoutMs: 120000,
            body: JSON.stringify(action),
          });
          let capOut = null;
          if (action.type === 'run_activity' && Array.isArray(res?.captchaPending) && res.captchaPending.length > 0 && typeof R.resolveCheckinCaptchas === 'function') {
            capOut = await R.resolveCheckinCaptchas(res.captchaPending, { notify: (m, l) => emit('notify', m, l) });
            res.succeeded = Number(res.succeeded || 0) + Number(capOut.succeeded || 0);
            res.failed = Number(res.failed || 0) + Number(capOut.failed || 0);
          }
          action._result = res;
          if (action.type === 'configure_schedule') {
            emit('notify', `已固化定时任务：${action.channelName} / ${action.activityName} (${action.cron})`);
          } else {
            emit('notify', `领取执行完成：${action.channelName} / ${action.activityName}（成功 ${res.succeeded || 0} / 失败 ${res.failed || 0}）`, (res.failed || 0) > 0 ? 'warn' : 'success');
          }
          void loadCatalog();
          emit('refresh-sidebar');
        } catch (err) {
          action._error = err?.message || '执行失败';
          emit('notify', action._error, 'error');
        } finally {
          executingActionId.value = '';
        }
      }

      function clearChat() {
        messages.value = messages.value.slice(0, 1);
      }

      onMounted(() => {
        void loadModels();
        void loadCatalog();
      });

      return () => {
        const sum = catalog.value?.summary || null;
        const chsWithOneTime = (catalog.value?.channels || []).filter((c) => c.activities.some((a) => a.scheduleKind === 'one_time'));
        const chsPendingCheckin = (catalog.value?.channels || []).filter((c) => c.activities.some((a) => a.scheduleKind === 'daily_checkin' && !a.includedInPrimaryCheckin && a.pendingCount > 0));

        return h('div', { style: { '--pod-accent': '#7c3aed', '--pod-tint': '#f5f3ff' } }, [
          h('header', { class: 'page-header' }, [
            h('div', { class: 'page-header-inner' }, [
              h('div', { class: 'page-header-top' }, [
                h('div', { class: 'page-identity' }, [
                  h('div', { class: 'ch-badge lg', style: { background: '#ede9fe', color: '#6d28d9', 'border-color': '#ddd6fe' } }, [h(Icon, { name: 'zap', size: 18 })]),
                  h('div', { style: { 'min-width': '0', flex: '1' } }, [
                    h('div', { class: 'page-title-row' }, [
                      h('h1', { class: 'page-title' }, 'AI 活动助手'),
                      h('span', { class: 'pill purple' }, '站内模型驱动 · 活动巡检与代领'),
                    ]),
                    h('p', { class: 'page-desc' }, '使用本项目内部模型查询各专区活动、排查未领一次性奖励并协助一键领取；长期活动可直接固化为面板定时任务。'),
                  ]),
                ]),
                h('div', { class: 'header-actions', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
                  h('input', {
                    class: 'input', type: 'search', list: 'cph-ai-model-list',
                    style: { width: '170px', height: '32px', 'font-size': '12px' },
                    placeholder: loadingModels.value ? '加载模型中…' : `搜索模型（共 ${dedupedModels.value.length} 个）`,
                    'aria-label': '搜索模型', value: modelQuery.value,
                    disabled: loadingModels.value || dedupedModels.value.length === 0,
                    onInput: (ev) => { modelQuery.value = ev.target.value; },
                    onChange: (ev) => {
                      const hit = dedupedModels.value.find((m) => m.label === ev.target.value || m.model === ev.target.value || m.key === ev.target.value);
                      if (hit) { onModelChange(hit.key); modelQuery.value = ''; }
                    },
                  }),
                  h('datalist', { id: 'cph-ai-model-list' }, dedupedModels.value.map((m) => h('option', { key: m.key, value: m.label }))),
                  h('select', {
                    class: 'input',
                    style: { width: '230px', height: '32px', 'font-size': '12px' },
                    value: selectedModelObj.value?.key || '',
                    disabled: loadingModels.value || dedupedModels.value.length === 0,
                    'aria-label': '选择模型',
                    onChange: (ev) => onModelChange(ev.target.value),
                  }, filteredModels.value.length
                    ? filteredModels.value.map((m) => h('option', { key: m.key, value: m.key, selected: m.key === (selectedModelObj.value?.key || '') }, m.label))
                    : [h('option', { value: '' }, loadingModels.value ? '加载模型中...' : (modelQuery.value ? '无匹配模型' : '暂无可用模型'))]),
                  h('label', { class: 'row', style: { gap: '5px', cursor: 'pointer', 'font-size': '12px', 'font-weight': allowAutoExecute.value ? '700' : '400', padding: '4px 9px', border: `1px solid ${allowAutoExecute.value ? '#f59e0b' : 'var(--border)'}`, 'border-radius': '8px', background: allowAutoExecute.value ? '#fef3c7' : 'var(--surface)', color: allowAutoExecute.value ? '#92400e' : 'inherit' }, title: '开启后 AI 可不经确认直接执行领取；关闭时先展示确认卡片由您点击执行' }, [
                    h('input', { type: 'checkbox', checked: allowAutoExecute.value, onChange: (ev) => {
                      const next = Boolean(ev.target.checked);
                      if (next && !cphConfirmDanger('确定开启「允许自动执行领取」吗？开启后 AI 将不经您逐项确认，直接执行活动领取与定时固化。建议仅在巡检期间临时开启，用完立即关闭。')) { ev.target.checked = false; return; }
                      allowAutoExecute.value = next;
                      emit('notify', next ? '⚠️ 已开启自动执行领取：AI 将免确认直接执行' : '已关闭自动执行领取，恢复逐项确认卡片', next ? 'warn' : 'success');
                    } }),
                    allowAutoExecute.value ? '⚠️ 自动执行已开启（免确认）' : '允许自动执行领取',
                  ]),
                  h('button', { type: 'button', class: 'btn sm', onClick: () => { void loadModels(); void loadCatalog(); } }, [h(Icon, { name: 'refresh', size: 13 }), ' 刷新']),
                  h('button', { type: 'button', class: 'btn sm ghost', onClick: clearChat }, '清空对话'),
                ]),
              ]),
            ]),
          ]),

          h('div', { class: 'workspace-body' }, [
            h('div', { class: 'cph-ai-layout' }, [
              // Main chat panel
              h('section', { class: 'panel cph-ai-chat-panel' }, [
                h('div', { ref: messagesEl, class: 'cph-ai-messages' }, [...messages.value.map((msg) =>
                  h('div', { key: msg.id, class: `cph-ai-msg ${msg.role}` }, [
                    msg.role === 'assistant' && msg.toolTrace && msg.toolTrace.length > 0 ? h('div', { class: 'cph-ai-trace' }, msg.toolTrace.map((t, idx) => {
                      const tk = `${msg.id}:${idx}`;
                      const open = expandedTraceKey.value === tk;
                      return h('div', { key: tk, style: { width: open ? '100%' : 'auto' } }, [
                        h('button', {
                          type: 'button',
                          class: `pill ${t.ok ? 'blue' : 'red'}`,
                          style: { cursor: 'pointer', 'font-size': '11px' },
                          onClick: () => { expandedTraceKey.value = open ? '' : tk; },
                        }, `${t.ok ? '✓' : '✕'} ${t.name} (${t.durationMs}ms)`),
                        open ? h('pre', { class: 'code-block', style: { 'margin-top': '5px', 'max-height': '180px', overflow: 'auto', 'font-size': '11px' } }, JSON.stringify({ arguments: t.arguments, result: t.result }, null, 2)) : null,
                      ]);
                    })) : null,
                    h('div', { class: 'cph-ai-bubble', style: msg.isError ? { borderColor: '#fca5a5', background: '#fef2f2', color: '#991b1b' } : null }, msg.content),
                    // Interactive pending confirmation cards
                    ...(msg.pendingActions || []).map((act) =>
                      h('div', { key: act.actionId, class: ['cph-ai-action-card', { done: Boolean(act._result) }] }, [
                        h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap' } }, [
                          h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                            h('span', { class: `pill ${act.type === 'configure_schedule' ? 'blue' : act.scheduleKind === 'one_time' ? 'purple' : 'amber'}` }, act.type === 'configure_schedule' ? '固化定时方案' : (act.frequencyLabel || '待确认领取')),
                            h('strong', { style: { 'font-size': '13px' } }, `${act.channelName} · ${act.activityName}`),
                          ]),
                          !act._result ? h('button', {
                            type: 'button',
                            class: 'btn primary sm',
                            disabled: Boolean(executingActionId.value),
                            onClick: () => executePendingAction(act),
                          }, executingActionId.value === act.actionId ? '执行中...' : (act.type === 'configure_schedule' ? '确认保存定时' : '确认执行领取')) : h('span', { class: 'pill green' }, '已执行 ✓'),
                        ]),
                        act.type === 'configure_schedule'
                          ? h('div', { style: { 'font-size': '12px', color: 'var(--ink-secondary)' } }, `Cron: ${act.cron}${act.windowStart || act.windowEnd ? ` · 时段 ${act.windowStart || '即刻'} ~ ${act.windowEnd || '长期'}` : ''}${act.label ? ` · ${act.label}` : ''}`)
                          : h('div', { style: { 'font-size': '12px', color: 'var(--ink-secondary)' } }, `目标：${act.onlyPending ? '仅未完成/未领账号' : '全量启用账号'}（当前待领约 ${act.pendingCount ?? 0} / ${act.enabledAccountCount ?? 0} 号）${act.reason ? ' · ' + act.reason : ''}`),
                        act._error ? h('div', { style: { 'font-size': '12px', color: '#dc2626' } }, `执行失败：${act._error}`) : null,
                        act._result && act.type === 'run_activity' ? h('div', { style: { 'font-size': '12px', color: '#065f46' } }, `执行结果：处理 ${act._result.executedCount || 0} 号，成功 ${act._result.succeeded || 0}，失败 ${act._result.failed || 0}${(act._result.results || []).filter((r) => r.rewardSummary).length ? ' · 奖励：' + act._result.results.filter((r) => r.rewardSummary).map((r) => `${r.accountName}(${r.rewardSummary})`).slice(0, 5).join('、') : ''}`) : null,
                      ])
                    ),
                    msg.usage && msg.usage.total_tokens > 0 ? h('div', { class: 'text-muted mono', style: { 'font-size': '10.5px' } }, `模型 ${msg.model || ''} · 本轮消耗 ${fmtTok(msg.usage.total_tokens)} (${Number(msg.usage.total_tokens).toLocaleString()} tok)`) : null,
                  ])
                ), ...(sending.value ? [h('div', { key: 'pending', class: 'cph-ai-msg assistant' }, [h('div', { class: 'cph-ai-bubble text-muted' }, '正在调用模型与内部工具巡检，请稍候...')]) ] : [])]),
                h('div', { class: 'cph-ai-composer' }, [
                  h('div', { class: 'cph-ai-prompts' }, QUICK_PROMPTS.map((q, idx) =>
                    h('button', { key: idx, type: 'button', class: 'cph-ai-prompt-chip', disabled: sending.value, onClick: () => sendMessage(q) }, q)
                  )),
                  h('div', { class: 'row', style: { gap: '8px', 'align-items': 'flex-end', 'flex-wrap': 'nowrap' } }, [
                    h('textarea', {
                      class: 'input',
                      rows: 2,
                      style: { flex: '1', resize: 'vertical', 'min-height': '44px', 'font-size': '13px' },
                      placeholder: '输入指令，例如：“帮我查一下小浣熊和 WorkBuddy 有哪些一次性活动没领并帮我领了” (Enter 发送，Shift+Enter 换行)',
                      value: inputText.value,
                      onInput: (ev) => { inputText.value = ev.target.value; },
                      onKeydown: (ev) => {
                        if (ev.key === 'Enter' && !ev.shiftKey) {
                          ev.preventDefault();
                          void sendMessage();
                        }
                      },
                    }),
                    h('button', {
                      type: 'button',
                      class: 'btn primary',
                      style: { height: '44px', padding: '0 18px', 'flex-shrink': '0' },
                      disabled: sending.value || !inputText.value.trim(),
                      onClick: () => sendMessage(),
                    }, sending.value ? '巡检中...' : '发送'),
                  ]),
                ]),
              ]),

              // Right live activity overview sidebar
              h('aside', { style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
                h('div', { class: 'panel' }, [
                  h('div', { class: 'panel-header' }, [h('div', { class: 'panel-title' }, '全站活动态势快照')]),
                  h('div', { class: 'panel-body', style: { display: 'flex', 'flex-direction': 'column', gap: '8px', 'font-size': '12.5px' } }, sum ? [
                    h('div', { class: 'row', style: { 'justify-content': 'space-between' } }, [h('span', { class: 'text-muted' }, '每日签到（今日待签）'), h('strong', { class: sum.dailyCheckin.pendingAccountRuns > 0 ? 'text-amber' : 'text-emerald' }, `${sum.dailyCheckin.pendingAccountRuns} 号待签 / ${sum.dailyCheckin.doneAccountRuns} 已签 / ${sum.dailyCheckin.skippedAccountRuns || 0} 跳过`)]),
                    h('div', { class: 'row', style: { 'justify-content': 'space-between' } }, [h('span', { class: 'text-muted' }, '一次性活动（未领）'), h('strong', { style: { color: sum.oneTime.unclaimedAccountRuns > 0 ? '#7c3aed' : '#059669' } }, `${sum.oneTime.unclaimedAccountRuns} 项待领 / ${sum.oneTime.claimedAccountRuns} 已领`)]),
                    h('div', { class: 'row', style: { 'justify-content': 'space-between' } }, [h('span', { class: 'text-muted' }, '长期固定时段活动'), h('strong', null, `${sum.scheduledRecurring.totalActs} 项 · ${sum.scheduledRecurring.activeSchedules} 定时运行中`)]),
                  ] : [h('div', { class: 'text-muted' }, loadingCatalog.value ? '加载全站活动目录中...' : '暂无数据')]),
                ]),
                h('div', { class: 'panel' }, [
                  h('div', { class: 'panel-header' }, [h('div', { class: 'panel-title' }, '一次性活动快捷入口')]),
                  h('div', { class: 'panel-body', style: { display: 'flex', 'flex-direction': 'column', gap: '6px' } }, chsWithOneTime.length ? chsWithOneTime.map((ch) => {
                    const ots = ch.activities.filter((a) => a.scheduleKind === 'one_time');
                    const pending = ots.reduce((s, a) => s + a.pendingCount, 0);
                    const noAcc = Number(ch.enabledAccountCount || 0) === 0;
                    return h('button', {
                      key: ch.channelId,
                      type: 'button',
                      class: 'cph-feed-item',
                      onClick: () => sendMessage(`帮我检查 ${ch.name} (${ch.channelId}) 的一次性活动领取情况，找出未领取的账号并生成领取方案`),
                    }, [
                      h('span', { class: 'cph-feed-left' }, [h('strong', { style: { 'font-size': '12px' } }, ch.name)]),
                      h('span', { class: `pill ${noAcc ? '' : pending > 0 ? 'purple' : 'green'}`, style: { 'font-size': '10.5px' } }, noAcc ? '暂无账号' : pending > 0 ? `待领 ${pending}` : '已领完'),
                    ]);
                  }) : [h('div', { class: 'text-muted', style: { 'font-size': '12px' } }, '暂无一次性活动')]),
                ]),
                chsPendingCheckin.length > 0 ? h('div', { class: 'panel' }, [
                  h('div', { class: 'panel-header' }, [h('div', { class: 'panel-title' }, '今日待补签专区')]),
                  h('div', { class: 'panel-body', style: { display: 'flex', 'flex-direction': 'column', gap: '6px' } }, chsPendingCheckin.map((ch) => {
                    const pCnt = ch.activities.filter((a) => a.scheduleKind === 'daily_checkin' && !a.includedInPrimaryCheckin).reduce((s, a) => s + a.pendingCount, 0);
                    return h('button', {
                      key: ch.channelId,
                      type: 'button',
                      class: 'cph-feed-item',
                      onClick: () => emit('open-channel', ch.channelId, 'activities'),
                    }, [
                      h('span', { class: 'cph-feed-left' }, [h('span', { style: { 'font-size': '12px', 'font-weight': '600' } }, ch.name)]),
                      h('span', { class: 'pill amber', style: { 'font-size': '10.5px' } }, `待签 ${pCnt} →`),
                    ]);
                  })),
                ]) : null,
              ]),
            ]),
          ]),
        ]);
      };
    },
  });
}

export function create_SettingsRetryPanel() {
  const V = globalThis.__CPH_RUNTIME__.vue;
  const { ref, computed, onMounted, onUnmounted } = V;
  const defineComponent = V.defineComponent || ((x) => x);
  const h = V.h || ((tag, props, children) => V.createVNode(tag, props, children));
  const rt = () => globalThis.__CPH_RUNTIME__;

  function fmtDur(sec) {
    const s = Math.max(0, Math.round(Number(sec || 0)));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    const hr = Math.floor(m / 60);
    return `${hr}h ${m % 60}m`;
  }
  function fmtStrat(st) {
    const map = {
      'expiry-first': '到期优先',
      'balance-first': '余额优先',
      'round-robin': '均衡轮询',
      'least-used': '最少使用',
      'channel-then-expiry': '渠道→到期',
      'expiring-then-channel': '限时优先',
    };
    return map[st] || st || '到期优先';
  }

  return defineComponent({
    name: 'SettingsRetryPanel',
    emits: ['notify', 'open-pod', 'settings-updated', 'cooldown-count'],
    setup(_props, { emit }) {
      const loading = ref(true);
      const saving = ref(false);
      const clearing = ref(false);
      const clearOverrides = ref(false);
      const nowTick = ref(Date.now());
      const cooldowns = ref([]);
      const failover = ref({ totalFailovers: 0, recoveredFailovers: 0, failedRequests: 0, topErrors: [] });
      const channels = ref([]);
      const quarantineCfg = ref({ enabled: true, auth401Enabled: true, probeIntervalDays: 7 });
      const savingQuarantine = ref(false);
      const form = ref({
        maxRetries: 3,
        retryDelayMs: 0,
        retryOn429: true,
        retryOn5xx: true,
        autoCrossChannelFallback: true,
        requestTimeoutMs: 300000,
        streamHeaderTimeoutMs: 300000,
        streamIdleStallMs: 300000,
        rateLimitCooldownSec: 60,
        authErrorCooldownSec: 300,
        errorCooldownSec: 30,
      });
      let tickTimer = null;

      const recoveryRate = computed(() => {
        const t = Number(failover.value.totalFailovers || 0);
        const r = Number(failover.value.recoveredFailovers || 0);
        return t > 0 ? Math.round((r / t) * 1000) / 10 : null; // 0 样本不显示 100%
      });
      const savedSnapshot = ref('');
      const formDirty = computed(() => savedSnapshot.value !== '' && (JSON.stringify(form.value) !== savedSnapshot.value || clearOverrides.value));

      async function loadData(silent = false) {
        if (!silent) loading.value = true;
        try {
          const [res, qRes] = await Promise.all([
            rt().apiFetch('/api/global/reliability'),
            rt().apiFetch('/api/global/quarantine').catch(() => null),
          ]);
          if (qRes?.config) {
            quarantineCfg.value = {
              enabled: qRes.config.enabled !== false,
              auth401Enabled: qRes.config.auth401Enabled !== false,
              probeIntervalDays: qRes.config.probeIntervalDays ?? 7,
            };
          }
          if (res?.globalSettings) {
            const gs = res.globalSettings;
            form.value = {
              maxRetries: gs.maxRetries ?? 3,
              retryDelayMs: gs.retryDelayMs ?? 0,
              retryOn429: gs.retryOn429 !== false,
              retryOn5xx: gs.retryOn5xx !== false,
              autoCrossChannelFallback: gs.autoCrossChannelFallback !== false,
              requestTimeoutMs: gs.requestTimeoutMs ?? 300000,
              streamHeaderTimeoutMs: gs.streamHeaderTimeoutMs ?? 300000,
              streamIdleStallMs: gs.streamIdleStallMs ?? 300000,
              rateLimitCooldownSec: gs.rateLimitCooldownSec ?? 60,
              authErrorCooldownSec: gs.authErrorCooldownSec ?? 300,
              errorCooldownSec: gs.errorCooldownSec ?? 30,
            };
          }
          cooldowns.value = Array.isArray(res?.activeCooldowns) ? res.activeCooldowns : [];
          failover.value = res?.failoverSummary || { totalFailovers: 0, recoveredFailovers: 0, failedRequests: 0, topErrors: [] };
          channels.value = Array.isArray(res?.channels) ? res.channels : [];
          savedSnapshot.value = JSON.stringify(form.value); clearOverrides.value = false;
          emit('cooldown-count', cooldowns.value.length);
        } catch (err) {
          if (!silent) emit('notify', err?.message || '加载重试与冷却数据失败', 'error');
        } finally {
          if (!silent) loading.value = false;
        }
      }

      async function saveConfig() {
        if (saving.value) return;
        if (!formDirty.value) { emit('notify', '无未保存修改，无需保存'); return; }
        saving.value = true;
        const ni = (v, fb) => { const n = Number(v); return v === '' || v == null || !Number.isFinite(n) ? fb : n; };
        try {
          const payload = {
            maxRetries: ni(form.value.maxRetries, 3),
            retryDelayMs: ni(form.value.retryDelayMs, 0),
            retryOn429: !!form.value.retryOn429,
            retryOn5xx: !!form.value.retryOn5xx,
            autoCrossChannelFallback: !!form.value.autoCrossChannelFallback,
            requestTimeoutMs: ni(form.value.requestTimeoutMs, 300000),
            streamHeaderTimeoutMs: ni(form.value.streamHeaderTimeoutMs, 300000),
            streamIdleStallMs: ni(form.value.streamIdleStallMs, 300000),
            rateLimitCooldownSec: ni(form.value.rateLimitCooldownSec, 60),
            authErrorCooldownSec: ni(form.value.authErrorCooldownSec, 300),
            errorCooldownSec: ni(form.value.errorCooldownSec, 30),
            ...(clearOverrides.value ? { applyRetriesOverride: 'clear', applyRetriesToRoutes: true } : {}),
          };
          const res = await rt().apiFetch('/api/settings', { method: 'PATCH', body: JSON.stringify(payload) });
          if (res?.settings) {
            emit('settings-updated', res.settings);
          }
          emit('notify', clearOverrides.value ? '重试与冷却配置已保存，并已重置各分舱/路由重试覆盖' : '重试、超时与冷却配置已保存并即时生效');
          await loadData(true);
        } catch (err) {
          emit('notify', err?.message || '保存重试配置失败', 'error');
        } finally {
          saving.value = false;
        }
      }

      async function updateQuarantineSetting(patch, okMsg) {
        if (savingQuarantine.value) return;
        savingQuarantine.value = true;
        try {
          const res = await rt().apiFetch('/api/global/quarantine/config', {
            method: 'PUT',
            body: JSON.stringify(patch),
          });
          if (res?.config) {
            quarantineCfg.value = {
              enabled: res.config.enabled !== false,
              auth401Enabled: res.config.auth401Enabled !== false,
              probeIntervalDays: res.config.probeIntervalDays ?? 7,
            };
          }
          emit('notify', okMsg || '隔断策略已更新并即时生效');
        } catch (err) {
          emit('notify', err?.message || '更新隔断策略失败', 'error');
        } finally {
          savingQuarantine.value = false;
        }
      }

      async function clearCooldown(accountId, model) {
        if (clearing.value) return;
        clearing.value = true;
        try {
          const body = accountId ? { accountId, ...(model && model !== '*' ? { model } : {}) } : {};
          const res = await rt().apiFetch('/api/global/cooldowns/clear', { method: 'POST', body: JSON.stringify(body) });
          emit('notify', `已解除冷却 ${res?.cleared ?? 0} 条记录`);
          await loadData(true);
        } catch (err) {
          emit('notify', err?.message || '解除冷却失败', 'error');
        } finally {
          clearing.value = false;
        }
      }

      onMounted(() => {
        loadData();
        tickTimer = setInterval(() => { nowTick.value = Date.now(); }, 1000);
      });
      onUnmounted(() => {
        if (tickTimer) clearInterval(tickTimer);
      });

      const numField = (label, key, min, max, step) => h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
        h('label', null, label),
        h('input', {
          class: 'input tabular',
          type: 'number',
          min: String(min),
          max: String(max),
          ...(step ? { step: String(step) } : {}),
          value: form.value[key],
          onInput: (ev) => { form.value[key] = ev.target.value === '' ? '' : Number(ev.target.value); },
        }),
      ]);

      return () => {
        const brand = (cid) => rt().getChannelBrand(cid);
        const topErrs = failover.value.topErrors || [];
        if (loading.value && !savedSnapshot.value) return cphSkeleton(h, '正在加载重试与冷却配置…', 5);
        return h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
          // Action Bar
          h('div', { class: 'cph-compact-bar' }, [
            h('div', null, [
              h('strong', { style: { 'font-size': '13px', color: 'var(--ink)' } }, '全局重试策略、超时阈值与冷却容灾中心'),
              h('div', { style: { 'font-size': '11.5px', color: 'var(--muted)' } }, '统一管理换号重试上限、429/5xx 故障切换、流式假死熔断与账号冷却解封'),
            ]),
            h('div', { class: 'row', style: { gap: '8px' } }, [
              h('button', { type: 'button', class: 'btn sm', disabled: loading.value, onClick: () => loadData(false) }, loading.value ? '刷新中...' : '刷新状态'),
              formDirty.value ? h('span', { class: 'pill amber' }, '有未保存修改') : null,
              h('button', { type: 'button', class: 'btn primary sm', disabled: saving.value || !formDirty.value, title: formDirty.value ? '' : '无修改，无需保存', onClick: saveConfig }, saving.value ? '保存中...' : '保存重试与冷却配置'),
            ]),
          ]),

          // 4 KPI Cards
          h('div', { class: 'cph-kpi-compact', style: { 'margin-bottom': '0' } }, [
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, '故障切换总次数'),
              h('div', { class: 'kpi-value tabular' }, String(failover.value.totalFailovers || 0)),
              h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, '遇限流/异常自动切换节点次数'),
            ]),
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, '切号恢复成功率'),
              h('div', { class: 'kpi-value tabular text-emerald' }, recoveryRate.value == null ? '—' : `${recoveryRate.value}%`),
              h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, recoveryRate.value == null ? '暂无故障切换样本' : `成功兜底 ${failover.value.recoveredFailovers || 0} 次`),
            ]),
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, '当前冷却中节点'),
              h('div', { class: `kpi-value tabular ${cooldowns.value.length ? 'text-danger' : 'text-emerald'}` }, String(cooldowns.value.length)),
              h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, '429 / 401 / 5xx 自动退避冷却'),
            ]),
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, '全站失败请求 (非2xx)'),
              h('div', { class: 'kpi-value tabular' }, String(failover.value.failedRequests || 0)),
              h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, `当前全局默认重试 ${form.value.maxRetries ?? 3} 次`),
            ]),
          ]),

          // Two Config Cards Side by Side
          h('div', { class: 'grid-2', style: { gap: '14px' } }, [
            h('section', { class: 'cph-cfg-card' }, [
              h('div', { class: 'cph-cfg-head' }, [
                h('div', null, [
                  h('div', { class: 'cph-cfg-title' }, '1. 重试次数与触发条件'),
                  h('div', { class: 'cph-cfg-sub' }, '总尝试次数 = 1 + 最大重试次数；支持跨账号/跨通道无感兜底'),
                ]),
              ]),
              h('div', { class: 'cph-cfg-body' }, [
                h('div', { class: 'grid-2', style: { gap: '10px' } }, [
                  numField('全局默认最大重试 (0=不重试, 0~15)', 'maxRetries', 0, 15),
                  numField('重试退避间隔 (ms, 0~10000)', 'retryDelayMs', 0, 10000),
                ]),
                h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '8px', 'padding-top': '4px' } }, [
                  h('label', { class: 'row', style: { cursor: 'pointer', gap: '7px', 'font-size': '12.5px' } }, [
                    h('input', { type: 'checkbox', checked: !!form.value.retryOn429, onChange: (ev) => { form.value.retryOn429 = ev.target.checked; } }),
                    h('span', null, '遇 HTTP 429 限流 / 额度受限时自动换号重试'),
                  ]),
                  h('label', { class: 'row', style: { cursor: 'pointer', gap: '7px', 'font-size': '12.5px' } }, [
                    h('input', { type: 'checkbox', checked: !!form.value.retryOn5xx, onChange: (ev) => { form.value.retryOn5xx = ev.target.checked; } }),
                    h('span', null, '遇 5xx / 网络异常 / 超时假死时自动换号重试'),
                  ]),
                  h('label', { class: 'row', style: { cursor: 'pointer', gap: '7px', 'font-size': '12.5px' } }, [
                    h('input', { type: 'checkbox', checked: !!form.value.autoCrossChannelFallback, onChange: (ev) => { form.value.autoCrossChannelFallback = ev.target.checked; } }),
                    h('span', null, '路由目标耗尽或风控阻断时，自动跨渠道切换其他拥有同名模型的健康通道兜底'),
                  ]),
                  h('label', { class: 'row', style: { cursor: 'pointer', gap: '7px', 'font-size': '12px', color: 'var(--muted)', 'padding-top': '4px', 'border-top': '1px dashed var(--border)' } }, [
                    h('input', { type: 'checkbox', checked: !!clearOverrides.value, onChange: (ev) => { clearOverrides.value = ev.target.checked; } }),
                    h('span', null, '保存时清除所有分舱与路由规则的单独重试覆盖，全站统一继承全局值'),
                  ]),
                ]),
              ]),
            ]),

            h('section', { class: 'cph-cfg-card' }, [
              h('div', { class: 'cph-cfg-head' }, [
                h('div', null, [
                  h('div', { class: 'cph-cfg-title' }, '2. 请求超时与异常冷却基数'),
                  h('div', { class: 'cph-cfg-sub' }, '防止上游长耗时挂起与频繁撞墙，按错误类别分级退避'),
                ]),
              ]),
              h('div', { class: 'cph-cfg-body' }, [
                h('div', { class: 'grid-3', style: { gap: '10px' } }, [
                  numField('非流式超时 (ms)', 'requestTimeoutMs', 5000, 1800000, 1000),
                  numField('流式首包超时 (ms)', 'streamHeaderTimeoutMs', 5000, 1200000, 1000),
                  numField('流式假死熔断 (ms)', 'streamIdleStallMs', 5000, 1800000, 1000),
                  numField('429 冷却基数 (秒)', 'rateLimitCooldownSec', 1, 3600),
                  numField('401/403 鉴权冷却 (秒)', 'authErrorCooldownSec', 5, 86400),
                  numField('通用异常冷却 (秒)', 'errorCooldownSec', 1, 3600),
                ]),
                h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '8px', 'margin-top': '10px', 'padding-top': '10px', 'border-top': '1px dashed var(--border)' } }, [
                  h('label', { class: 'row', style: { cursor: 'pointer', gap: '7px', 'font-size': '12.5px' } }, [
                    h('input', {
                      type: 'checkbox',
                      disabled: savingQuarantine.value || !quarantineCfg.value.enabled,
                      checked: quarantineCfg.value.enabled && quarantineCfg.value.auth401Enabled !== false,
                      onChange: (ev) => updateQuarantineSetting(
                        { auth401Enabled: ev.target.checked },
                        ev.target.checked ? '已开启 401 自动隔断（需实测二次确认才停用）' : '已关闭 401 自动隔断',
                      ),
                    }),
                    h('span', null, '启用 401 自动隔断（开启后必须经续期与实时探活二次确认才停用）'),
                  ]),
                  h('div', { class: 'row', style: { gap: '14px', 'flex-wrap': 'wrap', 'align-items': 'center', 'justify-content': 'space-between' } }, [
                    h('label', { class: 'row', style: { cursor: 'pointer', gap: '7px', 'font-size': '12px', color: 'var(--muted)' } }, [
                      h('input', {
                        type: 'checkbox',
                        disabled: savingQuarantine.value,
                        checked: quarantineCfg.value.enabled !== false,
                        onChange: (ev) => updateQuarantineSetting(
                          { enabled: ev.target.checked },
                          ev.target.checked ? '已开启风控/401 自动隔断与周期试探' : '已关闭全部自动隔断与周期试探',
                        ),
                      }),
                      h('span', null, '启用风控/封禁自动隔断与到期自动试探（总开关）'),
                    ]),
                    h('div', { class: 'row', style: { gap: '6px', 'align-items': 'center', 'font-size': '12px' } }, [
                      h('span', { class: 'text-muted' }, '自动试探周期'),
                      h('select', {
                        class: 'select cph-select-inline',
                        style: { height: '26px', padding: '0 8px', 'font-size': '12px' },
                        disabled: savingQuarantine.value,
                        value: String(quarantineCfg.value.probeIntervalDays ?? 7),
                        onChange: (ev) => updateQuarantineSetting(
                          { probeIntervalDays: Number(ev.target.value) },
                          `隔断自动试探周期已更新为每 ${ev.target.value} 天`,
                        ),
                      }, [1, 3, 7, 14, 30].map((d) => h('option', { key: d, value: String(d) }, `每 ${d} 天`))),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]),

          // Active Cooldowns Table
          h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
            h('div', { class: 'panel-header' }, [
              h('div', null, [
                h('div', { class: 'panel-title' }, `当前处于冷却期的账号 / 模型 (${cooldowns.value.length})`),
                h('div', { class: 'panel-subtitle' }, '账号触发限流或上游报错后进入指数退避冷却，支持人工一键立即解封'),
              ]),
              h('button', {
                type: 'button',
                class: 'btn danger sm',
                disabled: !cooldowns.value.length || clearing.value,
                onClick: () => clearCooldown(),
              }, '一键全部解封'),
            ]),
            h('div', { class: 'table-wrap' }, [
              h('table', null, [
                h('thead', null, [
                  h('tr', null, [
                    h('th', null, '专区 / 账号'),
                    h('th', null, '受限模型'),
                    h('th', null, '连续失败'),
                    h('th', null, '剩余冷却'),
                    h('th', null, '最近错误原因'),
                    h('th', { style: { width: '92px' } }, '操作'),
                  ]),
                ]),
                h('tbody', null, cooldowns.value.length === 0
                  ? [h('tr', null, [h('td', { colspan: '6', class: 'text-muted', style: { 'text-align': 'center', padding: '20px' } }, '当前全站无冷却账号，所有节点健康在线')])]
                  : cooldowns.value.map((cd) => {
                      const b = brand(cd.channelId);
                      const remSec = Math.max(0, Math.ceil((cd.cooldownUntil - nowTick.value) / 1000));
                      return h('tr', { key: `${cd.accountId}::${cd.model}` }, [
                        h('td', null, [
                          h('span', { class: 'pill', style: { background: b.bg, color: b.color, borderColor: b.border, 'margin-right': '6px', 'font-size': '10.5px' } }, cd.channelName || cd.channelId),
                          h('strong', null, cd.accountName),
                        ]),
                        h('td', { class: 'mono', style: { 'font-size': '12px' } }, cd.model === '*' ? '全部模型 (*)' : cd.model),
                        h('td', { class: 'tabular' }, [
                          h('span', { class: 'pill red' }, `${cd.consecutiveFailures} 次`),
                          cd.in429Sink ? h('span', { class: 'pill amber', style: { 'margin-left': '4px', 'font-size': '10px' } }, '429沉降') : null,
                          cd.transientConcurrency ? h('span', { class: 'pill slate', style: { 'margin-left': '4px', 'font-size': '10px' } }, '并发退避') : null,
                        ]),
                        h('td', { class: 'mono tabular', style: { 'font-weight': '600', color: 'var(--danger)' } }, fmtDur(remSec)),
                        h('td', { class: 'mono text-muted', style: { 'font-size': '11.5px', 'max-width': '280px', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }, title: cd.reason || '' }, cd.reason || '—'),
                        h('td', null, [
                          h('button', { type: 'button', class: 'btn sm', disabled: clearing.value, onClick: () => clearCooldown(cd.accountId, cd.model) }, '立即解封'),
                        ]),
                      ]);
                    })
                ),
              ]),
            ]),
          ]),

          // Bottom 2-col: Top Errors + Per-Channel Retry Overrides
          h('div', { class: 'grid-2', style: { gap: '14px' } }, [
            h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
              h('div', { class: 'panel-header' }, [
                h('div', null, [
                  h('div', { class: 'panel-title' }, `高频上游错误聚合 (${topErrs.length})`),
                  h('div', { class: 'panel-subtitle' }, '按状态码、专区与模型归类最近异常样本'),
                ]),
              ]),
              h('div', { class: 'table-wrap' }, [
                h('table', null, [
                  h('thead', null, [
                    h('tr', null, [
                      h('th', null, '状态 / 专区'),
                      h('th', null, '模型'),
                      h('th', null, '次数'),
                      h('th', null, '错误摘要'),
                    ]),
                  ]),
                  h('tbody', null, topErrs.length === 0
                    ? [h('tr', null, [h('td', { colspan: '4', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '暂无高频错误记录')])]
                    : topErrs.map((err, idx) => h('tr', { key: idx }, [
                        h('td', null, [
                          h('span', { class: 'pill red mono', style: { 'margin-right': '5px', 'font-size': '10.5px' } }, String(err.statusCode)),
                          h('span', { class: 'mono', style: { 'font-size': '11.5px' } }, err.channelId),
                        ]),
                        h('td', { class: 'mono', style: { 'font-size': '11.5px' } }, err.model),
                        h('td', { class: 'tabular' }, [h('strong', null, String(err.count))]),
                        h('td', { class: 'mono text-muted', style: { 'font-size': '11px', 'max-width': '220px', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }, title: err.errorSample || '' }, err.errorSample || '—'),
                      ]))
                  ),
                ]),
              ]),
            ]),

            h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
              h('div', { class: 'panel-header' }, [
                h('div', null, [
                  h('div', { class: 'panel-title' }, `各分舱重试与策略覆盖 (${channels.value.length})`),
                  h('div', { class: 'panel-subtitle' }, '点击专区直达该分舱调整独立重试上限或选号策略'),
                ]),
              ]),
              h('div', { class: 'table-wrap' }, [
                h('table', null, [
                  h('thead', null, [
                    h('tr', null, [
                      h('th', null, '专区'),
                      h('th', null, '选号策略'),
                      h('th', null, '粘性 TTL'),
                      h('th', null, '重试上限'),
                    ]),
                  ]),
                  h('tbody', null, channels.value.map((ch) => {
                    const b = brand(ch.channelId);
                    const hasCustomRetry = ch.maxRetries != null;
                    return h('tr', { key: ch.channelId, style: { cursor: 'pointer' }, onClick: () => emit('open-pod', ch.channelId) }, [
                      h('td', null, [
                        h('span', { class: 'pill', style: { background: b.bg, color: b.color, borderColor: b.border, 'margin-right': '6px', 'font-size': '10px', padding: '0 5px' } }, b.icon),
                        h('strong', { style: { 'font-size': '12.5px' } }, ch.name),
                        ch.activeCooldownCount > 0 ? h('span', { class: 'pill red', style: { 'margin-left': '5px', 'font-size': '10px' } }, `❄${ch.activeCooldownCount}`) : null,
                      ]),
                      h('td', null, [h('span', { class: 'pill blue', style: { 'font-size': '10.5px' } }, fmtStrat(ch.loadBalanceStrategy))]),
                      h('td', { class: 'mono text-muted', style: { 'font-size': '11.5px' } }, Number(ch.sessionAffinityTtlSec || 0) === 0 ? '关闭' : cphFmtDurationSec(ch.sessionAffinityTtlSec)),
                      h('td', null, [
                        h('span', { class: `pill ${hasCustomRetry ? 'amber' : ''}`, style: { 'font-size': '10.5px' } }, hasCustomRetry ? `独立 ${ch.maxRetries} 次` : `继承全局 (${form.value.maxRetries ?? 3})`),
                      ]),
                    ]);
                  })),
                ]),
              ]),
            ]),
          ]),
        ]);
      };
    },
  });
}

export function create_CreditsHubView() {
  const R = globalThis.__CPH_RUNTIME__;
  const {
    defineComponent,
    ref,
    computed,
    watch,
    onMounted,
    onUnmounted,
    nextTick,
    createVNode: h,
    normalizeClass: wt,
  } = R.vue;
  const CreditTokenRatioTab = create_CreditTokenRatioTab();
  const VALID_TABS = ['quota', 'ratio'];

  return defineComponent({
    name: 'CreditsHubView',
    props: { initialTab: { type: String, default: 'quota' } },
    emits: ['notify', 'open-channel', 'tab-change', 'refresh-sidebar'],
    setup(props, { emit }) {
      const parseTab = (tb) => (VALID_TABS.includes(tb) ? tb : 'quota');
      const activeTab = ref(parseTab(props.initialTab));
      watch(() => props.initialTab, (tb) => {
        const next = parseTab(tb);
        if (activeTab.value !== next) activeTab.value = next;
      });

      const data = ref(null);
      const loading = ref(true); // skeleton first, never 0/empty
      const errorMsg = ref('');
      const syncingQuotas = ref(false);
      const syncingChannelId = ref('');
      const syncingAccountId = ref('');
      const runningCheckins = ref(false);

      // Chart controls
      const creditChartScale = ref('credits'); // 'credits' | 'tokens' | 'single'
      const creditChartMode = ref('auto'); // 'auto' | 'timeline' | 'daily'
      const showAllChannels = ref(false);

      // Account table controls
      const creditChannelFilter = ref('');
      const accountStatusFilter = ref('all'); // 'all' | 'expiring' | 'low' | 'unsynced' | 'disabled'
      const accountSearch = ref('');
      const creditSort = ref('remain-desc'); // 'remain-desc' | 'runnable-desc' | 'expiry-asc' | 'cost24h-desc' | 'req-desc'
      const expandedAccounts = ref({});
      const accountPage = ref(1);
      const modelLimit = ref(25);
      const apiKeyLimit = ref(50);
      const quarantineData = ref(null);
      const probingQuarantine = ref(false);
      const probingAccId = ref('');
      const savingQuarantineCfg = ref(false);
      watch([creditChannelFilter, accountStatusFilter, accountSearch, creditSort], () => { accountPage.value = 1; });

      // Model attribution controls
      const modelSearch = ref('');
      const modelSort = ref('credits'); // 'credits' | 'tokens' | 'requests'

      const creditChartEl = ref(null);
      let creditChart = null;

      const fmtNum = (n) => (n == null ? '—' : R.formatNumber(n));
      const fmtTok = (n) => cphFmtTokSmart(n);
      const pct = (v) => `${(Math.max(0, Math.min(1, Number(v || 0))) * 100).toFixed(1)}%`;
      const fmtCredits = (v) => {
        const n = Number(v || 0);
        if (!Number.isFinite(n) || n === 0) return '0';
        if (Math.abs(n) >= 10000) return fmtNum(Math.round(n));
        return n >= 100 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n.toFixed(3);
      };
      const fmtAxisVal = cphFmtAxis; // 亿/万/K/原始，杜绝整排 0亿
      const fmtCompactBalance = (val, billingKind) => {
        if (val == null || !Number.isFinite(Number(val))) return '—';
        const n = Number(val);
        if (billingKind === 'token_1to1') return `${fmtTok(n)} Tok`;
        return fmtNum(Math.round(n * 10) / 10);
      };
      const fmtTime = (ms) => {
        if (!ms) return '—';
        try {
          return new Date(Number(ms)).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        } catch {
          return '—';
        }
      };
      const brand = (cid) => R.getChannelBrand(cid) || { icon: '?', color: '#475569', bg: '#F1F5F9', border: '#CBD5E1' };
      const expiryInfo = (ts) => R.formatExpiryCountdown(ts);

      const ov = computed(() => data.value?.overview || {});
      const channels = computed(() => Array.isArray(data.value?.channels) ? data.value.channels : []);
      const ratioPerChannel = computed(() => data.value?.creditTokenRatios?.perChannel || {});
      const ratioOverrides = computed(() => data.value?.creditTokenRatios?.overrides || {});

      // Effective tokens-per-credit lookup (merges server override + verified ratio + 1:1 rule)
      function getEffectiveTpc(channelId) {
        const entry = ratioPerChannel.value[channelId];
        const override = ratioOverrides.value[channelId] || entry?.override;
        if (entry?.isFree) return Infinity;
        if (override && Number(override.tokensPerCredit) > 0) return Number(override.tokensPerCredit);
        if (entry?.tokensPerCredit != null && Number(entry.tokensPerCredit) > 0) return Number(entry.tokensPerCredit);
        return null;
      }

      // Fix BUG #1: read byAccount / byModel / byApiKey (with legacy fallback)
      const rawAccountList = computed(() => {
        const src = Array.isArray(data.value?.byAccount)
          ? data.value.byAccount
          : (Array.isArray(data.value?.accountQuotas) ? data.value.accountQuotas : []);
        return src.map((a) => {
          const entry = ratioPerChannel.value[a.channelId] || {};
          const tpc = getEffectiveTpc(a.channelId);
          const isFree = Boolean(a.isFree || entry.isFree);
          const billingKind = a.billingKind || entry.billingKind || 'credits_tiered';
          const billingUnit = a.billingUnit || entry.billingUnit || '积分';
          const estRunnableTokens = isFree
            ? Infinity
            : (a.remainCredits != null && tpc != null && Number.isFinite(tpc) ? Number(a.remainCredits) * tpc : null);
          const isExpiring = Number(a.expiring24h || 0) > 0 || Number(a.expiring7d || 0) > 0 || (a.nearestExpiryAt && Number(a.nearestExpiryAt) > Date.now() && Number(a.nearestExpiryAt) <= Date.now() + 7 * 86400_000 && Number(a.expiringRemain || 0) > 0);
          const isLow = !a.unlimited && !isFree && a.remainCredits != null && (
            (a.totalCredits != null && a.totalCredits > 0 && (a.remainCredits / a.totalCredits) <= 0.2) ||
            (billingKind === 'token_1to1' && a.remainCredits <= 1_000_000) ||
            (a.channelId !== 'codex' && billingKind !== 'token_1to1' && a.remainCredits <= 100)
          );
          return {
            ...a,
            billingKind,
            billingUnit,
            isFree,
            estRunnableTokens,
            isExpiring,
            isLow,
            packages: Array.isArray(a.packages) ? a.packages : [],
            quotaLines: quotaLines(a.packages),
          };
        });
      });

      const rawModelList = computed(() => {
        const src = Array.isArray(data.value?.byModel)
          ? data.value.byModel
          : (Array.isArray(data.value?.modelBreakdown) ? data.value.modelBreakdown : []);
        return src;
      });

      const rawApiKeyList = computed(() => {
        const src = Array.isArray(data.value?.byApiKey)
          ? data.value.byApiKey
          : (Array.isArray(data.value?.apiKeyBreakdown) ? data.value.apiKeyBreakdown : []);
        return src;
      });

      // Unified KPI metrics (unit-separated + runnable Token pool + 7d runway)
      const kpiMetrics = computed(() => {
        const o = ov.value;
        let totalRunnableTokens = 0;
        let runnableChannelCount = 0;
        let measuredRatioCount = 0;
        // Same universe as ratio tab mergedChannels: overview channels ∪ ratio-only channels (fixes 9/28 vs 9/29)
        const ratioUniverse = [...channels.value];
        const _seenCh = new Set(ratioUniverse.map((c) => c.channelId));
        for (const cid of Object.keys(ratioPerChannel.value)) {
          if (!_seenCh.has(cid)) ratioUniverse.push({ channelId: cid, remainCredits: null });
        }
        for (const ch of ratioUniverse) {
          const entry = ratioPerChannel.value[ch.channelId] || {};
          const tpc = getEffectiveTpc(ch.channelId);
          if (entry.ratioStatus === 'verified' || entry.ratioStatus === 'rule_exact' || Boolean(ratioOverrides.value[ch.channelId]?.tokensPerCredit) || Boolean(entry.override?.tokensPerCredit)) {
            measuredRatioCount++;
          }
          if (tpc != null && Number.isFinite(tpc) && ch.remainCredits != null && Number(ch.remainCredits) > 0) {
            totalRunnableTokens += Number(ch.remainCredits) * tpc;
            runnableChannelCount++;
          }
        }
        const dailyAvgTok = Number(o.dailyAvgTokens7d || 0);
        const runwayDays = dailyAvgTok > 0 && totalRunnableTokens > 0
          ? Math.min(999, Math.round((totalRunnableTokens / dailyAvgTok) * 10) / 10)
          : null;
        const creditPoolRemain = o.creditPoolRemain != null ? Number(o.creditPoolRemain) : Number(o.totalRemainCredits || 0);
        const tokenPoolRemain = Number(o.tokenPoolRemain || 0);
        const freeQuotaRemain = Number(o.freeQuotaRemain || 0);
        const expCr24h = o.expiringCreditPool24h != null ? Number(o.expiringCreditPool24h) : Number(o.expiringCredits24h || 0);
        const expCr7d = o.expiringCreditPool7d != null ? Number(o.expiringCreditPool7d) : Number(o.expiringCredits7d || 0);
        const expTok24h = Number(o.expiringTokenPool24h || 0);
        const expTok7d = Number(o.expiringTokenPool7d || 0);
        return {
          creditPoolRemain,
          creditPoolUsed: Number(o.creditPoolUsed || 0),
          tokenPoolRemain,
          freeQuotaRemain,
          totalRunnableTokens,
          runnableChannelCount,
          measuredRatioCount,
          ratioChannelTotal: ratioUniverse.length,
          dailyAvgTok,
          runwayDays,
          expCr24h,
          expCr7d,
          expTok24h,
          expTok7d,
          expAcc24h: Number(o.expiringAccountCount24h || 0),
          expAcc7d: Number(o.expiringAccountCount7d || 0),
        };
      });

      // Channel Asset Matrix cards
      const channelAssetCards = computed(() => {
        const list = channels.value.map((ch) => {
          const entry = ratioPerChannel.value[ch.channelId] || {};
          const billingKind = ch.billingKind || entry.billingKind || 'credits_tiered';
          const billingUnit = ch.billingUnit || entry.billingUnit || '积分';
          const isFree = Boolean(ch.isFree || entry.isFree);
          const tpc = getEffectiveTpc(ch.channelId);
          const runnableTokens = (!isFree && tpc != null && Number.isFinite(tpc) && ch.remainCredits != null && Number(ch.remainCredits) > 0)
            ? Number(ch.remainCredits) * tpc
            : null;
          const dailyReward = Number(entry.rewardStats?.dailyAvgActive || 0);
          const todayReqs = Number(ch.periodStats?.today?.requests ?? ch.requests24h ?? 0);
          const exp = expiryInfo(ch.nearestExpiryAt);
          const hasActivity = ch.accountCount > 0 || (ch.remainCredits != null && ch.remainCredits > 0) || todayReqs > 0;
          return {
            ...ch,
            billingKind,
            billingUnit,
            isFree,
            runnableTokens,
            dailyReward,
            todayReqs,
            exp,
            hasActivity,
          };
        });
        const filtered = showAllChannels.value ? list : list.filter((c) => c.hasActivity);
        return filtered.sort((a, b) => {
          const scoreA = (a.enabledAccountCount > 0 ? 1e15 : 0) + (a.runnableTokens || 0) + (a.remainCredits || 0);
          const scoreB = (b.enabledAccountCount > 0 ? 1e15 : 0) + (b.runnableTokens || 0) + (b.remainCredits || 0);
          return scoreB - scoreA;
        });
      });

      const quarantineByAccId = computed(() => {
        const map = {};
        const items = Array.isArray(quarantineData.value?.items) ? quarantineData.value.items : [];
        for (const it of items) {
          if (it && it.accountId) map[it.accountId] = it;
        }
        return map;
      });

      const isAuthOrRiskAcc = (a) => {
        const code = a?.diagnosis?.code;
        return code === 'risk_blocked' || code === 'auth_401' || code === 'token_revoked' || Boolean(quarantineByAccId.value[a.accountId]);
      };
      const isOtherIssueAcc = (a) => {
        const code = a?.diagnosis?.code;
        return Boolean(code && code !== 'healthy' && code !== 'manual_disabled' && !isAuthOrRiskAcc(a));
      };
      const diagPillClass = (d) => {
        if (!d) return 'slate';
        if (d.severity === 'danger') return 'red';
        if (d.severity === 'warn') return 'amber';
        if (d.severity === 'ok') return 'green';
        return 'slate';
      };

      // Account status filter counts
      const accountFilterCounts = computed(() => {
        const all = rawAccountList.value;
        const qMap = quarantineByAccId.value;
        return {
          all: all.length,
          expiring: all.filter((a) => a.isExpiring).length,
          low: all.filter((a) => a.isLow).length,
          unsynced: all.filter((a) => !a.unlimited && a.remainCredits == null).length,
          disabled: all.filter((a) => !a.enabled).length,
          authRisk: all.filter((a) => isAuthOrRiskAcc(a)).length,
          otherIssue: all.filter((a) => isOtherIssueAcc(a)).length,
          quarantined: all.filter((a) => !a.enabled && Boolean(qMap[a.accountId])).length,
        };
      });

      const filteredAccountList = computed(() => {
        let rows = rawAccountList.value.slice();
        if (creditChannelFilter.value) {
          rows = rows.filter((a) => a.channelId === creditChannelFilter.value);
        }
        if (accountStatusFilter.value === 'expiring') {
          rows = rows.filter((a) => a.isExpiring);
        } else if (accountStatusFilter.value === 'low') {
          rows = rows.filter((a) => a.isLow);
        } else if (accountStatusFilter.value === 'unsynced') {
          rows = rows.filter((a) => !a.unlimited && a.remainCredits == null);
        } else if (accountStatusFilter.value === 'disabled') {
          rows = rows.filter((a) => !a.enabled);
        } else if (accountStatusFilter.value === 'auth_risk') {
          rows = rows.filter((a) => isAuthOrRiskAcc(a));
        } else if (accountStatusFilter.value === 'other_issue') {
          rows = rows.filter((a) => isOtherIssueAcc(a));
        } else if (accountStatusFilter.value === 'quarantined') {
          const qMap = quarantineByAccId.value;
          rows = rows.filter((a) => !a.enabled && Boolean(qMap[a.accountId]));
        }
        const q = accountSearch.value.trim().toLowerCase();
        if (q) {
          rows = rows.filter((a) =>
            String(a.accountName || '').toLowerCase().includes(q) ||
            String(a.channelId || '').toLowerCase().includes(q) ||
            String(a.planName || '').toLowerCase().includes(q) ||
            String(a.diagnosis?.label || '').toLowerCase().includes(q) ||
            String(a.diagnosis?.reason || '').toLowerCase().includes(q)
          );
        }
        if (creditSort.value === 'runnable-desc') {
          rows.sort((a, b) => {
            const va = a.estRunnableTokens === Infinity ? 1e18 : Number(a.estRunnableTokens ?? -1);
            const vb = b.estRunnableTokens === Infinity ? 1e18 : Number(b.estRunnableTokens ?? -1);
            return vb - va;
          });
        } else if (creditSort.value === 'cost24h-desc') {
          rows.sort((a, b) => (Number(b.creditsCost24h || 0) - Number(a.creditsCost24h || 0)) || (Number(b.creditsCost || 0) - Number(a.creditsCost || 0)));
        } else if (creditSort.value === 'req-desc') {
          rows.sort((a, b) => (Number(b.requests || 0) - Number(a.requests || 0)));
        } else if (creditSort.value === 'expiry-asc') {
          rows.sort((a, b) => (Number(a.nearestExpiryAt) || 9e15) - (Number(b.nearestExpiryAt) || 9e15));
        } else {
          rows.sort((a, b) => {
            if (Boolean(a.unlimited) !== Boolean(b.unlimited)) return a.unlimited ? -1 : 1;
            return Number(b.remainCredits ?? -1) - Number(a.remainCredits ?? -1);
          });
        }
        return rows;
      });

      const filteredModelList = computed(() => {
        let rows = rawModelList.value.slice();
        if (creditChannelFilter.value) {
          rows = rows.filter((m) => m.channelId === creditChannelFilter.value);
        }
        const q = modelSearch.value.trim().toLowerCase();
        if (q) {
          rows = rows.filter((m) => String(m.model || '').toLowerCase().includes(q) || String(m.channelId || '').toLowerCase().includes(q));
        }
        if (modelSort.value === 'tokens') {
          rows.sort((a, b) => Number(b.totalTokens || 0) - Number(a.totalTokens || 0));
        } else if (modelSort.value === 'requests') {
          rows.sort((a, b) => Number(b.requests || 0) - Number(a.requests || 0));
        } else {
          rows.sort((a, b) => Number(b.creditsCost || 0) - Number(a.creditsCost || 0) || Number(b.totalTokens || 0) - Number(a.totalTokens || 0));
        }
        return rows;
      });

      const modelMaxMetric = computed(() => {
        const list = filteredModelList.value;
        if (!list.length) return 1;
        if (modelSort.value === 'tokens') return Math.max(1, ...list.map((m) => Number(m.totalTokens || 0)));
        if (modelSort.value === 'requests') return Math.max(1, ...list.map((m) => Number(m.requests || 0)));
        return Math.max(0.01, ...list.map((m) => Number(m.creditsCost || 0)));
      });

      const apiKeyMaxTokens = computed(() => {
        const list = rawApiKeyList.value;
        return list.length ? Math.max(1, ...list.map((k) => Number(k.totalTokens || 0))) : 1;
      });

      function togglePackages(accountId) {
        expandedAccounts.value = {
          ...expandedAccounts.value,
          [accountId]: !expandedAccounts.value[accountId],
        };
      }

      function selectChannelCard(cid) {
        if (creditChannelFilter.value === cid) {
          creditChannelFilter.value = '';
          if (creditChartScale.value === 'single') creditChartScale.value = 'credits';
        } else {
          creditChannelFilter.value = cid;
          creditChartScale.value = 'single';
        }
      }

      function disposeChart() {
        if (creditChart) {
          try { creditChart.dispose(); } catch {}
          creditChart = null;
        }
      }
      function resizeChart() {
        try { creditChart?.resize(); } catch {}
      }

      function renderCreditChart() {
        disposeChart();
        if (activeTab.value !== 'quota' || !creditChartEl.value || !data.value) return;
        const hist = data.value.creditHistory || {};
        const daily = Array.isArray(hist.dailySeries) ? hist.dailySeries : [];
        const timeline = Array.isArray(hist.timelineSeries) ? hist.timelineSeries : [];
        const useDaily = creditChartMode.value === 'daily' || (creditChartMode.value === 'auto' && daily.length >= 2);
        const pts = useDaily ? daily : (timeline.length ? timeline : daily);
        if (!pts.length) return;

        creditChart = R.echartsInit(creditChartEl.value);
        const isToken1to1Cid = (cid) => (ratioPerChannel.value[cid]?.billingKind === 'token_1to1') || cid === 'zcode-cn' || cid === 'zcode-intl';
        const isFreeCid = (cid) => Boolean(ratioPerChannel.value[cid]?.isFree) || ratioPerChannel.value[cid]?.billingKind === 'free_quota';
        const chName = (cid) => (channels.value.find((c) => c.channelId === cid)?.name) || cid;

        let series = [];
        let yAxisName = '积分';

        if (creditChartScale.value === 'single') {
          const focusCid = creditChannelFilter.value || channelAssetCards.value[0]?.channelId || Object.keys(pts[pts.length - 1]?.byChannel || {})[0];
          const br = brand(focusCid);
          const isTok = isToken1to1Cid(focusCid);
          yAxisName = isTok ? 'Tokens' : '积分';
          series = focusCid ? [{
            name: `${chName(focusCid)} 余额`,
            type: 'line',
            smooth: true,
            symbolSize: 6,
            areaStyle: {
              color: new R.LinearGradient(0, 0, 0, 1, [
                { offset: 0, color: 'rgba(79, 70, 229, 0.22)' },
                { offset: 1, color: 'rgba(79, 70, 229, 0.01)' },
              ]),
            },
            itemStyle: { color: br.color || '#4F46E5' },
            lineStyle: { width: 2.5 },
            data: pts.map((p) => Number(p.byChannel?.[focusCid] ?? 0)),
          }] : [];
        } else if (creditChartScale.value === 'tokens') {
          yAxisName = 'Tokens';
          const tokCids = Array.from(new Set(pts.flatMap((p) => Object.keys(p.byChannel || {})))).filter(isToken1to1Cid);
          series = [
            {
              name: 'Token 1:1 池合计',
              type: 'line',
              smooth: true,
              symbolSize: 6,
              areaStyle: {
                color: new R.LinearGradient(0, 0, 0, 1, [
                  { offset: 0, color: 'rgba(79, 70, 229, 0.18)' },
                  { offset: 1, color: 'rgba(79, 70, 229, 0.01)' },
                ]),
              },
              itemStyle: { color: '#4F46E5' },
              lineStyle: { width: 2.5 },
              data: pts.map((p) => p.tokenPoolRemain != null ? Number(p.tokenPoolRemain) : tokCids.reduce((s, c) => s + Number(p.byChannel?.[c] || 0), 0)),
            },
            ...tokCids.map((cid) => ({
              name: chName(cid),
              type: 'line',
              smooth: true,
              symbolSize: 4,
              lineStyle: { width: 1.7, type: 'dashed' },
              itemStyle: { color: brand(cid).color || '#6366F1' },
              data: pts.map((p) => Number(p.byChannel?.[cid] ?? 0)),
            })),
          ];
        } else {
          // Default: Pure Credit Channels (unpolluted by ZCode 1:1 Tokens!)
          yAxisName = '积分';
          const chMax = {};
          for (const p of pts) {
            for (const [cid, val] of Object.entries(p.byChannel || {})) {
              if (isToken1to1Cid(cid) || isFreeCid(cid)) continue;
              chMax[cid] = Math.max(chMax[cid] || 0, Number(val || 0));
            }
          }
          const topCreditCids = Object.entries(chMax).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 5).map((x) => x[0]);
          series = [
            {
              name: '纯积分池合计',
              type: 'line',
              smooth: true,
              symbolSize: 6,
              areaStyle: {
                color: new R.LinearGradient(0, 0, 0, 1, [
                  { offset: 0, color: 'rgba(5, 150, 105, 0.18)' },
                  { offset: 1, color: 'rgba(5, 150, 105, 0.01)' },
                ]),
              },
              itemStyle: { color: '#059669' },
              lineStyle: { width: 2.5 },
              data: pts.map((p) => p.creditPoolRemain != null
                ? Number(p.creditPoolRemain)
                : Object.entries(p.byChannel || {}).reduce((s, [c, v]) => (!isToken1to1Cid(c) && !isFreeCid(c) ? s + Number(v || 0) : s), 0)),
            },
            ...topCreditCids.map((cid) => ({
              name: chName(cid),
              type: 'line',
              smooth: true,
              symbolSize: 4,
              lineStyle: { width: 1.6, type: 'dashed' },
              itemStyle: { color: brand(cid).color || '#64748B' },
              data: pts.map((p) => Number(p.byChannel?.[cid] ?? 0)),
            })),
          ];
        }

        creditChart.setOption({
          backgroundColor: 'transparent',
          tooltip: {
            trigger: 'axis',
            backgroundColor: '#FFFFFF',
            borderColor: '#E2E8F0',
            borderWidth: 1,
            textStyle: { color: '#0F172A', fontSize: 12 },
            valueFormatter: (v) => (yAxisName === 'Tokens' ? fmtTok(v) : fmtNum(Math.round(Number(v || 0) * 10) / 10)),
          },
          legend: { type: 'scroll', textStyle: { color: '#475569', fontSize: 12 }, top: 2, left: 'center', itemGap: 14 },
          grid: { left: 62, right: 20, top: 50, bottom: 26 },
          xAxis: {
            type: 'category',
            data: pts.map((p) => (useDaily ? String(p.dayKey || '').slice(5) : String(p.label || ''))),
            axisLine: { lineStyle: { color: '#E2E8F0' } },
            axisLabel: { color: '#64748B', fontSize: 11 },
          },
          yAxis: {
            type: 'value',
            name: yAxisName,
            nameTextStyle: { color: '#64748B', fontSize: 11 },
            axisLabel: { color: '#64748B', fontSize: 11, formatter: fmtAxisVal },
            splitLine: { lineStyle: { color: '#EEF2F6', type: 'dashed' } },
          },
          series,
        });
      }

      async function loadData(silent = false) {
        if (!silent) loading.value = true;
        errorMsg.value = '';
        try {
          const [ovRes, qRes] = await Promise.all([
            R.apiFetch('/api/global/overview?limit=1'),
            R.apiFetch('/api/global/quarantine').catch(() => null),
          ]);
          data.value = ovRes;
          if (qRes) quarantineData.value = qRes;
          await nextTick();
          renderCreditChart();
        } catch (err) {
          errorMsg.value = err?.message || '加载积分数据失败';
        } finally {
          loading.value = false;
        }
      }

      async function updateQuarantineConfig(patch, okMsg) {
        if (savingQuarantineCfg.value) return;
        savingQuarantineCfg.value = true;
        try {
          const res = await R.apiFetch('/api/global/quarantine/config', {
            method: 'PUT',
            body: JSON.stringify(patch),
          });
          if (res?.status) {
            quarantineData.value = {
              ...(quarantineData.value || {}),
              ...res.status,
            };
          }
          emit('notify', okMsg || `风控/401 隔断试探周期已更新为每 ${res?.config?.probeIntervalDays ?? 7} 天`);
        } catch (err) {
          emit('notify', err?.message || '更新隔断配置失败', 'error');
        } finally {
          savingQuarantineCfg.value = false;
        }
      }

      async function updateQuarantineInterval(days) {
        return updateQuarantineConfig(
          { probeIntervalDays: Number(days) },
          `风控/401 隔断试探周期已更新为每 ${days} 天`,
        );
      }

      async function probeQuarantineBatch(forceAll = false) {
        if (probingQuarantine.value) return;
        probingQuarantine.value = true;
        try {
          const res = await R.apiFetch('/api/global/quarantine/probe', {
            method: 'POST',
            body: JSON.stringify(forceAll ? { forceAll: true } : { dueOnly: true }),
            timeoutMs: 120000,
          });
          if (res?.status) {
            quarantineData.value = {
              ...(quarantineData.value || {}),
              ...res.status,
            };
          }
          emit('notify', `隔断池试探完成：扫描 ${res.probed ?? 0} 个 · 解封回池 ${res.recovered ?? 0} 个 · 仍隔断 ${res.stillBlocked ?? 0} 个`);
          await loadData(true);
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', err?.message || '隔断池试探失败', 'error');
        } finally {
          probingQuarantine.value = false;
        }
      }

      async function probeSingleQuarantined(acc) {
        if (probingAccId.value) return;
        probingAccId.value = acc.accountId;
        try {
          const res = await R.apiFetch(`/api/channels/${acc.channelId}/accounts/${acc.accountId}/probe-recovery`, {
            method: 'POST',
            body: '{}',
            timeoutMs: 45000,
          });
          emit('notify', res?.message || (res?.ok ? `账号 ${acc.accountName} 试探解封成功，已放回号池` : `账号 ${acc.accountName} 仍处于隔断状态`), res?.ok ? 'info' : 'warn');
          await loadData(true);
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', `账号 ${acc.accountName} 试探失败：${err?.message || '异常'}`, 'error');
        } finally {
          probingAccId.value = '';
        }
      }

      async function syncAllQuotas() {
        if (syncingQuotas.value) return;
        syncingQuotas.value = true;
        try {
          const res = await R.apiFetch('/api/global/refresh-quotas', {
            method: 'POST',
            body: '{}',
            timeoutMs: 90000,
          });
          const failCnt = res.failed ?? res.totalFailed ?? 0;
          emit('notify', `全站官方积分同步完成：成功 ${res.refreshed ?? 0} / ${res.totalTargets ?? 0} 个账号${failCnt ? `（失败 ${failCnt} 个）` : ''}`);
          await loadData(true);
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', err?.message || '同步全站积分失败', 'error');
        } finally {
          syncingQuotas.value = false;
        }
      }

      async function syncSingleChannel(cid, chLabel) {
        if (syncingChannelId.value) return;
        syncingChannelId.value = cid;
        try {
          const res = await R.apiFetch('/api/global/refresh-quotas', {
            method: 'POST',
            body: JSON.stringify({ channelIds: [cid] }),
            timeoutMs: 45000,
          });
          emit('notify', `${chLabel || cid} 积分同步完成：成功 ${res.refreshed ?? 0} / ${res.totalTargets ?? 0}`);
          await loadData(true);
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', `${chLabel || cid} 同步失败：${err?.message || '网络异常'}`, 'error');
        } finally {
          syncingChannelId.value = '';
        }
      }

      async function syncSingleAccount(acc) {
        if (syncingAccountId.value) return;
        syncingAccountId.value = acc.accountId;
        try {
          const res = await R.apiFetch('/api/global/refresh-quotas', {
            method: 'POST',
            body: JSON.stringify({ channelIds: [acc.channelId], accountIds: [acc.accountId] }),
            timeoutMs: 30000,
          });
          const item = res?.results?.[0];
          if (item?.success) {
            emit('notify', `账号 ${acc.accountName} 余额已同步${item.remainCredits != null ? `：剩余 ${fmtNum(item.remainCredits)}` : ''}`);
          } else {
            emit('notify', `账号 ${acc.accountName} 同步提示：${item?.message || '未返回新余额'}`, 'warn');
          }
          await loadData(true);
        } catch (err) {
          emit('notify', `账号 ${acc.accountName} 同步失败：${err?.message || '异常'}`, 'error');
        } finally {
          syncingAccountId.value = '';
        }
      }

      async function runAllCheckins() {
        if (runningCheckins.value) return;
        runningCheckins.value = true;
        try {
          const res = await R.apiFetch('/api/global/run-checkins', {
            method: 'POST',
            body: JSON.stringify({ onlyPending: true }),
            timeoutMs: 90000,
          });
          let capOut = null;
          if (Array.isArray(res?.captchaPending) && res.captchaPending.length > 0 && typeof R.resolveCheckinCaptchas === 'function') {
            capOut = await R.resolveCheckinCaptchas(res.captchaPending, {
              notify: (m, l) => emit('notify', m, l),
            });
          }
          emit('notify', checkinOutcome(res, capOut), (Number(res?.totalFailed || 0) + Number(capOut?.failed || 0)) > 0 ? 'warn' : 'success');
          await loadData(true);
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', err?.message || '补签触发失败', 'error');
        } finally {
          runningCheckins.value = false;
        }
      }

      function switchTab(id) {
        if (!VALID_TABS.includes(id)) return;
        activeTab.value = id;
        emit('tab-change', id);
      }

      watch([activeTab, creditChartMode, creditChartScale, creditChannelFilter], async () => {
        await nextTick();
        renderCreditChart();
      });

      onMounted(() => {
        window.addEventListener('resize', resizeChart);
        loadData(false);
      });
      onUnmounted(() => {
        window.removeEventListener('resize', resizeChart);
        disposeChart();
      });

      return () => {
        const km = kpiMetrics.value;
        const fCnt = accountFilterCounts.value;
        const accTotal = filteredAccountList.value.length;
        const accPages = Math.max(1, Math.ceil(accTotal / 50));
        const accPage = Math.min(Math.max(1, accountPage.value), accPages);
        const pagedAccounts = filteredAccountList.value.slice((accPage - 1) * 50, accPage * 50);
        const showRunnableCol = filteredAccountList.value.some((a) => a.estRunnableTokens != null);
        const showExpiryCol = filteredAccountList.value.some((a) => a.expiring24h > 0 || a.expiring7d > 0 || a.nearestExpiryAt);
        const accColspan = String(5 + (showRunnableCol ? 1 : 0) + (showExpiryCol ? 1 : 0));

        return h('div', null, [
          h('header', { class: 'page-header' }, [
            h('div', { class: 'page-header-inner' }, [
              h('div', { class: 'page-header-top' }, [
                h('div', { class: 'page-identity' }, [
                  h('div', { class: 'ch-badge lg', style: { background: '#FEF3C7', color: '#D97706', borderColor: '#FDE68A' } }, [
                    h(R.Icon, { name: 'gift', size: 18 }),
                  ]),
                  h('div', { style: { 'min-width': '0', flex: '1' } }, [
                    h('div', { class: 'page-title-row' }, [
                      h('h1', { class: 'page-title' }, '积分与性价比'),
                      h('span', { class: 'pill amber' }, 'FEFO 临期优先'),
                      km.expAcc24h > 0 ? h('span', { class: 'pill red' }, `24h 临期 ${km.expAcc24h} 号`) : null,
                    ]),
                    h('p', { class: 'page-desc' }, '分口径资产池监控、14 天多量纲结余走势、账号多包临期明细、模型/密钥归因及跨渠道同模型比价。'),
                  ]),
                ]),
                h('div', { class: 'header-actions' }, [
                  h('button', { type: 'button', class: 'btn sm', disabled: runningCheckins.value, onClick: runAllCheckins }, [
                    h(R.Icon, { name: 'check', size: 14 }),
                    runningCheckins.value ? ' 签到领礼包中...' : ' 一键签到领礼包',
                  ]),
                  h('button', { type: 'button', class: 'btn sm', disabled: syncingQuotas.value, onClick: syncAllQuotas }, [
                    h(R.Icon, { name: 'gift', size: 14 }),
                    syncingQuotas.value ? ' 同步中...' : ' 同步全站积分',
                  ]),
                  h('button', { type: 'button', class: 'btn primary sm', disabled: loading.value, onClick: () => loadData(false) }, [
                    h(R.Icon, { name: 'refresh', size: 14 }),
                    loading.value ? ' 刷新中...' : ' 刷新',
                  ]),
                ]),
              ]),
              h('nav', { class: 'tabs-bar' }, [
                h('button', {
                  type: 'button',
                  class: wt(['tab-btn', { active: activeTab.value === 'quota' }]),
                  onClick: () => switchTab('quota'),
                }, [
                  h(R.Icon, { name: 'gift', size: 14 }),
                  h('span', null, '积分与配额监控'),
                  h('span', { class: 'tab-count' }, data.value ? fmtNum(Math.round(km.creditPoolRemain)) : '…'),
                ]),
                h('button', {
                  type: 'button',
                  class: wt(['tab-btn', { active: activeTab.value === 'ratio' }]),
                  onClick: () => switchTab('ratio'),
                }, [
                  h(R.Icon, { name: 'cpu', size: 14 }),
                  h('span', null, '积分 / Token 性价比与比价'),
                  h('span', { class: 'tab-count' }, data.value ? `${km.measuredRatioCount}/${km.ratioChannelTotal}` : '…'),
                ]),
              ]),
            ]),
          ]),

          h('div', { class: 'workspace-body' }, [
            !data.value
              ? (loading.value
                  ? cphSkeleton(h, '正在加载全站积分、配额与性价比数据…', 6)
                  : h('section', { class: 'panel' }, [
                      h('div', { class: 'panel-body', style: { 'text-align': 'center', padding: '40px 16px' } }, [
                        h('div', { class: 'text-rose', style: { 'margin-bottom': '10px' } }, errorMsg.value || '暂无数据'),
                        h('button', { type: 'button', class: 'btn primary sm', onClick: () => loadData(false) }, '重试加载'),
                      ]),
                    ]))
              : activeTab.value === 'ratio'
                ? h('div', { key: 'credits-ratio' }, [
                    h(CreditTokenRatioTab, {
                      overviewData: data.value,
                      onNotify: (m, l) => emit('notify', m, l),
                      onOpenChannel: (cid, tab) => emit('open-channel', cid, tab),
                      onRefresh: () => loadData(true),
                    }),
                  ])
                : h('div', { key: 'credits-quota', style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
                    // ─── ZONE 1: UNIT-SEPARATED 4-KPI HERO STRIP ───
                    h('div', { class: 'cph-cr-kpi-grid' }, [
                      h('div', { class: 'cph-cr-kpi', style: { '--cr-accent': '#059669' } }, [
                        h('div', { class: 'cph-cr-kpi-head' }, [
                          h('span', null, '积分池总余量 (不含1:1直扣)'),
                          h('span', { class: 'pill green' }, '纯积分'),
                        ]),
                        h('div', { class: 'cph-cr-kpi-val text-emerald tabular' }, fmtNum(Math.round(km.creditPoolRemain * 10) / 10)),
                        h('div', { class: 'cph-cr-kpi-sub tabular' }, [
                          h('span', null, `已同步 ${ov.value.probedAccountCount ?? 0}/${ov.value.totalAccountCount ?? 0} 号`),
                          km.creditPoolUsed > 0 ? h('span', null, `· 官方已用 ${fmtNum(Math.round(km.creditPoolUsed))}`) : null,
                          km.freeQuotaRemain > 0 ? h('span', null, `· 免费额度 ${fmtNum(km.freeQuotaRemain)}`) : null,
                        ]),
                      ]),

                      h('div', { class: 'cph-cr-kpi', style: { '--cr-accent': '#4F46E5' } }, [
                        h('div', { class: 'cph-cr-kpi-head' }, [
                          h('span', null, 'Token 1:1 直扣池'),
                          h('span', { class: 'pill blue' }, 'ZCode 等'),
                        ]),
                        h('div', { class: 'cph-cr-kpi-val tabular', style: { color: '#4338CA' } }, km.tokenPoolRemain > 0 ? fmtTok(km.tokenPoolRemain) : '0'),
                        h('div', { class: 'cph-cr-kpi-sub tabular' }, [
                          h('span', null, km.tokenPoolRemain > 0 ? '独立按 1:1 Token 计量，不污染积分总量' : '当前暂无 1:1 Token 直扣池余额'),
                          km.expTok7d > 0 ? h('span', { class: 'text-amber' }, `· 7d 临期 ${fmtTok(km.expTok7d)}`) : null,
                        ]),
                      ]),

                      h('div', { class: 'cph-cr-kpi', style: { '--cr-accent': '#2563EB' } }, [
                        h('div', { class: 'cph-cr-kpi-head' }, [
                          h('span', null, '全站等效可跑总 Tokens'),
                          km.runwayDays != null
                            ? h('span', { class: wt(['pill', km.runwayDays < 7 ? 'red' : km.runwayDays < 30 ? 'amber' : 'green']) }, `续航 ~${km.runwayDays >= 999 ? '999+' : km.runwayDays}天`)
                            : null,
                        ]),
                        h('div', { class: 'cph-cr-kpi-val text-accent tabular' }, km.totalRunnableTokens > 0 ? fmtTok(km.totalRunnableTokens) : '—'),
                        h('div', { class: 'cph-cr-kpi-sub tabular' }, [
                          h('span', null, km.dailyAvgTok > 0 ? `近 7 日均耗 ${fmtTok(km.dailyAvgTok)}/天` : `涵盖 ${km.runnableChannelCount} 个已标定渠道`),
                          h('button', { type: 'button', class: 'cph-kpi-inline-link', onClick: () => switchTab('ratio') }, '比价/校准 →'),
                        ]),
                      ]),

                      h('div', {
                        class: 'cph-cr-kpi is-clickable',
                        style: { '--cr-accent': km.expCr24h > 0 || km.expAcc24h > 0 ? '#E11D48' : '#D97706' },
                        onClick: () => {
                          accountStatusFilter.value = accountStatusFilter.value === 'expiring' ? 'all' : 'expiring';
                          creditSort.value = 'expiry-asc';
                        },
                      }, [
                        h('div', { class: 'cph-cr-kpi-head' }, [
                          h('span', null, '临期积分预警 (24h / 7d)'),
                          h('span', { class: wt(['pill', km.expAcc24h > 0 ? 'red' : 'amber']) }, `${km.expAcc7d} 号临期`),
                        ]),
                        h('div', { class: wt(['cph-cr-kpi-val tabular', km.expCr24h > 0 ? 'text-rose' : 'text-amber']) },
                          `${fmtNum(Math.round(km.expCr24h))} / ${fmtNum(Math.round(km.expCr7d))}`
                        ),
                        h('div', { class: 'cph-cr-kpi-sub' }, [
                          h('span', null, accountStatusFilter.value === 'expiring' ? '已筛选临期账号（再次点击取消）' : '点击立即筛选临期账号 · FEFO 优先消耗'),
                        ]),
                      ]),
                    ]),

                    // ─── ZONE 2: CHANNEL ASSET HEALTH MATRIX ───
                    h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                      h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
                        h('div', null, [
                          h('div', { class: 'panel-title' }, `分专区资产健康矩阵 (${channelAssetCards.value.length})`),
                          h('div', { class: 'panel-subtitle' }, '点击卡片筛选下方趋势图与账号表；每张卡片支持一键单独同步该专区官方配额'),
                        ]),
                        h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                          creditChannelFilter.value
                            ? h('button', {
                                type: 'button',
                                class: 'btn sm',
                                onClick: () => { creditChannelFilter.value = ''; if (creditChartScale.value === 'single') creditChartScale.value = 'credits'; },
                              }, `清除筛选 (${creditChannelFilter.value})`)
                            : null,
                          h('button', {
                            type: 'button',
                            class: 'btn sm',
                            onClick: () => { showAllChannels.value = !showAllChannels.value; },
                          }, showAllChannels.value ? '仅看活跃专区' : `展开全部 (${channels.value.length})`),
                        ]),
                      ]),
                      h('div', { class: 'panel-body' }, [
                        channelAssetCards.value.length === 0
                          ? h('div', { class: 'text-muted', style: { 'text-align': 'center', padding: '16px', 'font-size': '13px' } }, '暂无活跃专区数据')
                          : h('div', { class: 'cph-cr-asset-grid' },
                              channelAssetCards.value.map((ch) => {
                                const b = brand(ch.channelId);
                                const isActive = creditChannelFilter.value === ch.channelId;
                                const isSyncing = syncingChannelId.value === ch.channelId;
                                return h('div', {
                                  key: ch.channelId,
                                  class: wt(['cph-cr-asset-card', { active: isActive }]),
                                  onClick: () => selectChannelCard(ch.channelId),
                                }, [
                                  h('div', { class: 'cph-cr-asset-head' }, [
                                    h('div', { class: 'cph-cr-asset-id' }, [
                                      h('span', { class: 'ch-badge', style: { width: '24px', height: '24px', 'font-size': '9.5px', background: b.bg, color: b.color, borderColor: b.border } }, b.icon || ch.badge),
                                      h('div', { class: 'cph-cr-asset-name', title: ch.name }, ch.name),
                                    ]),
                                    h('span', { class: wt(['pill', ch.isFree ? 'green' : ch.billingKind === 'token_1to1' ? 'blue' : 'slate']), style: { 'font-size': '10px', padding: '1px 6px' } },
                                      ch.billingKind === 'token_1to1' ? '1:1 Tok' : ch.billingUnit
                                    ),
                                  ]),
                                  h('div', { class: 'cph-cr-asset-bal tabular mono' }, [
                                    h('span', { style: { color: ch.remainCredits > 0 ? 'var(--ink)' : 'var(--muted)' } },
                                      ch.isFree && ch.remainCredits == null ? '免费额度' : fmtCompactBalance(ch.remainCredits, ch.billingKind)
                                    ),
                                    ch.runnableTokens != null && ch.billingKind !== 'token_1to1'
                                      ? h('span', { class: 'text-muted', style: { 'font-size': '11px', 'font-weight': '600' } }, `≈ ${fmtTok(ch.runnableTokens)}`)
                                      : null,
                                  ]),
                                  h('div', { class: 'cph-cr-asset-meta tabular' }, [
                                    ch.dailyReward > 0
                                      ? h('span', { class: 'cph-ratio-checkin-pill' }, `签到 +${fmtNum(Math.round(ch.dailyReward))}/天`)
                                      : null,
                                    ch.expiringRemain > 0 && ch.nearestExpiryAt
                                      ? h('span', { class: wt(['pill', ch.exp.urgent ? 'red' : 'amber']), style: { 'font-size': '10px', padding: '0 6px' } }, `临期 ${ch.exp.text}`)
                                      : null,
                                  ]),
                                  h('div', { class: 'cph-cr-asset-foot', onClick: (ev) => ev.stopPropagation() }, [
                                    h('span', { class: 'tabular' }, `${ch.enabledAccountCount}/${ch.accountCount} 号 · 今日 ${ch.todayReqs} 次`),
                                    h('div', { class: 'row', style: { gap: '4px', 'flex-wrap': 'nowrap' } }, [
                                      h('button', {
                                        type: 'button',
                                        class: 'cph-ratio-chip',
                                        disabled: Boolean(syncingChannelId.value),
                                        onClick: () => syncSingleChannel(ch.channelId, ch.name),
                                      }, isSyncing ? '同步中' : '同步'),
                                      h('button', {
                                        type: 'button',
                                        class: 'cph-ratio-chip accent',
                                        onClick: () => emit('open-channel', ch.channelId),
                                      }, '分舱'),
                                    ]),
                                  ]),
                                ]);
                              })
                            ),
                      ]),
                    ]),

                    // ─── ZONE 3: MULTI-SCALE 14-DAY TREND CHART ───
                    h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                      h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
                        h('div', null, [
                          h('div', { class: 'panel-title' }, '官方余额多量纲变化趋势 (近 14 天快照)'),
                          h('div', { class: 'panel-subtitle' }, `共 ${data.value.creditHistory?.totalPoints || 0} 次采样 · 已按「纯积分池」与「Token 1:1 池」隔离刻度，避免大额直扣压扁折线`),
                        ]),
                        h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                          h('div', { class: 'segmented' }, [
                            ['credits', '纯积分渠道'],
                            ['tokens', 'Token 1:1 池'],
                            ['single', creditChannelFilter.value ? `聚焦 ${creditChannelFilter.value}` : '单渠道聚焦'],
                          ].map(([sc, label]) => h('button', {
                            key: sc,
                            type: 'button',
                            class: wt(['seg-btn', { active: creditChartScale.value === sc }]),
                            onClick: () => { creditChartScale.value = sc; },
                          }, label))),
                          h('div', { class: 'cph-seg-sm' }, [
                            ['auto', '智能'],
                            ['timeline', '逐次'],
                            ['daily', '按日'],
                          ].map(([m, label]) => h('button', {
                            key: m,
                            type: 'button',
                            class: wt(['cph-seg-sm-btn', { active: creditChartMode.value === m }]),
                            onClick: () => { creditChartMode.value = m; },
                          }, label))),
                        ]),
                      ]),
                      h('div', { class: 'panel-body' }, [
                        (data.value.creditHistory?.totalPoints || 0) > 0
                          ? h('div', { ref: (el) => { creditChartEl.value = el; }, style: { height: '250px', width: '100%' } })
                          : h('div', { class: 'text-muted', style: { 'text-align': 'center', padding: '28px', 'font-size': '13px' } }, '暂无积分历史快照，点击右上角「同步全站积分」立即采集首组快照'),
                      ]),
                    ]),

                    // ─── ZONE 4: SEARCHABLE ACCOUNT QUOTA & PACKAGES TABLE ───
                    h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                      h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
                        h('div', null, [
                          h('div', { class: 'panel-title' }, `各账号实时配额、积分包与消耗明细 (${filteredAccountList.value.length} / ${rawAccountList.value.length})`),
                          h('div', { class: 'panel-subtitle' }, '点击账号直达所属分舱；支持展开多积分包到期清单与单号一键同步'),
                        ]),
                        h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                          h('select', {
                            class: 'select cph-select-inline',
                            value: creditChannelFilter.value,
                            onChange: (ev) => { creditChannelFilter.value = ev.target.value; },
                          }, [
                            h('option', { value: '' }, '全部专区'),
                            ...channels.value.map((ch) => h('option', { key: ch.channelId, value: ch.channelId }, ch.name)),
                          ]),
                          h('select', {
                            class: 'select cph-select-inline',
                            value: creditSort.value,
                            onChange: (ev) => { creditSort.value = ev.target.value; },
                          }, [
                            h('option', { value: 'remain-desc' }, '剩余从高到低'),
                            h('option', { value: 'runnable-desc' }, '等效可跑 Token 从高到低'),
                            h('option', { value: 'expiry-asc' }, '最快到期优先'),
                            h('option', { value: 'cost24h-desc' }, '24h 消耗从高到低'),
                            h('option', { value: 'req-desc' }, '累计请求从高到低'),
                          ]),
                        ]),
                      ]),
                      h('div', { class: 'cph-cr-filter-bar' }, [
                        h('div', { class: 'cph-cr-filter-left' }, [
                          ...[
                            ['all', `全部 (${fCnt.all})`],
                            ['expiring', `临期预警 (${fCnt.expiring})`],
                            ['low', `余额偏低 (${fCnt.low})`],
                            ['unsynced', `待同步 (${fCnt.unsynced})`],
                            ...(fCnt.authRisk > 0 ? [['auth_risk', `401 / 风控 (${fCnt.authRisk})`]] : []),
                            ...(fCnt.otherIssue > 0 ? [['other_issue', `代理 / 异常 (${fCnt.otherIssue})`]] : []),
                            ['disabled', `已停用 (${fCnt.disabled})`],
                            ...(fCnt.quarantined > 0 ? [['quarantined', `隔断池 (${fCnt.quarantined})`]] : []),
                          ].map(([id, lbl]) => h('button', {
                            key: id,
                            type: 'button',
                            class: wt(['cph-ratio-chip', { active: accountStatusFilter.value === id }]),
                            onClick: () => { accountStatusFilter.value = id; },
                          }, lbl)),
                        ]),
                        h('div', { class: 'cph-cr-filter-right' }, [
                          h('input', {
                            type: 'text',
                            class: 'input cph-cr-search',
                            placeholder: '搜账号名 / 渠道 / 401 / 风控原因...',
                            value: accountSearch.value,
                            onInput: (ev) => { accountSearch.value = ev.target.value; },
                          }),
                        ]),
                      ]),
                      quarantineData.value
                        ? h('div', {
                            style: {
                              display: 'flex',
                              'flex-wrap': 'wrap',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              gap: '8px',
                              margin: '0 16px 10px',
                              padding: '8px 12px',
                              border: '1px solid var(--border)',
                              'border-radius': '8px',
                              background: 'var(--surface-alt, #F8FAFC)',
                              'font-size': '12px',
                            },
                          }, [
                            h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                              h('strong', { style: { color: 'var(--ink)' } }, '风控 / 401 隔断池与异常账号监控'),
                              (!quarantineData.value.config?.enabled || quarantineData.value.config?.auth401Enabled === false)
                                ? h('span', { class: 'pill slate tabular' }, !quarantineData.value.config?.enabled ? '自动隔断已关闭' : '401 隔断已关闭')
                                : null,
                              (quarantineData.value.issueSummary?.riskBlocked || quarantineData.value.summary?.riskBlocked || 0) > 0
                                ? h('span', { class: 'pill red tabular' }, `风控封控 ${quarantineData.value.issueSummary?.riskBlocked || quarantineData.value.summary?.riskBlocked}`)
                                : null,
                              (quarantineData.value.issueSummary?.auth401 || quarantineData.value.summary?.auth401 || 0) > 0
                                ? h('span', { class: 'pill red tabular' }, `401 失效 ${quarantineData.value.issueSummary?.auth401 || quarantineData.value.summary?.auth401}`)
                                : null,
                              (quarantineData.value.issueSummary?.tokenRevoked || 0) > 0
                                ? h('span', { class: 'pill red tabular' }, `令牌吊销 ${quarantineData.value.issueSummary.tokenRevoked}`)
                                : null,
                              (quarantineData.value.issueSummary?.proxyBlocked || 0) > 0
                                ? h('span', { class: 'pill amber tabular' }, `代理阻断 ${quarantineData.value.issueSummary.proxyBlocked}`)
                                : null,
                              (quarantineData.value.issueSummary?.captchaRequired || 0) > 0
                                ? h('span', { class: 'pill amber tabular' }, `需验证码 ${quarantineData.value.issueSummary.captchaRequired}`)
                                : null,
                              (quarantineData.value.summary?.total || 0) > 0
                                ? h('span', { class: 'pill slate tabular' }, `隔断池 ${quarantineData.value.summary.total}`)
                                : null,
                              (quarantineData.value.summary?.pendingVerification || 0) > 0
                                ? h('span', { class: 'pill amber tabular', title: '历史停用纳管账号，尚未经过实测 401/吊销二次确认' }, `待复核 ${quarantineData.value.summary.pendingVerification}`)
                                : null,
                              (quarantineData.value.summary?.dueNow || 0) > 0
                                ? h('span', { class: 'pill blue tabular' }, `待试探 ${quarantineData.value.summary.dueNow}`)
                                : null,
                              (quarantineData.value.summary?.recoveredCount || 0) > 0
                                ? h('span', { class: 'pill green tabular' }, `已自动解封回池 ${quarantineData.value.summary.recoveredCount}`)
                                : null,
                            ]),
                            h('div', { class: 'row', style: { gap: '10px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                              h('label', { class: 'row', style: { cursor: 'pointer', gap: '5px', 'font-size': '12px', color: 'var(--ink)' }, title: '关闭后不再自动隔断 401 账号；开启后也必须经续期与实时探活二次确认才停用' }, [
                                h('input', {
                                  type: 'checkbox',
                                  disabled: savingQuarantineCfg.value || quarantineData.value.config?.enabled === false,
                                  checked: quarantineData.value.config?.enabled !== false && quarantineData.value.config?.auth401Enabled !== false,
                                  onChange: (ev) => updateQuarantineConfig(
                                    { auth401Enabled: ev.target.checked },
                                    ev.target.checked ? '已开启 401 自动隔断（需实测二次确认才停用）' : '已关闭 401 自动隔断',
                                  ),
                                }),
                                h('span', null, '401 自动隔断'),
                              ]),
                              h('label', { class: 'row', style: { cursor: 'pointer', gap: '5px', 'font-size': '12px', color: 'var(--muted)' }, title: '总开关：关闭后同时暂停风控自动隔断、401 自动隔断与定时试探' }, [
                                h('input', {
                                  type: 'checkbox',
                                  disabled: savingQuarantineCfg.value,
                                  checked: quarantineData.value.config?.enabled !== false,
                                  onChange: (ev) => updateQuarantineConfig(
                                    { enabled: ev.target.checked },
                                    ev.target.checked ? '已开启自动隔断总开关' : '已关闭自动隔断总开关',
                                  ),
                                }),
                                h('span', null, '自动隔断'),
                              ]),
                              h('span', { class: 'text-muted' }, '自动试探周期'),
                              h('select', {
                                class: 'select cph-select-inline',
                                style: { height: '26px', padding: '0 8px', 'font-size': '12px' },
                                disabled: savingQuarantineCfg.value,
                                value: String(quarantineData.value.config?.probeIntervalDays ?? 7),
                                onChange: (ev) => updateQuarantineInterval(ev.target.value),
                              }, [1, 3, 7, 14, 30].map((d) => h('option', { key: d, value: String(d) }, `每 ${d} 天`))),
                              (quarantineData.value.summary?.dueNow || 0) > 0
                                ? h('button', {
                                    type: 'button',
                                    class: 'cph-ratio-chip',
                                    disabled: probingQuarantine.value,
                                    onClick: () => probeQuarantineBatch(false),
                                  }, probingQuarantine.value ? '试探中...' : `试探到期 (${quarantineData.value.summary.dueNow})`)
                                : null,
                              (quarantineData.value.summary?.total || 0) > 0
                                ? h('button', {
                                    type: 'button',
                                    class: 'cph-ratio-chip accent',
                                    disabled: probingQuarantine.value,
                                    onClick: () => probeQuarantineBatch(true),
                                  }, probingQuarantine.value ? '试探中...' : '全部试探')
                                : null,
                            ]),
                          ])
                        : null,
                      h('div', { class: 'table-wrap' }, [
                        h('table', null, [
                          h('thead', null, [
                            h('tr', null, [
                              h('th', null, '专区 / 账号'),
                              h('th', null, '状态 / 套餐 / 积分包'),
                              h('th', null, '官方剩余 / 使用进度'),
                              showRunnableCol ? h('th', null, '等效可跑 Token') : null,
                              showExpiryCol ? h('th', null, '临期额度 / 倒计时') : null,
                              h('th', null, '请求 & 消耗 (24h / 累计)'),
                              h('th', { style: CPH_STICKY_OP_STYLE }, '同步 / 操作'),
                            ]),
                          ]),
                          h('tbody', null, filteredAccountList.value.length === 0
                            ? [h('tr', { key: 'acc-empty' }, [h('td', { colspan: accColspan, class: 'text-muted', style: { 'text-align': 'center', padding: '24px' } }, '当前筛选条件下暂无匹配账号')])]
                            : pagedAccounts.flatMap((acc) => {
                                const b = brand(acc.channelId);
                                const exp = expiryInfo(acc.nearestExpiryAt);
                                const hasPkgs = acc.packages.length > 0;
                                const isOpen = Boolean(expandedAccounts.value[acc.accountId]);
                                const progPct = (!acc.unlimited && acc.totalCredits > 0 && acc.remainCredits != null)
                                  ? Math.max(0, Math.min(100, (acc.remainCredits / acc.totalCredits) * 100))
                                  : null;
                                const progColor = progPct == null ? '#10B981' : (progPct <= 15 ? '#EF4444' : progPct <= 40 ? '#F59E0B' : '#10B981');
                                const rowList = [
                                  h('tr', { key: acc.accountId }, [
                                    h('td', null, [
                                      h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'nowrap' } }, [
                                        h('span', { class: 'pill', style: { background: b.bg, color: b.color, borderColor: b.border, 'font-size': '10.5px', 'flex-shrink': '0' } }, acc.channelId),
                                        h('button', { type: 'button', class: 'cph-link-btn', onClick: () => emit('open-channel', acc.channelId) }, acc.accountName),
                                      ]),
                                      (acc.diagnosis?.reason || acc.lastError)
                                        ? h('div', {
                                            class: acc.diagnosis?.severity === 'info' ? 'text-muted' : 'text-rose',
                                            style: { 'font-size': '10.5px', 'margin-top': '2px', 'max-width': '240px', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' },
                                            title: acc.diagnosis?.reason || acc.lastError,
                                          }, acc.diagnosis?.reason || acc.lastError)
                                        : null,
                                    ]),
                                    h('td', null, [
                                      h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'wrap' } }, [
                                        acc.diagnosis && acc.diagnosis.code !== 'healthy'
                                          ? h('span', {
                                              class: wt(['pill', diagPillClass(acc.diagnosis)]),
                                              title: `${acc.diagnosis.label}${acc.diagnosis.reason ? ` · ${acc.diagnosis.reason}` : ''}`,
                                            }, acc.diagnosis.label)
                                          : h('span', { class: wt(['pill', acc.enabled ? 'green' : 'slate']) }, acc.enabled ? '启用' : '手动停用'),
                                        !acc.enabled && (quarantineByAccId.value[acc.accountId] || acc.quarantine)
                                          ? (() => {
                                              const qe = quarantineByAccId.value[acc.accountId] || acc.quarantine;
                                              const qCat = qe.category === 'risk_blocked'
                                                ? '风控隔断'
                                                : (qe.confirmed ? '已确认 401 隔断' : '待复核 401 隔断');
                                              const qMethod = qe.confirmationMethod ? ` · 确认方式: ${qe.confirmationMethod}` : '';
                                              return h('span', {
                                                class: 'pill amber mono',
                                                style: { 'font-size': '10.5px' },
                                                title: `${qCat}${qMethod} · 已试探 ${qe.probeCount || 0} 次 · ${qe.reason || ''}`,
                                              }, `${qe.confirmed === false && qe.category !== 'risk_blocked' ? '待复核' : '隔断'} · 试探 ${fmtTime(qe.nextProbeAt)}`);
                                            })()
                                          : null,
                                        acc.planName ? h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, acc.planName) : null,
                                        hasPkgs
                                          ? h('button', {
                                              type: 'button',
                                              class: wt(['cph-cr-pkg-toggle', { open: isOpen }]),
                                              onClick: () => togglePackages(acc.accountId),
                                            }, `${acc.packages.length} 个包 ${isOpen ? '▴' : '▾'}`)
                                          : null,
                                      ]),
                                    ]),
                                    h('td', { class: 'tabular mono' }, [
                                      acc.quotaLines
                                        ? h('div', { style: { whiteSpace: 'pre-line', fontSize: '12px', lineHeight: '1.5', overflowWrap: 'anywhere' } }, acc.quotaLines)
                                        : acc.unlimited
                                        ? h('span', { class: 'pill green' }, '无限额')
                                        : acc.remainCredits != null
                                          ? h('div', null, [
                                              h('strong', { class: acc.isLow ? 'text-rose' : 'text-emerald' }, fmtCompactBalance(acc.remainCredits, acc.billingKind)),
                                              acc.usedCredits != null || acc.totalCredits != null
                                                ? h('div', { class: 'text-muted', style: { 'font-size': '10.5px' } },
                                                    (acc.usedCredits != null ? `用 ${fmtCompactBalance(acc.usedCredits, acc.billingKind)}` : '') +
                                                    (acc.usedCredits != null && acc.totalCredits != null ? ' / ' : '') +
                                                    (acc.totalCredits != null ? `总 ${fmtCompactBalance(acc.totalCredits, acc.billingKind)}` : '')
                                                  )
                                                : null,
                                              progPct != null
                                                ? h('div', { class: 'cph-cr-prog-track', title: `剩余 ${progPct.toFixed(1)}%` }, [
                                                    h('div', { class: 'cph-cr-prog-fill', style: { width: `${progPct}%`, background: progColor } }),
                                                  ])
                                                : null,
                                            ])
                                          : h('span', { class: 'text-muted' }, '待同步'),
                                    ]),
                                    showRunnableCol ? h('td', { class: 'tabular mono' }, [
                                      acc.estRunnableTokens === Infinity
                                        ? h('span', { class: 'pill green' }, '∞ 免费')
                                        : acc.estRunnableTokens != null
                                          ? h('strong', { class: 'text-accent' }, `≈ ${fmtTok(acc.estRunnableTokens)}`)
                                          : h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '待标定'),
                                    ]) : null,
                                    showExpiryCol ? h('td', { class: 'tabular' }, [
                                      acc.expiring24h > 0
                                        ? h('div', null, [h('span', { class: 'pill red', style: { 'font-size': '10.5px' } }, `24h 临期 ${fmtCompactBalance(acc.expiring24h, acc.billingKind)}`)])
                                        : acc.expiring7d > 0
                                          ? h('div', null, [h('span', { class: 'pill amber', style: { 'font-size': '10.5px' } }, `7d 临期 ${fmtCompactBalance(acc.expiring7d, acc.billingKind)}`)])
                                          : null,
                                      h('div', { class: exp.urgent ? 'text-rose' : 'text-muted', style: { 'font-size': '11.5px', 'margin-top': '2px' } }, exp.text),
                                    ]) : null,
                                    h('td', { class: 'tabular' }, [
                                      h('div', { style: { 'font-size': '12px' } }, `${acc.requests24h ?? 0} / ${acc.requests ?? 0} (${cphRateText(acc.successRate, acc.requests)})`),
                                      h('div', { class: 'text-muted mono', style: { 'font-size': '11px' } }, `耗 ${fmtCredits(acc.creditsCost24h)} / ${fmtCredits(acc.creditsCost)}`),
                                    ]),
                                    h('td', { style: CPH_STICKY_OP_STYLE }, [
                                      h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'nowrap', 'justify-content': 'space-between' } }, [
                                        h('div', { class: 'text-muted', style: { 'font-size': '10.5px', 'line-height': '1.35' } }, [
                                          h('div', null, `调 ${fmtTime(acc.lastUsedAt)}`),
                                          h('div', null, `刷 ${fmtTime(acc.quotaUpdatedAt)}`),
                                        ]),
                                        !acc.enabled && (quarantineByAccId.value[acc.accountId] || acc.quarantine || acc.diagnosis?.isAuthOrRisk)
                                          ? h('button', {
                                              type: 'button',
                                              class: 'cph-ratio-chip accent',
                                              disabled: Boolean(probingAccId.value || probingQuarantine.value),
                                              onClick: () => probeSingleQuarantined(acc),
                                            }, probingAccId.value === acc.accountId ? '试探中...' : '试探解封')
                                          : h('button', {
                                              type: 'button',
                                              class: 'cph-ratio-chip',
                                              disabled: Boolean(syncingAccountId.value),
                                              onClick: () => syncSingleAccount(acc),
                                            }, syncingAccountId.value === acc.accountId ? '...' : '同步'),
                                      ]),
                                    ]),
                                  ]),
                                ];

                                if (hasPkgs && isOpen) {
                                  rowList.push(h('tr', { key: `${acc.accountId}-pkgs`, class: 'cph-cr-pkg-subrow' }, [
                                    h('td', { colspan: accColspan }, [
                                      h('div', { class: 'cph-cr-pkg-grid' },
                                        acc.packages.map((pkg, pIdx) => {
                                          const windowInfo = quotaWindow(pkg);
                                          if (windowInfo) return h('div', { key: pIdx, class: 'cph-cr-pkg-item' }, [
                                            h('strong', null, `${windowInfo.label} · ${windowInfo.value}`),
                                            h('div', { class: 'text-muted' }, windowInfo.time),
                                          ]);
                                          const pExp = expiryInfo(pkg.expiresAt);
                                          const isUrgent = Boolean(pkg.expiresAt && Number(pkg.expiresAt) > Date.now() && Number(pkg.expiresAt) <= Date.now() + 7 * 86400_000);
                                          return h('div', { key: pIdx, class: wt(['cph-cr-pkg-item', { urgent: isUrgent }]) }, [
                                            h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px' } }, [
                                              h('strong', { style: { 'font-size': '12px', color: 'var(--ink)' } }, pkg.name),
                                              h('span', { class: wt(['pill', isUrgent ? 'red' : 'slate']), style: { 'font-size': '10px', padding: '0 6px' } }, pExp.text),
                                            ]),
                                            h('div', { class: 'mono tabular', style: { 'font-size': '12.5px', 'font-weight': '700', color: 'var(--emerald)' } },
                                              fmtCompactBalance(pkg.remain, acc.billingKind) +
                                              (pkg.total != null ? ` / 总 ${fmtCompactBalance(pkg.total, acc.billingKind)}` : '')
                                            ),
                                            pkg.expiresAt
                                              ? h('div', { class: 'text-muted mono', style: { 'font-size': '10.5px' } }, `到期：${fmtTime(pkg.expiresAt)}`)
                                              : null,
                                          ]);
                                        })
                                      ),
                                    ]),
                                  ]));
                                }
                                return rowList;
                              })),
                        ]),
                      ]),
                      cphPager(h, { page: accPage, total: accTotal, pageSize: 50, onPage: (p) => { accountPage.value = p; } }),
                    ]),

                    // ─── ZONE 5: MODEL & API KEY ATTRIBUTION TABLES (FIXED DATA MAPPING!) ───
                    h('div', { class: 'cph-credits-two-col' }, [
                      h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                        h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
                          h('div', null, [
                            h('div', { class: 'panel-title' }, `按模型倍率与消耗排行 (${filteredModelList.value.length})`),
                            h('div', { class: 'panel-subtitle' }, '展示各模型倍率、Token 缓存构成与预估积分占比'),
                          ]),
                          h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                            h('input', {
                              type: 'text',
                              class: 'input',
                              style: { width: '130px', height: '28px', 'font-size': '12px' },
                              placeholder: '搜模型...',
                              value: modelSearch.value,
                              onInput: (ev) => { modelSearch.value = ev.target.value; },
                            }),
                            h('div', { class: 'cph-seg-sm' }, [
                              ['credits', '积分'],
                              ['tokens', 'Tokens'],
                              ['requests', '请求'],
                            ].map(([s, l]) => h('button', {
                              key: s,
                              type: 'button',
                              class: wt(['cph-seg-sm-btn', { active: modelSort.value === s }]),
                              onClick: () => { modelSort.value = s; },
                            }, l))),
                          ]),
                        ]),
                        h('div', { class: 'table-wrap' }, [
                          h('table', null, [
                            h('thead', null, [h('tr', null, [
                              h('th', null, '模型 / 渠道'),
                              h('th', null, '倍率'),
                              h('th', null, '请求'),
                              h('th', null, '净入 / 缓存 / 出'),
                              h('th', null, '预估积分'),
                            ])]),
                            h('tbody', null, filteredModelList.value.length === 0
                              ? [h('tr', { key: 'm-empty' }, [h('td', { colspan: '5', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '暂无模型调用记录')])]
                              : filteredModelList.value.slice(0, modelLimit.value).map((m) => {
                                  const br = brand(m.channelId);
                                  const metricVal = modelSort.value === 'tokens' ? Number(m.totalTokens || 0) : modelSort.value === 'requests' ? Number(m.requests || 0) : Number(m.creditsCost || 0);
                                  const shareW = Math.max(4, Math.min(100, (metricVal / modelMaxMetric.value) * 100));
                                  return h('tr', { key: `${m.channelId}::${m.model}` }, [
                                    h('td', null, [
                                      h('div', { class: 'mono', style: { 'font-weight': '600', 'font-size': '12px' } }, m.model),
                                      h('span', { class: 'pill', style: { background: br.bg, color: br.color, borderColor: br.border, 'font-size': '10px', padding: '0 5px', 'margin-top': '2px' } }, m.channelId),
                                    ]),
                                    h('td', null, m.creditsTag ? h('span', { class: 'pill blue', style: { 'font-size': '10.5px' } }, m.creditsTag) : h('span', { class: 'text-muted' }, '—')),
                                    h('td', { class: 'tabular', style: { 'font-size': '12px' } }, `${m.requests} (${cphRateText(m.successRate, m.requests)})`),
                                    h('td', { class: 'tabular mono', style: { 'font-size': '11px' } }, [
                                      h('div', null, `${fmtTok(m.uncachedInputTokens)} / ${fmtTok(m.cachedTokens)} / ${fmtTok(m.outputTokens)}`),
                                      m.cacheHitRate > 0 ? h('div', { class: 'text-emerald', style: { 'font-size': '10px' } }, `缓存 ${pct(m.cacheHitRate)}`) : null,
                                    ]),
                                    h('td', { class: 'tabular mono' }, [
                                      h('strong', null, fmtCredits(m.creditsCost)),
                                      h('div', { class: 'cph-cr-share-track' }, [
                                        h('div', { class: 'cph-cr-share-fill', style: { width: `${shareW}%`, background: br.color || 'var(--accent)' } }),
                                      ]),
                                    ]),
                                  ]);
                                })),
                          ]),
                        ]),
                        filteredModelList.value.length > modelLimit.value
                          ? h('div', { style: { padding: '10px 2px 2px', 'text-align': 'center' } }, [
                              h('button', { type: 'button', class: 'btn sm', onClick: () => { modelLimit.value += 50; } }, `显示更多（已显示 ${modelLimit.value} / ${filteredModelList.value.length}）`),
                            ])
                          : null,
                      ]),

                      h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                        h('div', { class: 'panel-header' }, [
                          h('div', null, [
                            h('div', { class: 'panel-title' }, `按 API Key 积分与 Token 归因 (${rawApiKeyList.value.length})`),
                            h('div', { class: 'panel-subtitle' }, '各分发密钥的消耗分摊、粘性命中与缓存省流效率审计'),
                          ]),
                        ]),
                        h('div', { class: 'table-wrap' }, [
                          h('table', null, [
                            h('thead', null, [h('tr', null, [
                              h('th', null, 'API Key 名称'),
                              h('th', null, '请求 (粘性)'),
                              h('th', null, '缓存命中'),
                              h('th', null, '累计 Tokens'),
                              h('th', null, '预估积分'),
                            ])]),
                            h('tbody', null, rawApiKeyList.value.length === 0
                              ? [h('tr', { key: 'ak-empty' }, [h('td', { colspan: '5', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '暂无 API Key 调用统计')])]
                              : rawApiKeyList.value.slice(0, apiKeyLimit.value).map((ak) => {
                                  const tokW = Math.max(4, Math.min(100, (Number(ak.totalTokens || 0) / apiKeyMaxTokens.value) * 100));
                                  return h('tr', { key: ak.keyName }, [
                                    h('td', null, [
                                      h('strong', null, ak.keyName),
                                      ak.lastUsedAt ? h('div', { class: 'text-muted', style: { 'font-size': '10.5px' } }, fmtTime(ak.lastUsedAt)) : null,
                                    ]),
                                    h('td', { class: 'tabular' }, [
                                      h('div', null, `${ak.requests}`),
                                      h('div', { class: 'text-muted', style: { 'font-size': '10.5px' } }, `粘 ${ak.stickyHits} (${pct(ak.stickyHitRate)})`),
                                    ]),
                                    h('td', { class: 'tabular' }, [
                                      h('span', { class: wt(['pill', Number(ak.cacheHitRate || 0) >= 0.7 ? 'green' : 'blue']) }, pct(ak.cacheHitRate)),
                                    ]),
                                    h('td', { class: 'tabular mono' }, [
                                      h('div', null, fmtTok(ak.totalTokens)),
                                      h('div', { class: 'cph-cr-share-track' }, [
                                        h('div', { class: 'cph-cr-share-fill', style: { width: `${tokW}%` } }),
                                      ]),
                                    ]),
                                    h('td', { class: 'tabular mono' }, [h('strong', null, fmtCredits(ak.creditsCost))]),
                                  ]);
                                })),
                          ]),
                        ]),
                        rawApiKeyList.value.length > apiKeyLimit.value
                          ? h('div', { style: { padding: '10px 2px 2px', 'text-align': 'center' } }, [
                              h('button', { type: 'button', class: 'btn sm', onClick: () => { apiKeyLimit.value += 50; } }, `显示更多（已显示 ${apiKeyLimit.value} / ${rawApiKeyList.value.length}）`),
                            ])
                          : null,
                      ]),
                    ]),
                  ]),
          ]),
        ]);
      };
    },
  });
}

export function create_SettingsCacheStickyPanel() {
  const R = globalThis.__CPH_RUNTIME__;
  const {
    defineComponent,
    ref,
    computed,
    onMounted,
    onUnmounted,
    nextTick,
    createVNode: h,
    normalizeClass: wt,
  } = R.vue;

  return defineComponent({
    name: 'SettingsCacheStickyPanel',
    emits: ['notify', 'open-pod'],
    setup(_props, { emit }) {
      const ovData = ref(null);
      const learnedCtx = ref([]);
      const loading = ref(true);
      const nowTick = ref(Date.now());
      const showModelTable = ref(false);
      const cacheChartEl = ref(null);
      let cacheChart = null;
      let secTimer = null;

      const fmtNum = (n) => (n == null ? '—' : R.formatNumber(n));
      const fmtTok = (n) => cphFmtTokSmart(n);
      const pct = (v) => `${(Math.max(0, Math.min(1, Number(v || 0))) * 100).toFixed(1)}%`;
      const fmtCtx = (tok) => {
        const n = Number(tok || 0);
        if (n <= 0) return '—';
        if (n >= 990000 && n <= 1060000) return '1M';
        if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
        return `${Math.round(n / 1000)}K`;
      };

      const ov = computed(() => ovData.value?.overview || {});
      const cacheStats = computed(() => ovData.value?.cacheStats || { size: 0, hits: 0, misses: 0, stores: 0, hitRate: 0 });
      const stickyList = computed(() => Array.isArray(ovData.value?.stickySessions) ? ovData.value.stickySessions : []);
      const modelList = computed(() => Array.isArray(ovData.value?.modelBreakdown) ? ovData.value.modelBreakdown : []);

      function disposeChart() {
        if (cacheChart) {
          try { cacheChart.dispose(); } catch {}
          cacheChart = null;
        }
      }
      function resizeChart() {
        try { cacheChart?.resize(); } catch {}
      }

      function renderChart() {
        disposeChart();
        if (!cacheChartEl.value || !ovData.value) return;
        const h24 = Array.isArray(ovData.value.hourly24) ? ovData.value.hourly24 : [];
        if (!h24.length) return;
        cacheChart = R.echartsInit(cacheChartEl.value);
        cacheChart.setOption({
          backgroundColor: 'transparent',
          tooltip: {
            trigger: 'axis',
            backgroundColor: '#FFFFFF',
            borderColor: '#E2E8F0',
            borderWidth: 1,
            textStyle: { color: '#0F172A', fontSize: 12 },
          },
          legend: { textStyle: { color: '#475569', fontSize: 12 }, top: 2 },
          grid: { left: 52, right: 48, top: 44, bottom: 26 },
          xAxis: {
            type: 'category',
            data: h24.map((m) => String(m.hour || '').slice(11, 16) || m.hour),
            axisLine: { lineStyle: { color: '#E2E8F0' } },
            axisLabel: { color: '#64748B', fontSize: 11 },
          },
          yAxis: [
            {
              type: 'value',
              name: 'Tokens',
              axisLabel: { color: '#64748B', fontSize: 11, formatter: cphFmtAxis },
              splitLine: { lineStyle: { color: '#EEF2F6', type: 'dashed' } },
            },
            {
              type: 'value',
              name: '粘性 %',
              min: 0,
              max: 100,
              axisLabel: { color: '#64748B', fontSize: 11, formatter: '{value}%' },
              splitLine: { show: false },
            },
          ],
          series: [
            {
              name: '缓存节省 Tokens',
              type: 'bar',
              stack: 'cache',
              itemStyle: { color: '#10B981', borderRadius: [0, 0, 0, 0] },
              data: h24.map((m) => m.cachedTokens || 0),
            },
            {
              name: '未缓存输入 Tokens',
              type: 'bar',
              stack: 'cache',
              itemStyle: { color: '#6366F1', borderRadius: [3, 3, 0, 0] },
              data: h24.map((m) => m.uncachedInputTokens || 0),
            },
            {
              name: '粘性命中率',
              type: 'line',
              yAxisIndex: 1,
              smooth: true,
              symbolSize: 5,
              itemStyle: { color: '#F59E0B' },
              lineStyle: { width: 2 },
              data: h24.map((m) => Math.round((m.stickyHitRate || 0) * 100)),
            },
          ],
        });
      }

      async function loadRuntime() {
        loading.value = true;
        try {
          const [ovRes, rtRes] = await Promise.all([
            R.apiFetch('/api/global/overview?limit=1'),
            R.apiFetch('/api/global-router/routes').catch(() => null),
          ]);
          ovData.value = ovRes;
          learnedCtx.value = Array.isArray(rtRes?.learnedContextLimits) ? rtRes.learnedContextLimits : [];
          await nextTick();
          renderChart();
        } catch (err) {
          emit('notify', err?.message || '加载缓存与粘性运行态失败', 'error');
        } finally {
          loading.value = false;
        }
      }

      async function clearResponseCache() {
        if (!cphConfirmDanger('确定清空全部网关响应缓存吗？')) return;
        try {
          const res = await R.apiFetch('/api/global/cache', { method: 'DELETE' });
          emit('notify', `已清空 ${res.cleared || 0} 条网关响应缓存`);
          await loadRuntime();
        } catch (err) {
          emit('notify', err?.message || '清空响应缓存失败', 'error');
        }
      }

      async function clearAllSticky() {
        if (!cphConfirmDanger('确定清空全部活跃粘性会话吗？进行中的会话将重新选号。')) return;
        try {
          const res = await R.apiFetch('/api/global-router/sticky', { method: 'DELETE' });
          emit('notify', `已清空 ${res.cleared || 0} 条活跃粘性会话`);
          await loadRuntime();
        } catch (err) {
          emit('notify', err?.message || '清空粘性会话失败', 'error');
        }
      }

      async function evictSticky(stickyKey) {
        try {
          await R.apiFetch(`/api/global-router/sticky/${encodeURIComponent(stickyKey)}`, { method: 'DELETE' });
          emit('notify', '已驱逐该条粘性会话');
          await loadRuntime();
        } catch (err) {
          emit('notify', err?.message || '驱逐失败', 'error');
        }
      }

      onMounted(() => {
        window.addEventListener('resize', resizeChart);
        secTimer = setInterval(() => { nowTick.value = Date.now(); }, 1000);
        loadRuntime();
      });
      onUnmounted(() => {
        window.removeEventListener('resize', resizeChart);
        if (secTimer) clearInterval(secTimer);
        disposeChart();
      });

      return () => (!ovData.value && loading.value)
        ? cphSkeleton(h, '正在加载缓存与粘性运行态…', 5)
        : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
        h('div', { class: 'kpi-grid' }, [
          h('div', { class: 'kpi-card' }, [
            h('div', { class: 'kpi-label' }, 'Prompt Cache Token 命中率'),
            h('div', { class: 'kpi-value text-emerald tabular' }, ov.value.totalInputTokens > 0 ? pct(ov.value.cacheHitRate) : '—'),
            h('div', { class: 'text-muted tabular', style: { 'font-size': '11px', 'margin-top': '4px' } }, `已省 ${fmtTok(ov.value.totalCachedTokens)} / ${fmtTok(ov.value.totalInputTokens)}`),
          ]),
          h('div', { class: 'kpi-card' }, [
            h('div', { class: 'kpi-label' }, '请求级缓存命中占比'),
            h('div', { class: 'kpi-value text-accent tabular' }, ov.value.successRequests > 0 ? pct(ov.value.cacheRequestHitRate) : '—'),
            h('div', { class: 'text-muted tabular', style: { 'font-size': '11px', 'margin-top': '4px' } }, `${ov.value.cachedRequests ?? 0} / ${ov.value.successRequests ?? 0} 次成功请求命中`),
          ]),
          h('div', { class: 'kpi-card' }, [
            h('div', { class: 'kpi-label' }, '会话粘性路由命中率'),
            h('div', { class: 'kpi-value tabular' }, ov.value.totalRequests > 0 ? pct(ov.value.stickyHitRate) : '—'),
            h('div', { class: 'text-muted tabular', style: { 'font-size': '11px', 'margin-top': '4px' } }, `${ov.value.stickyHits ?? 0} / ${ov.value.totalRequests ?? 0} 次固定同号`),
          ]),
          h('div', { class: 'kpi-card' }, [
            h('div', { class: 'kpi-label' }, '活跃粘性 / 响应缓存'),
            h('div', { class: 'kpi-value tabular' }, `${stickyList.value.length} 粘性 · ${cacheStats.value.size} 缓`),
            h('div', { class: 'text-muted tabular', style: { 'font-size': '11px', 'margin-top': '4px' } }, `缓存命中 ${cacheStats.value.hits} 次 (${pct(cacheStats.value.hitRate)})`),
          ]),
        ]),

        h('section', { class: 'cph-policy-strip' }, [
          h('div', { class: 'cph-policy-left' }, [
            h('span', { class: 'pill green' }, `活跃粘性会话：${stickyList.value.length}`),
            h('span', { class: wt(['pill', cacheStats.value.size > 0 ? 'blue' : '']) }, `精确响应缓存：${cacheStats.value.size} 条 · 命中 ${cacheStats.value.hits} 次`),
            h('span', { class: 'pill purple' }, '上下文分层粘性：已启用 (短轮回落免费)'),
          ]),
          h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
            h('button', { type: 'button', class: 'btn sm', disabled: !cacheStats.value.size, onClick: clearResponseCache }, '清空响应缓存'),
            h('button', { type: 'button', class: 'btn danger sm', disabled: !stickyList.value.length, onClick: clearAllSticky }, '清空全部粘性'),
            h('button', { type: 'button', class: 'btn sm', disabled: loading.value, onClick: loadRuntime }, loading.value ? '刷新中...' : '刷新运行态'),
          ]),
        ]),

        h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
          h('div', { class: 'panel-header' }, [
            h('div', null, [
              h('div', { class: 'panel-title' }, '上下文窗口感知调度与动态上限自学习'),
              h('div', { class: 'panel-subtitle' }, '免费短上下文（如 300K）与长上下文（如 1M）同模型混编时：短轮优先消耗免费额度；超长自动跳过并走独立长上下文粘性（:ctx=long）；缩短或 /compact 后自动切回免费顺位；兼容 [1m]/[200k] 后缀。'),
            ]),
            h('span', { class: 'pill green' }, `已学习覆盖 ${learnedCtx.value.length} 项`),
          ]),
          h('div', { class: 'panel-body' }, [
            learnedCtx.value.length === 0
              ? h('div', { class: 'cph-ctx-learned-bar' }, [
                  h('span', { class: 'pill blue' }, '目录驱动运行中'),
                  h('span', { class: 'text-muted', style: { 'font-size': '12px' } }, '当前均按模型目录 maxInputTokens 或路由自定义上限直接预判分流；当遇到未标注上限的上游返回 context_length_exceeded 时，网关将自动学习并记录 6 小时（不触发账号冷却）。'),
                ])
              : h('div', { class: 'cph-ctx-learned-bar' }, learnedCtx.value.map((item) => h('span', { key: `${item.channelId}::${item.upstreamModel}`, class: 'cph-ctx-learned-chip' }, [
                  h('strong', null, item.channelId),
                  h('span', { class: 'mono text-muted' }, item.upstreamModel),
                  h('span', { class: 'cph-ctx-badge is-short' }, fmtCtx(item.maxInputTokens)),
                  h('span', { class: 'text-muted', style: { 'font-size': '10.5px' } }, `余 ${Math.max(1, Math.round((item.ttlMs || 0) / 60000))}m`),
                ]))),
          ]),
        ]),

        h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
          h('div', { class: 'panel-header' }, [
            h('div', null, [
              h('div', { class: 'panel-title' }, '24 小时缓存节省 Token 分布与粘性命中率'),
              h('div', { class: 'panel-subtitle' }, '绿色为缓存节省量，紫色为未缓存实付输入，橙线为小时粘性亲和率'),
            ]),
          ]),
          h('div', { class: 'panel-body' }, [
            h('div', { ref: (el) => { cacheChartEl.value = el; }, style: { height: '220px', width: '100%' } }),
          ]),
        ]),

        h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
          h('div', { class: 'panel-header' }, [
            h('div', null, [
              h('div', { class: 'panel-title' }, `当前活跃粘性会话绑定 (${stickyList.value.length})`),
              h('div', { class: 'panel-subtitle' }, '展示内存中实时会话-账号亲和映射（含长上下文独立分层键）；支持单条驱逐'),
            ]),
          ]),
          h('div', { class: 'table-wrap' }, [
            h('table', null, [
              h('thead', null, [h('tr', null, [
                h('th', null, '会话键 (Scope::Session)'),
                h('th', null, '绑定专区 / 账号'),
                h('th', null, '上游模型'),
                h('th', null, '并发 / 余量'),
                h('th', null, '剩余有效'),
                h('th', { style: { width: '76px' } }, '操作'),
              ])]),
              h('tbody', null, stickyList.value.length === 0
                ? [h('tr', null, [h('td', { colspan: '6', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '当前无活跃粘性会话')])]
                : stickyList.value.map((s) => {
                    const isLongTier = String(s.stickyKey || '').includes(':ctx=long');
                    return h('tr', { key: s.stickyKey }, [
                      h('td', { class: 'mono', style: { 'font-size': '11.5px', 'max-width': '260px', overflow: 'hidden', 'text-overflow': 'ellipsis' }, title: s.stickyKey }, [
                        isLongTier ? h('span', { class: 'cph-ctx-badge is-long', style: { 'margin-right': '5px' } }, '长窗分层') : null,
                        s.stickyKey,
                      ]),
                      h('td', null, [
                        h('button', { type: 'button', class: 'cph-link-btn', onClick: () => emit('open-pod', s.channelId) }, `${s.channelName || s.channelId} · ${s.accountName || s.accountId}`),
                      ]),
                      h('td', { class: 'mono', style: { 'font-size': '11.5px' } }, s.upstreamModel),
                      h('td', { class: 'tabular', style: { 'font-size': '12px' } }, `${s.inFlight ?? 0}/${s.maxConcurrency ?? '—'}${s.remainCredits != null ? ` · 余 ${fmtNum(s.remainCredits)}` : ''}`),
                      h('td', { class: 'tabular mono' }, `${Math.max(1, Math.round((s.expiresAt - nowTick.value) / 1000))}s`),
                      h('td', null, [
                        h('button', { type: 'button', class: 'btn sm danger', onClick: () => evictSticky(s.stickyKey) }, '驱逐'),
                      ]),
                    ]);
                  })),
            ]),
          ]),
        ]),

        h('div', { class: 'cph-fold' }, [
          h('button', { type: 'button', class: 'cph-fold-btn', onClick: () => { showModelTable.value = !showModelTable.value; } }, [
            h('span', null, `${showModelTable.value ? '▾ 收起' : '▸ 展开'}各模型 Prompt Cache 与粘性命中明细 (${modelList.value.length})`),
            h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, '模型缓存效率对比'),
          ]),
          showModelTable.value ? h('div', { class: 'cph-fold-body' }, [
            h('div', { class: 'table-wrap' }, [
              h('table', null, [
                h('thead', null, [h('tr', null, [
                  h('th', null, '模型 / 渠道'),
                  h('th', null, '总输入 Tokens'),
                  h('th', null, '缓存命中 Tokens'),
                  h('th', null, '缓存命中率'),
                  h('th', null, '粘性命中 (比例)'),
                ])]),
                h('tbody', null, modelList.value.map((m) => h('tr', { key: `sc-${m.channelId}::${m.model}` }, [
                  h('td', null, [
                    h('strong', { class: 'mono', style: { 'font-size': '12px' } }, m.model),
                    h('span', { class: 'text-muted', style: { 'margin-left': '6px', 'font-size': '11px' } }, m.channelId),
                  ]),
                  h('td', { class: 'tabular mono' }, fmtTok(m.inputTokens)),
                  h('td', { class: 'tabular mono text-emerald' }, fmtTok(m.cachedTokens)),
                  h('td', { class: 'tabular' }, [h('strong', null, pct(m.cacheHitRate))]),
                  h('td', { class: 'tabular' }, `${m.stickyHits} / ${m.requests} (${pct(m.stickyHitRate)})`),
                ]))),
              ]),
            ]),
          ]) : null,
        ]),
      ]);
    },
  });
}


export function create_SettingsUpdatePanel() {
  const R = globalThis.__CPH_RUNTIME__;
  const { defineComponent, ref, computed, onMounted, onUnmounted, createVNode: h, normalizeClass: wt } = R.vue;

  function fmtTimeBj(ts) {
    if (!ts) return '尚未检测';
    const num = typeof ts === 'string' && Number.isNaN(Number(ts)) ? Date.parse(ts) : Number(ts);
    if (!Number.isFinite(num) || num <= 0) return String(ts);
    const d = new Date(num + 8 * 3600_000);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  }
  function fmtRelTime(ts) {
    if (!ts) return '';
    const num = typeof ts === 'string' && Number.isNaN(Number(ts)) ? Date.parse(ts) : Number(ts);
    if (!Number.isFinite(num) || num <= 0) return '';
    const diff = Math.max(0, Math.floor((Date.now() - num) / 1000));
    if (diff < 60) return '刚刚';
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
    return `${Math.floor(diff / 86400)} 天前`;
  }
  function fmtTimeSecBj(ts) {
    if (!ts) return '';
    const d = new Date(Number(ts) + 8 * 3600_000);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  }
  function fmtUptime(sec) {
    const s = Math.max(0, Math.floor(Number(sec || 0)));
    const d = Math.floor(s / 86400);
    const hr = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}天 ${hr}小时`;
    if (hr > 0) return `${hr}小时 ${m}分`;
    return `${m}分 ${s % 60}秒`;
  }
  function fmtBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '—';
    if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / 1024).toFixed(1)} KB`;
  }
  function fmtAutoInterval(mins) {
    const m = Number(mins || 0);
    if (m <= 0) return '仅手动检测';
    if (m < 60) return `每 ${m} 分钟巡检`;
    return `每 ${Math.round(m / 60)} 小时巡检`;
  }

  const STEP_LABELS = {
    backup: '热备',
    fetch: '拉取',
    apply: '应用',
    deps: '依赖',
    verify: '自检',
    live: '热生效',
    drain: '排空',
    watchdog: '看门狗',
    restart: '重启',
    health: '探活',
    reset: '切换',
    rollback: '回滚',
    auto_rollback: '自动回滚',
    error: '异常',
  };
  const CAT_META = {
    all: { label: '全部变更', cls: '' },
    frontend: { label: '前端界面', cls: 'green' },
    backend: { label: '后端核心', cls: 'blue' },
    channel: { label: '渠道适配', cls: 'purple' },
    deps: { label: '依赖脚本', cls: 'amber' },
    docs: { label: '文档测试', cls: '' },
  };
  function stepLabel(name) {
    return STEP_LABELS[name] || String(name || '');
  }
  function reloadWithFreshAssets() {
    if (typeof window === 'undefined') return;
    try {
      const u = new URL(window.location.href);
      u.searchParams.set('_upd', String(Date.now()));
      window.location.replace(u.toString());
    } catch {
      window.location.reload();
    }
  }
  function updateModeMeta(mode) {
    if (mode === 'frontend-only') {
      return { label: '真热更新 · 零重启', cls: 'green', btn: '一键免重启热更新', hint: '本次仅涉及前端页面或文档文件，直接落盘即刻生效，不中断任何在途对话流。' };
    }
    if (mode === 'full-deps') {
      return { label: '含依赖更新 · 自动重启', cls: 'amber', btn: '安装依赖并平滑热更新', hint: '涉及 package.json 依赖变更：SQLite 热备 → 拉取代码 → npm ci → 独立启动自检 → 排空在途流 → PM2 平滑重启（异常自动回滚代码与依赖）。' };
    }
    if (mode === 'backend-hot-restart') {
      return { label: '平滑热更新 · 自动排空重启', cls: 'blue', btn: '一键平滑热更新', hint: '涉及后端逻辑：SQLite 热备 → 拉取代码 → 独立内存启动自检 → 排空在途流 → 看门狗重启并 30s 探活（启动失败自动回滚）。' };
    }
    return { label: '已是最新版本', cls: 'green', btn: '当前已是最新', hint: '本地代码与 GitHub 目标分支保持完全一致。' };
  }

  function computePipelineStages(job) {
    const steps = Array.isArray(job?.steps) ? job.steps : [];
    const byName = new Map();
    for (const s of steps) byName.set(s.name, s.status);
    const isFrontendOnly = job?.updateMode === 'frontend-only';
    const isRollback = job?.action === 'rollback';
    const isFailed = job?.status === 'failed' || job?.status === 'rolled_back';
    const isDone = job?.status === 'succeeded';

    const stageDefs = isRollback
      ? [
          { id: 's1', title: 'SQLite 热备', keys: ['backup'] },
          { id: 's2', title: '回滚代码', keys: ['reset', 'deps'] },
          { id: 's3', title: '排空在途流', keys: ['drain'] },
          { id: 's4', title: '平滑重启', keys: ['watchdog', 'restart'] },
          { id: 's5', title: '探活恢复', keys: ['health'] },
        ]
      : isFrontendOnly
        ? [
            { id: 's1', title: 'SQLite 热备', keys: ['backup'] },
            { id: 's2', title: '拉取代码', keys: ['fetch'] },
            { id: 's3', title: '切换文件', keys: ['apply'] },
            { id: 's4', title: '语法自检', keys: ['verify'] },
            { id: 's5', title: '零重启生效', keys: ['live'] },
          ]
        : [
            { id: 's1', title: 'SQLite 热备', keys: ['backup'] },
            { id: 's2', title: '拉取与应用', keys: ['fetch', 'apply', 'deps'] },
            { id: 's3', title: '校验与自检', keys: ['verify'] },
            { id: 's4', title: '排空与重启', keys: ['drain', 'watchdog', 'restart'] },
            { id: 's5', title: '探活上线', keys: ['health', 'live'] },
          ];

    let doneCount = 0;
    const out = stageDefs.map((def, idx) => {
      const states = def.keys.map((k) => byName.get(k)).filter(Boolean);
      let state = 'pending';
      if (states.includes('error')) state = 'error';
      else if (states.includes('running')) state = 'active';
      else if (states.length > 0 && states.every((st) => st === 'ok')) state = 'done';
      else if (isDone) state = 'done';
      else if (isFailed && byName.has('error') && idx > 0 && states.length === 0) state = 'pending';
      if (state === 'done') doneCount++;
      return { ...def, idx: idx + 1, state };
    });
    const pct = isDone ? 100 : Math.min(96, Math.round(((doneCount + (out.some((s) => s.state === 'active') ? 0.5 : 0)) / out.length) * 100));
    return { stages: out, pct };
  }

  function renderEmblemSvg(kind) {
    if (kind === 'ok') {
      return h('svg', { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, [
        h('path', { d: 'M20 6 9 17l-5-5' }),
      ]);
    }
    if (kind === 'update') {
      return h('svg', { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, [
        h('path', { d: 'M12 19V5' }),
        h('path', { d: 'm5 12 7-7 7 7' }),
      ]);
    }
    if (kind === 'warn') {
      return h('svg', { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, [
        h('path', { d: 'M12 9v4' }),
        h('path', { d: 'M12 17h.01' }),
        h('path', { d: 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' }),
      ]);
    }
    return h('span', { class: 'cph-spinner', style: { width: '20px', height: '20px', 'border-width': '2.5px' } });
  }

  return defineComponent({
    name: 'SettingsUpdatePanel',
    emits: ['notify'],
    setup(_props, { emit }) {
      const updStatus = ref(null);
      const updCheck = ref(null);
      const updPreflight = ref(null);
      const updProxies = ref([]);
      const updSnapshots = ref([]);
      const loadingUpd = ref(true);
      const checkingUpd = ref(false);
      const runningPreflight = ref(false);
      const applyingUpd = ref(false);
      const savingUpdCfg = ref(false);
      const creatingSnap = ref(false);
      const forceResetDiverged = ref(false);
      const fileCatFilter = ref('all');
      const consoleTab = ref('steps'); // 'steps' | 'watchdog'
      const showConsolePanel = ref(false);
      const watchdogLog = ref({ log: '', updatedAt: null, loading: false });
      const historyTab = ref('commits'); // 'commits' | 'history' | 'backups'
      const confirmModal = ref(null);
      const reconnectCount = ref(0);
      const updForm = ref({
        repo: 'ooks37/channel-proxy-hub',
        branch: 'main',
        remote: 'github',
        proxyId: '',
        autoDrainSec: 15,
        runSmokeTest: true,
        autoCheckIntervalMin: 360,
        autoInstall: true,
        notifyWebhook: true,
      });
      let pollTimer = null;
      let lastNotifiedJobKey = '';
      const formDirty = ref(false);

      const updLocal = computed(() => updStatus.value?.local || {});
      const updConfig = computed(() => updStatus.value?.config || updForm.value);
      const updJob = computed(() => updStatus.value?.activeJob || updStatus.value?.lastJob || null);
      const updHistory = computed(() => Array.isArray(updStatus.value?.history) ? updStatus.value.history : []);
      const recentCommits = computed(() => Array.isArray(updStatus.value?.recentCommits) ? updStatus.value.recentCommits : []);
      const isJobBusy = computed(() => {
        const st = updJob.value?.status;
        return st === 'running' || st === 'restarting';
      });
      const modeInfo = computed(() => updateModeMeta(updCheck.value?.updateMode || 'up-to-date'));
      const webBundleDrift = computed(() => {
        const srv = String(updStatus.value?.webBundleVersion || '').trim();
        const cur = typeof globalThis !== 'undefined' ? String(globalThis.__CPH_BUNDLE_VER__ || '').trim() : '';
        return Boolean(srv && cur && srv !== cur);
      });
      const rollbackCandidate = computed(() => {
        const curSha = updLocal.value?.commitSha || '';
        for (const hItem of updHistory.value) {
          if (hItem?.fromSha && hItem.fromSha !== curSha) {
            return { sha: hItem.fromSha, shortSha: hItem.fromShortSha || hItem.fromSha.slice(0, 7) };
          }
        }
        return null;
      });
      const activeProxyName = computed(() => {
        const pid = updConfig.value?.proxyId;
        if (!pid) return updStatus.value?.transportLabel || 'SSH / 直连';
        const px = updProxies.value.find((p) => p.id === pid);
        return px ? `代理：${px.label || px.host}` : `代理 (${pid.slice(0, 8)})`;
      });
      const heroState = computed(() => {
        if (isJobBusy.value) {
          return {
            accent: 'var(--accent)',
            tint: 'var(--accent-soft)',
            iconKind: 'spin',
            title: updJob.value?.status === 'restarting'
              ? (reconnectCount.value > 0 ? `服务平滑重启中，正在自动重连 (${reconnectCount.value})...` : '看门狗正在执行平滑重启与健康探活...')
              : (updJob.value?.action === 'rollback' ? `正在回滚至 ${updJob.value?.targetShortSha || '...'}...` : '正在执行 GitHub 在线热更新...'),
            badge: { text: '执行中', cls: 'blue' },
          };
        }
        if (updJob.value?.status === 'rolled_back') {
          return {
            accent: 'var(--amber)',
            tint: 'var(--amber-bg)',
            iconKind: 'warn',
            title: `新版本启动异常，已自动回滚至 ${updJob.value.previousShortSha}`,
            badge: { text: '自动回滚保护', cls: 'amber' },
          };
        }
        const curVerLabel = `v${updStatus.value?.pkgVersion || CPH_APP_VERSION}`; // 接口版本优先，缺失用统一常量
        const remVerLabel = updCheck.value?.remoteVersion ? `v${updCheck.value.remoteVersion}` : '';
        if (updCheck.value?.needsRepair) return {
          accent: 'var(--amber)', tint: 'var(--amber-bg)', iconKind: 'warn',
          title: `已比对 ${updCheck.value.checkedFiles} 个受管文件，发现 ${updCheck.value.driftCount} 个本地差异`,
          badge: { text: '待修复', cls: 'amber' },
        };
        if (updCheck.value?.hasUpdate) {
          if (updCheck.value.diverged) return {
            accent: 'var(--amber)', tint: 'var(--amber-bg)', iconKind: 'warn',
            title: `本地有 ${updCheck.value.localAheadCount} 个独有提交，需确认是否对齐远端`,
            badge: { text: '待确认', cls: 'amber' },
          };
          const verDiff = curVerLabel && remVerLabel && remVerLabel !== curVerLabel
            ? `${curVerLabel} → ${remVerLabel} · +${updCheck.value.aheadCount} 提交`
            : `${updCheck.value.localShortSha} → ${updCheck.value.remoteShortSha} · +${updCheck.value.aheadCount} 提交`;
          return {
            accent: 'var(--accent)',
            tint: 'var(--accent-soft)',
            iconKind: 'update',
            title: remVerLabel && remVerLabel !== curVerLabel
              ? `发现新版本 ${remVerLabel} 可热更新 (${verDiff})`
              : `发现 ${updCheck.value.aheadCount} 个新提交可热更新 (${updCheck.value.localShortSha} → ${updCheck.value.remoteShortSha})`,
            badge: { text: modeInfo.value.label, cls: modeInfo.value.cls },
          };
        }
        if (updCheck.value && !updCheck.value.hasUpdate) {
          if (updCheck.value.localAheadCount > 0) {
            return {
              accent: 'var(--amber)',
              tint: 'var(--amber-bg)',
              iconKind: 'warn',
              title: `本地分支领先远端 ${updCheck.value.localAheadCount} 个提交 (${curVerLabel || updLocal.value.shortSha})`,
              badge: { text: '本地领先', cls: 'amber' },
            };
          }
          return {
            accent: 'var(--emerald)',
            tint: 'var(--emerald-bg)',
            iconKind: 'ok',
            title: `当前已是最新版本 ${curVerLabel || updLocal.value.shortSha || updCheck.value.remoteShortSha}${curVerLabel && updLocal.value.shortSha ? ` (${updLocal.value.shortSha})` : ''}`,
            badge: { text: '已同步 GitHub', cls: 'green' },
          };
        }
        return {
          accent: 'var(--emerald)',
          tint: 'var(--emerald-bg)',
          iconKind: 'ok',
          title: `运行版本 ${curVerLabel || (loadingUpd.value ? '读取中...' : '未关联 Git')}${curVerLabel && updLocal.value.shortSha ? ` (${updLocal.value.shortSha})` : ''}`,
          badge: { text: '就绪', cls: 'green' },
        };
      });
      const pipelineInfo = computed(() => computePipelineStages(updJob.value));
      const filteredFileStats = computed(() => {
        const list = Array.isArray(updCheck.value?.changedFileStats) && updCheck.value.changedFileStats.length > 0
          ? updCheck.value.changedFileStats
          : (updCheck.value?.changedFiles || []).map((f) => ({ file: f, additions: 0, deletions: 0, category: 'docs' }));
        if (fileCatFilter.value === 'all') return list;
        return list.filter((it) => it.category === fileCatFilter.value);
      });

      function dispatchUpdateBadge(chk) {
        if (typeof window === 'undefined') return;
        try {
          window.dispatchEvent(new CustomEvent('cph:update-badge', {
            detail: { hasUpdate: Boolean(chk?.hasUpdate), aheadCount: Number(chk?.aheadCount || 0) },
          }));
        } catch {
          // ignore
        }
      }

      function stopPolling() {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        reconnectCount.value = 0;
      }

      function canAutoInstall(form) {
        return Number(form.autoCheckIntervalMin) > 0 && form.repo.trim() === 'ooks37/channel-proxy-hub' && form.branch.trim() === 'main';
      }
      function syncFormFromConfig(cfg) {
        if (!cfg) return;
        updForm.value = {
          repo: cfg.repo || 'ooks37/channel-proxy-hub',
          branch: cfg.branch || 'main',
          remote: cfg.remote || 'github',
          proxyId: cfg.proxyId || '',
          autoDrainSec: Number.isFinite(Number(cfg.autoDrainSec)) ? Number(cfg.autoDrainSec) : 15,
          runSmokeTest: cfg.runSmokeTest !== false,
          autoInstall: cfg.autoInstall !== false,
          autoCheckIntervalMin: Number.isFinite(Number(cfg.autoCheckIntervalMin)) ? Number(cfg.autoCheckIntervalMin) : 360,
          notifyWebhook: cfg.notifyWebhook !== false,
        };
        formDirty.value = false;
      }

      function notifyIfJobFinished(job) {
        if (!job || !job.id) return;
        const key = `${job.id}:${job.status}`;
        if (key === lastNotifiedJobKey) return;
        if (job.status === 'succeeded') {
          updCheck.value = null;
          forceResetDiverged.value = false;
          lastNotifiedJobKey = key;
          dispatchUpdateBadge({ hasUpdate: false, aheadCount: 0 });
          emit('notify', job.action === 'rollback'
            ? `已回滚至 ${job.targetShortSha}${job.restarted ? ' 并完成平滑重启' : ''}`
            : `热更新成功：${job.previousShortSha} → ${job.targetShortSha}${job.restarted ? '（已完成重启探活）' : '（零重启热生效）'}`);
          void loadSnapshots();
        } else if (job.status === 'rolled_back') {
          lastNotifiedJobKey = key;
          emit('notify', job.error || '新版本探活超时，已自动回滚到上一版本', 'error');
        } else if (job.status === 'failed') {
          lastNotifiedJobKey = key;
          emit('notify', `更新失败：${job.error || '未知错误'}`, 'error');
        }
      }

      function startPolling() {
        if (pollTimer) return;
        reconnectCount.value = 0;
        pollTimer = setInterval(async () => {
          try {
            const st = await R.apiFetch('/api/system/update/status', { timeoutMs: 4500 });
            reconnectCount.value = 0;
            updStatus.value = st;
            if (st.lastCheck) {
              updCheck.value = st.lastCheck;
              dispatchUpdateBadge(st.lastCheck);
            }
            const job = st.activeJob || st.lastJob;
            if (!job || (job.status !== 'running' && job.status !== 'restarting')) {
              stopPolling();
              notifyIfJobFinished(job);
            }
          } catch {
            reconnectCount.value += 1;
            if (reconnectCount.value > 45) {
              stopPolling();
              emit('notify', '等待服务重启重连超时，请刷新页面确认服务状态', 'warn');
            }
          }
        }, 1200);
      }

      async function loadUpdateStatus(silent = false) {
        if (!silent) loadingUpd.value = true;
        try {
          const st = await R.apiFetch('/api/system/update/status', { timeoutMs: 10000 });
          updStatus.value = st;
          if (!formDirty.value) syncFormFromConfig(st.config);
          if (st.lastCheck) {
            updCheck.value = st.lastCheck;
            dispatchUpdateBadge(st.lastCheck);
          }
          if (st.lastPreflight) updPreflight.value = st.lastPreflight;
          const job = st.activeJob || st.lastJob;
          if (job && (job.status === 'running' || job.status === 'restarting')) {
            showConsolePanel.value = true;
            startPolling();
          } else if (job && job.id) {
            lastNotifiedJobKey = `${job.id}:${job.status}`;
          }
        } catch (err) {
          if (!silent) emit('notify', err?.message || '加载系统更新状态失败', 'error');
        } finally {
          if (!silent) loadingUpd.value = false;
        }
      }

      async function loadUpdateProxies() {
        try {
          const res = await R.apiFetch('/api/proxies', { timeoutMs: 8000 });
          updProxies.value = Array.isArray(res?.proxies) ? res.proxies : [];
        } catch {
          updProxies.value = [];
        }
      }

      async function loadSnapshots() {
        try {
          const res = await R.apiFetch('/api/backup/snapshots', { timeoutMs: 10000 });
          updSnapshots.value = Array.isArray(res?.items) ? res.items : [];
        } catch {
          updSnapshots.value = [];
        }
      }

      async function loadWatchdogLogs(openPanel = false) {
        if (openPanel) {
          showConsolePanel.value = true;
          consoleTab.value = 'watchdog';
        }
        watchdogLog.value = { ...watchdogLog.value, loading: true };
        try {
          const res = await R.apiFetch('/api/system/update/logs', { timeoutMs: 8000 });
          watchdogLog.value = { log: res?.log || '', updatedAt: res?.updatedAt || null, loading: false };
        } catch (err) {
          watchdogLog.value = { log: `读取失败：${err?.message || '未知错误'}`, updatedAt: null, loading: false };
        }
      }

      async function runPreflightNow() {
        if (runningPreflight.value) return;
        runningPreflight.value = true;
        try {
          const res = await R.apiFetch('/api/system/update/preflight', { method: 'POST', body: '{}', timeoutMs: 25000 });
          updPreflight.value = res;
          emit('notify', res.ok ? `环境与网络体检全部通过（GitHub 延迟 ${res.latencyMs ?? '-'}ms）` : '环境体检发现需要注意项，请查看下方详情', res.ok ? 'info' : 'warn');
        } catch (err) {
          emit('notify', err?.message || '环境体检失败', 'error');
        } finally {
          runningPreflight.value = false;
        }
      }

      async function checkUpdatesNow() {
        if (checkingUpd.value || isJobBusy.value) return;
        checkingUpd.value = true;
        forceResetDiverged.value = false;
        fileCatFilter.value = 'all';
        try {
          const res = await R.apiFetch('/api/system/update/check', { method: 'POST', body: '{}', timeoutMs: 35000 });
          updCheck.value = res;
          dispatchUpdateBadge(res);
          await loadUpdateStatus(true);
          if (res.needsRepair) {
            emit('notify', `发现 ${res.driftCount} 个本地文件差异，请核对后修复`, 'warn');
          } else if (res.hasUpdate) {
            const m = updateModeMeta(res.updateMode);
            emit('notify', res.diverged ? `本地有 ${res.localAheadCount} 个独有提交，需确认是否对齐` : `发现 ${res.aheadCount} 个新提交 (${res.remoteShortSha}) · ${m.label}`);
          } else if (res.localAheadCount > 0) {
            emit('notify', `本地分支领先 GitHub ${res.localAheadCount} 个提交 (${res.localShortSha})`);
          } else {
            emit('notify', `当前已是最新版本 (${res.localShortSha || res.remoteShortSha}) · ${res.latencyMs || 0}ms`);
          }
        } catch (err) {
          emit('notify', err?.message || '检测 GitHub 更新失败', 'error');
        } finally {
          checkingUpd.value = false;
        }
      }

      async function saveUpdateConfigNow() {
        if (savingUpdCfg.value) return;
        if (!formDirty.value) { emit('notify', '无未保存修改，无需保存'); return; }
        savingUpdCfg.value = true;
        try {
          const payload = {
            repo: String(updForm.value.repo || '').trim(),
            branch: String(updForm.value.branch || '').trim(),
            remote: String(updForm.value.remote || '').trim(),
            proxyId: updForm.value.proxyId ? String(updForm.value.proxyId).trim() : null,
            autoDrainSec: updForm.value.autoDrainSec === '' || updForm.value.autoDrainSec == null ? 15 : Number(updForm.value.autoDrainSec),
            runSmokeTest: Boolean(updForm.value.runSmokeTest),
            autoInstall: canAutoInstall(updForm.value) && updForm.value.autoInstall === true,
            autoCheckIntervalMin: Number(updForm.value.autoCheckIntervalMin ?? 360),
            notifyWebhook: Boolean(updForm.value.notifyWebhook),
          };
          const res = await R.apiFetch('/api/system/update/config', { method: 'PATCH', body: JSON.stringify(payload), timeoutMs: 10000 });
          if (res?.config) {
            syncFormFromConfig(res.config);
            if (updStatus.value) updStatus.value = { ...updStatus.value, config: res.config };
          }
          updCheck.value = null;
          updPreflight.value = null;
          dispatchUpdateBadge({ hasUpdate: false, aheadCount: 0 });
          emit('notify', '更新策略与自动化配置已保存');
          await loadUpdateStatus(true);
        } catch (err) {
          emit('notify', err?.message || '保存更新配置失败', 'error');
        } finally {
          savingUpdCfg.value = false;
        }
      }

      async function createSnapshotQuick() {
        if (creatingSnap.value) return;
        creatingSnap.value = true;
        try {
          const res = await R.apiFetch('/api/backup/snapshot', { method: 'POST', body: '{}', timeoutMs: 60000 });
          if (res?.ok) {
            emit('notify', `已生成 SQLite 热备：${res.fileName}（${fmtBytes(res.sizeBytes)}）`);
            await Promise.all([loadSnapshots(), loadUpdateStatus(true)]);
          } else {
            emit('notify', res?.skipped ? `已跳过热备 (${res.skipped})` : '热备未执行', 'warn');
          }
        } catch (err) {
          emit('notify', err?.message || '生成热备失败', 'error');
        } finally {
          creatingSnap.value = false;
        }
      }

      async function executeApplyUpdate(chk, forceResetFlag) {
        if (applyingUpd.value || isJobBusy.value) return;
        applyingUpd.value = true;
        showConsolePanel.value = true;
        consoleTab.value = 'steps';
        try {
          const res = await R.apiFetch('/api/system/update/apply', {
            method: 'POST',
            body: JSON.stringify({ targetSha: chk.remoteSha, forceReset: Boolean(forceResetFlag), repairFingerprint: chk.needsRepair ? chk.driftFingerprint : undefined }),
            timeoutMs: 15000,
          });
          if (res?.job) {
            lastNotifiedJobKey = '';
            updStatus.value = { ...(updStatus.value || {}), activeJob: res.job, lastJob: res.job };
            startPolling();
            emit('notify', `已启动热更新任务 (${res.job.id})，正在实时追踪 5 阶段进度...`);
          }
        } catch (err) {
          emit('notify', err?.message || '启动在线热更新失败', 'error');
        } finally {
          applyingUpd.value = false;
        }
      }

      function applyUpdateNow() {
        if (applyingUpd.value || isJobBusy.value) return;
        const chk = updCheck.value;
        if (!chk?.hasUpdate) {
          emit('notify', '请先检测更新并确认存在新版本', 'warn');
          return;
        }
        if (chk.diverged && !forceResetDiverged.value) {
          emit('notify', '本地分支与远端分叉，请先勾选「强制对齐目标版本」或在服务器合并后再更新', 'warn');
          return;
        }
        const m = updateModeMeta(chk.updateMode);
        if (chk.updateMode === 'frontend-only' && !chk.needsRepair && !forceResetDiverged.value) {
          void executeApplyUpdate(chk, false);
          return;
        }
        confirmModal.value = {
          title: chk.needsRepair ? `确认修复并同步至 ${chk.remoteShortSha}` : `确认热更新至 ${chk.remoteShortSha}`,
          subtitle: `共 ${chk.aheadCount} 个新提交，变更 ${chk.changedFilesCount} 个文件（+${chk.totalAdditions || 0} / -${chk.totalDeletions || 0}）· ${m.label}`,
          bullets: [
            ...(chk.needsRepair ? [`将备份并覆盖 ${chk.driftCount} 个本地差异文件，保留数据库、环境配置和未跟踪文件。`] : []),
            '自动生成 SQLite 更新前一致性热备（保留最新 5 份）',
            '拉取代码并执行语法校验 + 独立内存启动自检（失败立即还原，零影响）',
            ...(chk.updateMode !== 'frontend-only' ? ['排空在途请求后平滑重启，探活异常自动回滚'] : []),
            ...(forceResetDiverged.value ? ['⚠ 已勾选强制对齐（git reset --hard），本地未推送提交将被重置'] : []),
          ],
          confirmText: chk.needsRepair ? '备份并修复全部差异' : m.btn,
          danger: Boolean(chk.needsRepair || forceResetDiverged.value),
          onConfirm: () => {
            confirmModal.value = null;
            void executeApplyUpdate(chk, Boolean(chk.diverged && forceResetDiverged.value));
          },
        };
      }

      async function executeRollback(targetSha) {
        if (applyingUpd.value || isJobBusy.value) return;
        applyingUpd.value = true;
        showConsolePanel.value = true;
        consoleTab.value = 'steps';
        try {
          const res = await R.apiFetch('/api/system/update/rollback', {
            method: 'POST',
            body: JSON.stringify({ targetSha }),
            timeoutMs: 15000,
          });
          if (res?.job) {
            lastNotifiedJobKey = '';
            updStatus.value = { ...(updStatus.value || {}), activeJob: res.job, lastJob: res.job };
            startPolling();
            emit('notify', `已启动回滚任务至 ${res.job.targetShortSha}...`);
          }
        } catch (err) {
          emit('notify', err?.message || '启动版本回滚失败', 'error');
        } finally {
          applyingUpd.value = false;
        }
      }

      function triggerRollback(targetSha, shortLabel, commitMsg = '') {
        if (applyingUpd.value || isJobBusy.value) return;
        const label = shortLabel || targetSha.slice(0, 7);
        confirmModal.value = {
          title: `确认回滚至 ${label}`,
          subtitle: commitMsg || '将代码工作区切换至指定历史提交并平滑重启',
          bullets: [
            '先生成回滚前 SQLite 一致性热备，保障账号与日志数据零丢失',
            '切换代码至历史提交，若存在依赖差异则自动还原生产依赖',
            '注意：仅回滚代码，数据库不会回退（新版本已执行的表结构迁移和写入的数据会保留）；如需恢复数据，请使用对应的更新前热备份',
            '排空在途流后由看门狗重启服务并探活 /health',
          ],
          confirmText: `确认回滚至 ${label}`,
          danger: true,
          onConfirm: () => {
            confirmModal.value = null;
            void executeRollback(targetSha);
          },
        };
      }

      async function copyConsoleLog() {
        const text = consoleTab.value === 'watchdog'
          ? (watchdogLog.value.log || '暂无看门狗日志')
          : (updJob.value?.steps || []).map((s) => `[${fmtTimeSecBj(s.at)}] [${stepLabel(s.name)}] ${s.detail}`).join('\n');
        const ok = await R.copyToClipboard(text || '');
        emit('notify', ok ? '已复制执行日志到剪贴板' : '复制失败', ok ? 'info' : 'error');
      }

      onMounted(() => {
        if (typeof window !== 'undefined' && window.location.search.includes('_upd=')) {
          try {
            const u = new URL(window.location.href);
            u.searchParams.delete('_upd');
            window.history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
          } catch {
            // ignore
          }
        }
        loadUpdateStatus();
        loadUpdateProxies();
        loadSnapshots();
      });
      onUnmounted(() => {
        stopPolling();
      });

      return () => h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
        // 0. Frontend Hot-Update Bundle Drift Banner
        webBundleDrift.value
          ? h('div', {
              class: 'cph-compact-bar',
              style: { margin: '0', background: 'var(--accent-soft)', 'border-color': 'var(--accent-border)', color: 'var(--accent)' },
            }, [
              h('div', { style: { 'font-size': '12.5px' } }, [
                h('strong', null, '检测到新版前端界面已热生效'),
                h('span', null, `（浏览器 ${globalThis.__CPH_BUNDLE_VER__} → 服务端 ${updStatus.value.webBundleVersion}），一键无缓存刷新即可切换。`),
              ]),
              h('button', { type: 'button', class: 'btn primary sm', onClick: reloadWithFreshAssets }, '立即刷新加载新版'),
            ])
          : null,

        // 1. Hero Release Status Banner
        h('section', {
          class: 'cph-cfg-card',
          style: { 'border-top': `3px solid ${heroState.value.accent}` },
        }, [
          h('div', {
            style: {
              padding: '18px 20px',
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              gap: '16px',
              'flex-wrap': 'wrap',
              background: 'var(--surface)',
            },
          }, [
            h('div', { style: { display: 'flex', 'align-items': 'flex-start', gap: '14px', flex: '1', 'min-width': '260px' } }, [
              h('div', {
                style: {
                  width: '44px',
                  height: '44px',
                  'border-radius': '12px',
                  background: heroState.value.tint,
                  color: heroState.value.accent,
                  border: `1px solid ${heroState.value.accent}33`,
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'center',
                  'flex-shrink': '0',
                },
              }, [renderEmblemSvg(heroState.value.iconKind)]),
              h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '5px', flex: '1', 'min-width': '0' } }, [
                h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                  h('h2', { style: { 'font-size': '16px', 'font-weight': '700', color: 'var(--ink)', margin: '0', 'letter-spacing': '-0.015em' } }, heroState.value.title),
                  h('span', { class: wt(['pill', heroState.value.badge.cls]) }, heroState.value.badge.text),
                ]),
                h('div', { style: { 'font-size': '12.5px', color: 'var(--ink-secondary)', 'word-break': 'break-word' } },
                  updLocal.value.commitMessage
                    ? `当前提交：${updLocal.value.commitMessage}（${fmtTimeBj(updLocal.value.commitDate)}）`
                    : '从 GitHub 仓库检测增量更新并按变更范围智能执行零重启或平滑重启热更新。'),
                h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'font-size': '11.5px', 'margin-top': '2px' } }, [
                  h('a', {
                    href: `https://github.com/${updConfig.value.repo}/tree/${encodeURIComponent(updConfig.value.branch || 'main')}`,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    class: 'mono',
                    style: { color: 'var(--accent)', 'text-decoration': 'none', 'font-weight': '600' },
                  }, `${updConfig.value.repo}@${updConfig.value.branch} ↗`),
                  h('a', {
                    href: `https://github.com/${updConfig.value.repo}/releases`,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    class: 'pill blue mono',
                    style: { 'font-size': '10.5px', 'text-decoration': 'none' },
                  }, `v${updStatus.value?.pkgVersion || CPH_APP_VERSION} · Releases ↗`),
                  h('span', { class: 'pill mono', style: { 'font-size': '10.5px' } }, `UI v${updStatus.value?.pkgVersion || CPH_APP_VERSION}`),
                  (updLocal.value.dirtyFiles || []).length > 0
                    ? h('span', { class: 'pill amber', style: { 'font-size': '10.5px' } }, `⚠ 工作区有 ${updLocal.value.dirtyFiles.length} 个未提交修改`)
                    : h('span', { class: 'pill green', style: { 'font-size': '10.5px' } }, '工作区干净'),
                ]),
              ]),
            ]),
            h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'max-width': '100%' } }, [
              h('button', {
                type: 'button',
                class: 'btn sm',
                disabled: runningPreflight.value || isJobBusy.value,
                onClick: runPreflightNow,
              }, runningPreflight.value ? '体检中...' : '环境体检'),
              rollbackCandidate.value
                ? h('button', {
                    type: 'button',
                    class: 'btn sm',
                    disabled: isJobBusy.value || applyingUpd.value,
                    onClick: () => triggerRollback(rollbackCandidate.value.sha, rollbackCandidate.value.shortSha),
                  }, `回滚 (${rollbackCandidate.value.shortSha})`)
                : null,
              h('button', {
                type: 'button',
                class: wt(['btn sm', !updCheck.value?.hasUpdate ? 'primary' : '']),
                disabled: checkingUpd.value || isJobBusy.value || loadingUpd.value,
                onClick: checkUpdatesNow,
              }, checkingUpd.value ? '检测中...' : '检查更新'),
              updCheck.value?.hasUpdate
                ? h('button', {
                    type: 'button',
                    class: 'btn primary sm',
                    disabled: applyingUpd.value || isJobBusy.value || !updCheck.value.canApplyInPlace || (updCheck.value.diverged && !forceResetDiverged.value),
                    onClick: applyUpdateNow,
                  }, applyingUpd.value || isJobBusy.value ? '更新中...' : updCheck.value.needsRepair ? '修复并同步全部差异' : modeInfo.value.btn)
                : null,
            ]),
          ]),
        ]),

        // 2. 4-Card KPI Telemetry Strip (native .kpi-grid)
        h('div', { class: 'kpi-grid', style: { 'margin-bottom': '0' } }, [
          h('div', { class: 'kpi-card' }, [
            h('div', { class: 'kpi-label' }, [
              h('span', null, '当前运行版本'),
              h('span', { class: 'pill blue mono', style: { 'font-size': '10px' } }, updLocal.value.branch || 'git'),
            ]),
            h('div', { class: 'kpi-value mono' }, [
              h('span', null, loadingUpd.value && !updStatus.value ? '读取中…' : `v${updStatus.value?.pkgVersion || CPH_APP_VERSION}`),
              updLocal.value.shortSha ? h('span', { class: 'kpi-sub' }, updLocal.value.shortSha) : null,
            ]),
            h('div', { class: 'kpi-sub mono' }, updStatus.value ? `${updStatus.value.nodeVersion} · 已运行 ${fmtUptime(updStatus.value.uptimeSec)}` : '读取中...'),
          ]),
          h('div', { class: 'kpi-card' }, [
            h('div', { class: 'kpi-label' }, [
              h('span', null, '远端同步状态'),
              updCheck.value
                ? h('span', { class: wt(['pill', updCheck.value.hasUpdate ? 'blue' : 'green']), style: { 'font-size': '10px' } }, updCheck.value.source === 'git' ? 'Git' : 'API')
                : h('span', { class: 'pill', style: { 'font-size': '10px' } }, '待检测'),
            ]),
            h('div', { class: 'kpi-value' }, [
              h('span', { style: { color: updCheck.value?.hasUpdate ? 'var(--accent)' : 'var(--ink)' } },
                !updCheck.value
                  ? '尚未检测'
                  : updCheck.value.needsRepair ? `${updCheck.value.driftCount} 个差异` : updCheck.value.hasUpdate
                    ? (updCheck.value.remoteVersion && updCheck.value.remoteVersion !== updStatus.value?.pkgVersion
                      ? `v${updCheck.value.remoteVersion}`
                      : `+${updCheck.value.aheadCount} 新提交`)
                    : '已同步'),
              updCheck.value?.remoteShortSha
                ? h('span', { class: 'kpi-sub mono' }, updCheck.value.hasUpdate && updCheck.value.remoteVersion && updCheck.value.remoteVersion !== updStatus.value?.pkgVersion
                  ? `+${updCheck.value.aheadCount} · ${updCheck.value.remoteShortSha}`
                  : `${updCheck.value.remoteVersion ? `v${updCheck.value.remoteVersion} · ` : ''}${updCheck.value.remoteShortSha}`)
                : null,
            ]),
            h('div', { class: 'kpi-sub' }, updCheck.value?.checkedAt ? `检测于 ${fmtRelTime(updCheck.value.checkedAt)} · 耗时 ${updCheck.value.latencyMs ?? 0}ms` : '点击右上角「检查更新」同步状态'),
          ]),
          h('div', { class: 'kpi-card' }, [
            h('div', { class: 'kpi-label' }, [
              h('span', null, '定时巡检与通道'),
              updConfig.value.notifyWebhook
                ? h('span', { class: 'pill green', style: { 'font-size': '10px' } }, 'Webhook 通知')
                : h('span', { class: 'pill', style: { 'font-size': '10px' } }, '静默'),
            ]),
            h('div', { class: 'kpi-value', style: { 'font-size': '17px' } }, fmtAutoInterval(updConfig.value.autoCheckIntervalMin)),
            h('div', { class: 'kpi-sub' }, `${activeProxyName.value}${updPreflight.value?.latencyMs != null ? ` · ${updPreflight.value.latencyMs}ms` : ''}`),
          ]),
          h('div', { class: 'kpi-card' }, [
            h('div', { class: 'kpi-label' }, [
              h('span', null, '托管护栏与热备'),
              h('span', { class: wt(['pill', updStatus.value?.pm2Managed ? 'green' : 'amber']), style: { 'font-size': '10px' } }, updStatus.value?.pm2Managed ? 'PM2 守护' : '独立进程'),
            ]),
            h('div', { class: 'kpi-value' }, [
              h('span', null, `${updStatus.value?.inFlightCount ?? 0}`),
              h('span', { class: 'kpi-sub' }, '在途活跃流'),
            ]),
            h('div', { class: 'kpi-sub' }, `磁盘剩余 ${fmtBytes(updStatus.value?.diskFreeBytes)} · 快照 ${updSnapshots.value.length || updStatus.value?.backupCount || 0} 份`),
          ]),
        ]),

        // 3. Preflight Diagnostic Strip (when user ran preflight)
        updPreflight.value
          ? h('section', { class: 'cph-cfg-card' }, [
              h('div', { class: 'cph-cfg-head' }, [
                h('div', { class: 'row', style: { gap: '8px', 'align-items': 'center' } }, [
                  h('div', { class: 'cph-cfg-title' }, '更新前环境与网络体检报告'),
                  h('span', { class: wt(['pill', updPreflight.value.ok ? 'green' : 'amber']) }, updPreflight.value.ok ? '全部就绪' : '存在预警'),
                  h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, `${fmtTimeBj(updPreflight.value.checkedAt)} · 总耗时 ${updPreflight.value.durationMs}ms`),
                ]),
                h('div', { class: 'row', style: { gap: '6px' } }, [
                  h('button', { type: 'button', class: 'btn sm', disabled: runningPreflight.value, onClick: runPreflightNow }, runningPreflight.value ? '体检中...' : '重新体检'),
                  h('button', { type: 'button', class: 'btn ghost sm', onClick: () => { updPreflight.value = null; } }, '收起'),
                ]),
              ]),
              h('div', { class: 'cph-cfg-body' }, [
                h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(210px, 1fr))', gap: '10px' } },
                  (updPreflight.value.checks || []).map((ck) => h('div', {
                    key: ck.id,
                    style: {
                      padding: '9px 11px',
                      'border-radius': '8px',
                      background: 'var(--surface-subtle)',
                      border: `1px solid ${ck.status === 'error' ? 'var(--rose-border)' : ck.status === 'warn' ? 'var(--amber-border)' : 'var(--border)'}`,
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '4px',
                    },
                  }, [
                    h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px' } }, [
                      h('strong', { style: { 'font-size': '12px', color: 'var(--ink)' } }, ck.label),
                      h('span', { class: wt(['pill', ck.status === 'ok' ? 'green' : ck.status === 'warn' ? 'amber' : 'red']), style: { 'font-size': '10px' } },
                        ck.status === 'ok' ? '通过' : ck.status === 'warn' ? '注意' : '异常'),
                    ]),
                    h('div', { class: 'text-muted', style: { 'font-size': '11.5px', 'word-break': 'break-word' } }, ck.detail),
                  ]))
                ),
              ]),
            ])
          : null,

        // 4. Live 5-Stage Pipeline Stepper + Dark Terminal Log Console (when job exists or watchdog logs opened)
        (updJob.value || showConsolePanel.value)
          ? h('section', { class: 'cph-cfg-card' }, [
              h('div', { class: 'cph-cfg-head' }, [
                h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                  isJobBusy.value ? h('span', { class: 'cph-spinner', style: { width: '15px', height: '15px' } }) : null,
                  h('div', { class: 'cph-cfg-title' }, updJob.value ? `热更新执行流水 · ${updJob.value.action === 'rollback' ? '回滚' : '升级'} ${updJob.value.previousShortSha || '-'} → ${updJob.value.targetShortSha || '...'}` : '看门狗与更新日志控制台'),
                  updJob.value
                    ? h('span', {
                        class: wt(['pill',
                          updJob.value.status === 'succeeded' ? 'green'
                            : updJob.value.status === 'running' || updJob.value.status === 'restarting' ? 'blue'
                            : updJob.value.status === 'rolled_back' ? 'amber' : 'red']),
                      }, updJob.value.status === 'succeeded' ? '执行成功'
                        : updJob.value.status === 'restarting' ? (reconnectCount.value > 0 ? `重启重连中 (${reconnectCount.value})` : '重启探活中')
                        : updJob.value.status === 'running' ? '执行中'
                        : updJob.value.status === 'rolled_back' ? '已自动回滚'
                        : '执行失败')
                    : null,
                  updJob.value?.backupFile
                    ? h('span', { class: 'text-muted mono', style: { 'font-size': '11px' } }, `热备：${updJob.value.backupFile}`)
                    : null,
                ]),
                h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                  h('div', { class: 'segmented' }, [
                    h('button', { type: 'button', class: wt(['seg-btn', { active: consoleTab.value === 'steps' }]), onClick: () => { consoleTab.value = 'steps'; } }, `执行流水 (${updJob.value?.steps?.length || 0})`),
                    h('button', { type: 'button', class: wt(['seg-btn', { active: consoleTab.value === 'watchdog' }]), onClick: () => { consoleTab.value = 'watchdog'; void loadWatchdogLogs(false); } }, '看门狗原始日志'),
                  ]),
                  h('button', { type: 'button', class: 'btn sm', onClick: copyConsoleLog }, '复制日志'),
                  updJob.value?.status === 'succeeded' && updJob.value?.reloadWebSuggested
                    ? h('button', { type: 'button', class: 'btn primary sm', onClick: reloadWithFreshAssets }, '刷新加载新界面')
                    : null,
                ]),
              ]),
              h('div', { class: 'cph-cfg-body', style: { gap: '12px' } }, [
                // 5-Stage Visual Stepper
                updJob.value
                  ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '8px' } }, [
                      h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(120px, 1fr))', gap: '8px' } },
                        pipelineInfo.value.stages.map((st) => h('div', {
                          key: st.id,
                          style: {
                            padding: '8px 10px',
                            'border-radius': '8px',
                            border: `1px solid ${st.state === 'done' ? 'var(--emerald-border)' : st.state === 'active' ? 'var(--accent-border)' : st.state === 'error' ? 'var(--rose-border)' : 'var(--border)'}`,
                            background: st.state === 'done' ? 'var(--emerald-bg)' : st.state === 'active' ? 'var(--accent-soft)' : st.state === 'error' ? 'var(--rose-bg)' : 'var(--surface-subtle)',
                            display: 'flex',
                            'align-items': 'center',
                            gap: '8px',
                          },
                        }, [
                          h('span', {
                            style: {
                              width: '20px',
                              height: '20px',
                              'border-radius': '50%',
                              display: 'inline-flex',
                              'align-items': 'center',
                              'justify-content': 'center',
                              'font-size': '11px',
                              'font-weight': '700',
                              'flex-shrink': '0',
                              background: st.state === 'done' ? 'var(--emerald)' : st.state === 'active' ? 'var(--accent)' : st.state === 'error' ? 'var(--rose)' : 'var(--border-strong)',
                              color: '#fff',
                            },
                          }, st.state === 'done' ? '✓' : st.state === 'error' ? '✕' : String(st.idx)),
                          h('span', {
                            style: {
                              'font-size': '12px',
                              'font-weight': st.state === 'pending' ? '500' : '600',
                              color: st.state === 'done' ? 'var(--emerald)' : st.state === 'active' ? 'var(--accent)' : st.state === 'error' ? 'var(--rose)' : 'var(--muted)',
                            },
                          }, st.title),
                        ]))
                      ),
                      h('div', { class: 'progress-track', style: { 'margin-top': '0' } }, [
                        h('div', {
                          class: 'progress-fill',
                          style: {
                            width: `${pipelineInfo.value.pct}%`,
                            background: updJob.value.status === 'succeeded' ? 'var(--emerald)' : updJob.value.status === 'failed' || updJob.value.status === 'rolled_back' ? 'var(--rose)' : 'var(--accent)',
                          },
                        }),
                      ]),
                    ])
                  : null,

                updJob.value?.error
                  ? h('div', { style: { padding: '8px 12px', 'border-radius': '8px', background: 'var(--rose-bg)', border: '1px solid var(--rose-border)', color: 'var(--rose)', 'font-size': '12.5px', 'font-weight': '500', 'word-break': 'break-word' } }, updJob.value.error)
                  : null,

                // Dark Terminal Output Box
                consoleTab.value === 'steps'
                  ? h('div', {
                      class: 'mono',
                      style: {
                        background: '#0f172a',
                        color: '#e2e8f0',
                        'border-radius': '8px',
                        padding: '12px 14px',
                        'max-height': '220px',
                        'overflow-y': 'auto',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '6px',
                        'font-size': '11.5px',
                        'line-height': '1.55',
                      },
                    }, (updJob.value?.steps || []).length === 0
                      ? [h('div', { style: { color: '#94a3b8' } }, '暂无执行流水记录。')]
                      : updJob.value.steps.map((st, idx) => h('div', {
                          key: `${st.name}-${idx}`,
                          style: { display: 'flex', 'align-items': 'flex-start', gap: '8px' },
                        }, [
                          h('span', { style: { color: '#64748b', 'flex-shrink': '0' } }, fmtTimeSecBj(st.at)),
                          h('span', {
                            style: {
                              padding: '0 6px',
                              'border-radius': '4px',
                              'font-size': '10.5px',
                              'font-weight': '600',
                              'flex-shrink': '0',
                              background: st.status === 'ok' ? '#064e3b' : st.status === 'error' ? '#881337' : '#1e3a8a',
                              color: st.status === 'ok' ? '#6ee7b7' : st.status === 'error' ? '#fda4af' : '#93c5fd',
                            },
                          }, stepLabel(st.name)),
                          h('span', { style: { color: st.status === 'error' ? '#fda4af' : '#e2e8f0', flex: '1', 'min-width': '0', 'word-break': 'break-word' } }, st.detail),
                        ]))
                    )
                  : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px' } }, [
                      h('div', { class: 'row', style: { 'justify-content': 'space-between', 'font-size': '11.5px' } }, [
                        h('span', { class: 'text-muted' }, watchdogLog.value.updatedAt ? `文件：data/update-watchdog.log · 更新于 ${fmtTimeBj(watchdogLog.value.updatedAt)}` : '文件：data/update-watchdog.log'),
                        h('button', { type: 'button', class: 'btn sm', disabled: watchdogLog.value.loading, onClick: () => loadWatchdogLogs(false) }, watchdogLog.value.loading ? '读取中...' : '刷新日志'),
                      ]),
                      h('pre', {
                        class: 'mono',
                        style: {
                          background: '#0f172a',
                          color: '#cbd5e1',
                          'border-radius': '8px',
                          padding: '12px 14px',
                          'max-height': '220px',
                          'overflow-y': 'auto',
                          'white-space': 'pre-wrap',
                          'word-break': 'break-word',
                          margin: '0',
                          'font-size': '11.5px',
                          'line-height': '1.55',
                        },
                      }, watchdogLog.value.log || '（暂无看门狗日志，仅在触发后端平滑重启或自动回滚时生成）'),
                    ]),
              ]),
            ])
          : null,

        // 5. Rich Update Preview & Categorized Diff Inspector Card (when hasUpdate is true)
        updCheck.value?.hasUpdate
          ? h('section', { class: 'cph-cfg-card', style: { 'border-color': 'var(--accent-border)' } }, [
              h('div', { class: 'cph-cfg-head', style: { background: 'var(--accent-soft)' } }, [
                h('div', null, [
                  h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                    h('div', { class: 'cph-cfg-title' }, `待更新变更分析：${updCheck.value.localShortSha} → ${updCheck.value.remoteShortSha}`),
                    h('span', { class: wt(['pill', modeInfo.value.cls]) }, modeInfo.value.label),
                    h('span', { class: 'pill mono', style: { 'font-size': '11px' } }, `${updCheck.value.aheadCount} 提交 · ${updCheck.value.changedFilesCount} 文件`),
                    (updCheck.value.totalAdditions || updCheck.value.totalDeletions)
                      ? h('span', { class: 'mono', style: { 'font-size': '11.5px', 'font-weight': '600' } }, [
                          h('span', { style: { color: 'var(--emerald)' } }, `+${updCheck.value.totalAdditions || 0}`),
                          h('span', { style: { color: 'var(--muted)', margin: '0 4px' } }, '/'),
                          h('span', { style: { color: 'var(--rose)' } }, `-${updCheck.value.totalDeletions || 0}`),
                        ])
                      : null,
                  ]),
                  h('div', { class: 'cph-cfg-sub' }, modeInfo.value.hint),
                ]),
                updCheck.value.compareUrl
                  ? h('a', {
                      href: updCheck.value.compareUrl,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                      class: 'btn sm',
                    }, 'GitHub 对比 Diff ↗')
                  : null,
              ]),
              h('div', { class: 'cph-cfg-body', style: { gap: '12px' } }, [
                updCheck.value.diverged
                  ? h('label', { class: 'row', style: { gap: '8px', 'font-size': '12px', color: 'var(--amber)', cursor: 'pointer', padding: '8px 12px', 'border-radius': '8px', background: 'var(--amber-bg)', border: '1px solid var(--amber-border)' } }, [
                      h('input', {
                        type: 'checkbox',
                        checked: forceResetDiverged.value,
                        onChange: (e) => { forceResetDiverged.value = Boolean(e.target.checked); },
                      }),
                      h('span', null, `⚠ 本地分支含 ${updCheck.value.localAheadCount} 个远端没有的提交；勾选以强制对齐 GitHub 目标版本（git reset --hard）`),
                    ])
                  : null,

                h('div', { class: 'grid-2', style: { gap: '14px', 'align-items': 'start' } }, [
                  // Left: Commits timeline
                  h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px', 'min-width': '0' } }, [
                    h('div', { class: 'text-muted', style: { 'font-size': '11.5px', 'font-weight': '600' } }, `新增提交 (${(updCheck.value.commits || []).length})`),
                    h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px', 'max-height': '250px', 'overflow-y': 'auto' } },
                      (updCheck.value.commits || []).map((c) => h('div', {
                        key: c.sha,
                        style: { padding: '8px 10px', 'border-radius': '8px', background: 'var(--surface-subtle)', border: '1px solid var(--border)', display: 'flex', 'flex-direction': 'column', gap: '4px', 'min-width': '0' },
                      }, [
                        h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px', 'flex-wrap': 'wrap' } }, [
                          h('a', {
                            href: `https://github.com/${updConfig.value.repo}/commit/${c.sha}`,
                            target: '_blank',
                            rel: 'noopener noreferrer',
                            class: 'pill blue mono',
                            style: { 'font-size': '10.5px', 'text-decoration': 'none', 'flex-shrink': '0' },
                          }, `${c.shortSha} ↗`),
                          h('span', { class: 'text-muted mono', style: { 'font-size': '11px' } }, `${c.author ? `${c.author} · ` : ''}${fmtTimeBj(c.date)}`),
                        ]),
                        h('div', { style: { 'font-size': '12.5px', color: 'var(--ink)', 'font-weight': '500', 'word-break': 'break-word' } }, c.message),
                      ]))
                    ),
                  ]),
                  // Right: Categorized file diff stats
                  h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px', 'min-width': '0' } }, [
                    h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px', 'flex-wrap': 'wrap' } }, [
                      h('span', { class: 'text-muted', style: { 'font-size': '11.5px', 'font-weight': '600' } }, '变更文件范围'),
                      h('div', { class: 'row', style: { gap: '4px', 'flex-wrap': 'wrap' } }, [
                        h('button', {
                          type: 'button',
                          class: wt(['preset-chip', { active: fileCatFilter.value === 'all' }]),
                          style: fileCatFilter.value === 'all' ? { background: 'var(--accent-soft)', 'border-color': 'var(--accent-border)', color: 'var(--accent)', 'font-weight': '600' } : {},
                          onClick: () => { fileCatFilter.value = 'all'; },
                        }, `全部 (${updCheck.value.changedFilesCount})`),
                        ...['frontend', 'backend', 'channel', 'deps', 'docs']
                          .filter((cat) => Number(updCheck.value.categoryCounts?.[cat] || 0) > 0)
                          .map((cat) => h('button', {
                            key: cat,
                            type: 'button',
                            class: 'preset-chip',
                            style: fileCatFilter.value === cat ? { background: 'var(--accent-soft)', 'border-color': 'var(--accent-border)', color: 'var(--accent)', 'font-weight': '600' } : {},
                            onClick: () => { fileCatFilter.value = cat; },
                          }, `${CAT_META[cat].label} (${updCheck.value.categoryCounts[cat]})`)),
                      ]),
                    ]),
                    h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '4px', 'max-height': '250px', 'overflow-y': 'auto', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)', padding: '6px' } },
                      filteredFileStats.value.map((f) => h('div', {
                        key: f.file,
                        style: { display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', gap: '8px', padding: '4px 6px', 'border-radius': '6px', background: 'var(--surface)', border: '1px solid var(--border-subtle)', 'font-size': '11.5px' },
                      }, [
                        h('div', { style: { display: 'flex', 'align-items': 'center', gap: '6px', flex: '1', 'min-width': '0' } }, [
                          h('span', { class: wt(['pill', CAT_META[f.category]?.cls || '']), style: { 'font-size': '9.5px', padding: '1px 6px', 'flex-shrink': '0' } }, CAT_META[f.category]?.label || '其他'),
                          h('span', { class: 'mono', style: { color: 'var(--ink)', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }, title: f.file }, f.file),
                        ]),
                        f.localDrift ? h('span', { class: 'text-muted' }, '本地差异') : (f.additions || f.deletions)
                          ? h('span', { class: 'mono tabular', style: { 'flex-shrink': '0', 'font-size': '11px' } }, [
                              h('span', { style: { color: 'var(--emerald)', 'margin-right': '4px' } }, `+${f.additions}`),
                              h('span', { style: { color: 'var(--rose)' } }, `-${f.deletions}`),
                            ])
                          : null,
                      ]))
                    ),
                  ]),
                ]),
              ]),
            ])
          : null,

        // 6. Balanced 2-Column Lower Workspace: Strategy & Automation (Left) | Version History & Snapshots (Right)
        h('div', { class: 'grid-2', style: { gap: '14px', 'align-items': 'start' } }, [
          // Left Card: Update Source, Proxy & Automation Strategy
          h('section', { class: 'cph-cfg-card' }, [
            h('div', { class: 'cph-cfg-head' }, [
              h('div', null, [
                h('div', { class: 'cph-cfg-title' }, '更新策略、代理通道与自动巡检'),
                h('div', { class: 'cph-cfg-sub' }, '配置 GitHub 仓库、拉取代理节点、定时检测周期与安全门禁'),
              ]),
              h('button', {
                type: 'button',
                class: 'btn sm',
                onClick: () => loadWatchdogLogs(true),
              }, '看门狗日志'),
            ]),
            h('div', { class: 'cph-cfg-body', style: { gap: '12px' } }, [
              h('div', { class: 'grid-2', style: { gap: '10px' } }, [
                h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                  h('label', null, 'GitHub 仓库 (owner/repo)'),
                  h('input', {
                    type: 'text',
                    class: 'input mono',
                    value: updForm.value.repo,
                    onInput: (e) => { formDirty.value = true; updForm.value.repo = e.target.value; },
                  }),
                ]),
                h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                  h('label', null, '追踪分支'),
                  h('input', {
                    type: 'text',
                    class: 'input mono',
                    value: updForm.value.branch,
                    onInput: (e) => { formDirty.value = true; updForm.value.branch = e.target.value; },
                  }),
                ]),
              ]),
              h('div', { class: 'grid-2', style: { gap: '10px' } }, [
                h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                  h('label', null, 'Git Remote 名称'),
                  h('input', {
                    type: 'text',
                    class: 'input mono',
                    value: updForm.value.remote,
                    onInput: (e) => { formDirty.value = true; updForm.value.remote = e.target.value; },
                  }),
                ]),
                h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                  h('label', null, '拉取网络通道'),
                  h('select', {
                    class: 'select',
                    value: updForm.value.proxyId,
                    onChange: (e) => { formDirty.value = true; updForm.value.proxyId = e.target.value; },
                  }, [
                    h('option', { value: '' }, '直连 GitHub (SSH / 直连)'),
                    ...updProxies.value.map((px) => h('option', { key: px.id, value: px.id }, `${px.label || px.host}${px.exitRegion ? ` · ${px.exitRegion}` : ''}`)),
                  ]),
                ]),
              ]),
              h('div', { class: 'grid-2', style: { gap: '10px' } }, [
                h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                  h('label', null, '后台定时自动巡检'),
                  h('select', {
                    class: 'select',
                    value: String(updForm.value.autoCheckIntervalMin),
                    onChange: (e) => { formDirty.value = true; updForm.value.autoCheckIntervalMin = Number(e.target.value); },
                  }, [
                    h('option', { value: '0' }, '关闭自动巡检（仅手动）'),
                    h('option', { value: '30' }, '每 30 分钟检测一次'),
                    h('option', { value: '120' }, '每 2 小时检测一次'),
                    h('option', { value: '360' }, '每 6 小时检测一次（推荐）'),
                    h('option', { value: '720' }, '每 12 小时检测一次'),
                    h('option', { value: '1440' }, '每 24 小时检测一次'),
                  ]),
                ]),
                h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                  h('label', null, '重启前排空在途流上限 (0–60 秒)'),
                  h('input', {
                    type: 'number',
                    min: 0,
                    max: 60,
                    class: 'input tabular',
                    value: updForm.value.autoDrainSec,
                    onInput: (e) => { formDirty.value = true; updForm.value.autoDrainSec = e.target.value === '' ? '' : Number(e.target.value); },
                  }),
                ]),
              ]),
              h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '8px', padding: '10px 12px', 'border-radius': '8px', background: 'var(--surface-subtle)', border: '1px solid var(--border)' } }, [
                h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '10px', 'flex-wrap': 'nowrap' } }, [
                  h('div', null, [
                    h('div', { style: { 'font-size': '12.5px', 'font-weight': '600', color: 'var(--ink)' } }, '发现新版本自动推送 Webhook 告警'),
                    h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '复用系统设置中的飞书 / 钉钉 / Telegram Webhook，按 Commit 去重防刷屏'),
                  ]),
                  h('button', {
                    type: 'button',
                    class: wt(['cph-switch', { on: updForm.value.notifyWebhook }]),
                    role: 'switch',
                    'aria-checked': updForm.value.notifyWebhook,
                    onClick: () => { formDirty.value = true; updForm.value.notifyWebhook = !updForm.value.notifyWebhook; },
                  }, [h('span', { class: 'cph-switch-dot' })]),
                ]),
                h('div', { style: { height: '1px', background: 'var(--border-subtle)' } }),
                h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '10px', 'flex-wrap': 'nowrap' } }, [
                  h('div', null, [
                    h('div', { style: { 'font-size': '12.5px', 'font-weight': '600', color: 'var(--ink)' } }, '重启前运行完整 Smoke 回归门禁'),
                    h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '额外运行全部回归测试（多耗时约 25s），适合对稳定性要求极高的生产场景'),
                  ]),
                  h('button', {
                    type: 'button',
                    class: wt(['cph-switch', { on: updForm.value.runSmokeTest }]),
                    role: 'switch',
                    'aria-checked': updForm.value.runSmokeTest,
                    onClick: () => { formDirty.value = true; updForm.value.runSmokeTest = !updForm.value.runSmokeTest; },
                  }, [h('span', { class: 'cph-switch-dot' })]),
                ]),
              ]),
              h('label', { class: 'row', style: { gap: '8px', flexWrap: 'wrap' } }, [
                h('input', { type: 'checkbox', disabled: !canAutoInstall(updForm.value), checked: canAutoInstall(updForm.value) && !!updForm.value.autoInstall, onChange: e => {
                  if (e.target.checked && !cphConfirmDanger('确定允许服务器自动安装默认仓库 main 分支的新版本并重启吗？仅空闲、预检通过且不涉及依赖或服务配置变更时执行，保存后生效。')) { e.target.checked = false; return; }
                  formDirty.value = true; updForm.value.autoInstall = e.target.checked;
                }}), '空闲时自动安装新版（仅默认仓库 main 分支且开启定时检查时可用，强制备份与完整测试）',
              ]),
              (() => {
                const st = updStatus.value || {};
                const a = st.automation || {};
                const last = st.autoDecision;
                return h('div', { class:'text-muted', style:{fontSize:'12px',lineHeight:'1.8'} }, [
                  h('div', null, st.config?.autoInstall ? '自动安装已启用 · 仅在网关和后台任务空闲时切换' : '自动安装未开启 · 不会自动重启项目'),
                  st.local?.dirtyFiles?.length ? h('div', null, '自动安装已暂停。请检查更新，核对差异后手动备份并修复。') : null,
                  h('div', null, `网关在途 ${a.active || 0} · 排队 ${a.queued || 0} · 定时计划 ${a.scheduled || 0} · 活动执行中 ${a.running || 0} · 准备中 ${a.preparing || 0} · 等待重试 ${a.retries || 0}`),
                  a.nextAt ? h('div',null,`下次签到或活动：${fmtTimeBj(a.nextAt)}`) : null,
                  h('div', null, `本次启动后最近自动检测成功：${st.lastAutoCheckAt ? fmtTimeBj(st.lastAutoCheckAt) : '暂无记录'} · 连续执行异常 ${st.autoFailures ?? 0} 次`),
                  last ? h('div',null,`${fmtTimeBj(last.at)} · ${last.message}`) : null,
                ]);
              })(),
              h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap' } }, [
                h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } },
                  updStatus.value?.autoCheckNextAt ? `下次自动巡检：${fmtTimeBj(updStatus.value.autoCheckNextAt)}` : '自动巡检未开启'),
                h('div', { class: 'row', style: { gap: '6px' } }, [
                  formDirty.value ? h('span', { class: 'pill amber' }, '有未保存修改') : null,
                  h('button', { type: 'button', class: 'btn sm', disabled: !formDirty.value, onClick: () => syncFormFromConfig(updStatus.value?.config) }, '还原'),
                  h('button', { type: 'button', class: 'btn primary sm', disabled: savingUpdCfg.value || !formDirty.value, title: formDirty.value ? '' : '无修改，无需保存', onClick: saveUpdateConfigNow }, savingUpdCfg.value ? '保存中...' : '保存更新策略'),
                ]),
              ]),
            ]),
          ]),

          // Right Card: Version History, Audit Log & Pre-Update Snapshots (3-in-1 segmented card)
          h('section', { class: 'cph-cfg-card' }, [
            h('div', { class: 'cph-cfg-head' }, [
              h('div', { class: 'cph-cfg-title' }, '版本历史与快照回退'),
              h('div', { class: 'segmented' }, [
                h('button', { type: 'button', class: wt(['seg-btn', { active: historyTab.value === 'commits' }]), onClick: () => { historyTab.value = 'commits'; } }, `本地提交 (${recentCommits.value.length})`),
                h('button', { type: 'button', class: wt(['seg-btn', { active: historyTab.value === 'history' }]), onClick: () => { historyTab.value = 'history'; } }, `更新记录 (${updHistory.value.length})`),
                h('button', { type: 'button', class: wt(['seg-btn', { active: historyTab.value === 'backups' }]), onClick: () => { historyTab.value = 'backups'; void loadSnapshots(); } }, `热备快照 (${updSnapshots.value.length})`),
              ]),
            ]),
            h('div', { class: 'cph-cfg-body', style: { gap: '8px' } }, [
              // Tab A: Local Git Commits
              historyTab.value === 'commits'
                ? (recentCommits.value.length === 0
                    ? h('div', { class: 'text-muted', style: { 'font-size': '12.5px', padding: '18px 0', 'text-align': 'center' } }, '当前部署目录无本地 Git 提交历史')
                    : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px', 'max-height': '398px', 'overflow-y': 'auto' } },
                        recentCommits.value.map((c) => {
                          const isCurrent = c.sha === updLocal.value.commitSha;
                          return h('div', {
                            key: c.sha,
                            style: {
                              padding: '8px 10px',
                              'border-radius': '8px',
                              border: `1px solid ${isCurrent ? 'var(--accent-border)' : 'var(--border)'}`,
                              background: isCurrent ? 'var(--accent-soft)' : 'var(--surface-subtle)',
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              gap: '8px',
                              'flex-wrap': 'wrap',
                            },
                          }, [
                            h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '3px', flex: '1', 'min-width': '180px' } }, [
                              h('div', { class: 'row', style: { gap: '6px', 'align-items': 'center' } }, [
                                h('a', {
                                  href: `https://github.com/${updConfig.value.repo}/commit/${c.sha}`,
                                  target: '_blank',
                                  rel: 'noopener noreferrer',
                                  class: wt(['pill mono', isCurrent ? 'blue' : '']),
                                  style: { 'font-size': '10.5px', 'text-decoration': 'none' },
                                }, c.shortSha),
                                isCurrent ? h('span', { class: 'pill green', style: { 'font-size': '10px' } }, '当前运行') : null,
                                h('span', { class: 'text-muted mono', style: { 'font-size': '11px' } }, fmtTimeBj(c.date)),
                              ]),
                              h('div', { style: { 'font-size': '12px', color: 'var(--ink)', 'font-weight': isCurrent ? '600' : '400', 'word-break': 'break-word' } }, c.message),
                            ]),
                            !isCurrent
                              ? h('button', {
                                  type: 'button',
                                  class: 'btn sm',
                                  disabled: isJobBusy.value || applyingUpd.value,
                                  onClick: () => triggerRollback(c.sha, c.shortSha, c.message),
                                }, '回退')
                              : null,
                          ]);
                        })
                      ))
                : null,

              // Tab B: Online Update & Rollback Audit History
              historyTab.value === 'history'
                ? (updHistory.value.length === 0
                    ? h('div', { class: 'text-muted', style: { 'font-size': '12.5px', padding: '18px 0', 'text-align': 'center' } }, '尚无通过控制台触发的在线更新或回滚记录。')
                    : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px', 'max-height': '398px', 'overflow-y': 'auto' } },
                        updHistory.value.slice(0, 12).map((item) => {
                          const targetRbSha = item.fromSha && item.fromSha !== updLocal.value.commitSha
                            ? item.fromSha
                            : (item.toSha && item.toSha !== updLocal.value.commitSha ? item.toSha : '');
                          const targetRbShort = targetRbSha ? targetRbSha.slice(0, 7) : '';
                          return h('div', {
                            key: item.id,
                            style: {
                              padding: '8px 10px',
                              'border-radius': '8px',
                              border: '1px solid var(--border)',
                              background: 'var(--surface-subtle)',
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              gap: '8px',
                              'flex-wrap': 'wrap',
                            },
                          }, [
                            h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '3px', flex: '1', 'min-width': '180px' } }, [
                              h('div', { class: 'row', style: { gap: '6px', 'align-items': 'center' } }, [
                                h('span', { class: wt(['pill', item.action === 'rollback' ? 'amber' : 'blue']), style: { 'font-size': '10px' } }, item.action === 'rollback' ? '回滚' : '热更新'),
                                item.outcome === 'rolled_back' || item.outcome === 'failed'
                                  ? h('span', { class: wt(['pill', item.outcome === 'rolled_back' ? 'amber' : 'red']), style: { 'font-size': '10px' }, title: item.error || '' }, item.outcome === 'rolled_back' ? '已自动回滚' : '重启失败')
                                  : null,
                                h('span', { class: 'mono', style: { 'font-size': '12px', 'font-weight': '600', color: 'var(--ink)' } }, `${item.fromShortSha} → ${item.toShortSha}`),
                                item.durationMs ? h('span', { class: 'text-muted mono', style: { 'font-size': '10.5px' } }, `${(item.durationMs / 1000).toFixed(1)}s`) : null,
                              ]),
                              item.commitMessage ? h('div', { style: { 'font-size': '12px', color: 'var(--ink-secondary)', 'word-break': 'break-word' } }, item.commitMessage) : null,
                              h('div', { class: 'text-muted mono', style: { 'font-size': '10.5px' } }, `${fmtTimeBj(item.at)}${item.backupFile ? ` · 热备 ${item.backupFile}` : ''}`),
                            ]),
                            targetRbSha
                              ? h('button', {
                                  type: 'button',
                                  class: 'btn sm',
                                  disabled: isJobBusy.value || applyingUpd.value,
                                  onClick: () => triggerRollback(targetRbSha, targetRbShort, item.commitMessage),
                                }, `切回 ${targetRbShort}`)
                              : null,
                          ]);
                        })
                      ))
                : null,

              // Tab C: SQLite Hot-Backup Snapshots
              historyTab.value === 'backups'
                ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '8px' } }, [
                    h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px' } }, [
                      h('span', { class: 'text-muted', style: { 'font-size': '12px' } }, '每次在线更新/回滚前自动执行 VACUUM INTO 热备（保留最新 5 份）'),
                      h('button', { type: 'button', class: 'btn primary sm', disabled: creatingSnap.value, onClick: createSnapshotQuick }, creatingSnap.value ? '热备中...' : '立即生成热备'),
                    ]),
                    updSnapshots.value.length === 0
                      ? h('div', { class: 'text-muted', style: { 'font-size': '12.5px', padding: '14px 0', 'text-align': 'center' } }, '暂无本地 SQLite 热备文件')
                      : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '5px', 'max-height': '310px', 'overflow-y': 'auto' } },
                          updSnapshots.value.slice(0, 12).map((it) => h('div', {
                            key: it.fileName,
                            class: 'row',
                            style: { 'justify-content': 'space-between', gap: '8px', padding: '7px 10px', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)', 'font-size': '12px' },
                          }, [
                            h('div', { class: 'row', style: { gap: '6px', 'min-width': '0' } }, [
                              it.fileName.includes('pre-update') || it.fileName.includes('pre-rollback')
                                ? h('span', { class: 'pill purple', style: { 'font-size': '9.5px' } }, '更新前热备')
                                : h('span', { class: 'pill green', style: { 'font-size': '9.5px' } }, '定时快照'),
                              h('span', { class: 'mono', style: { color: 'var(--ink)', 'font-weight': '600', 'word-break': 'break-all' } }, it.fileName),
                            ]),
                            h('div', { class: 'row', style: { gap: '8px', 'flex-shrink': '0' } }, [
                              h('span', { class: 'pill blue tabular', style: { 'font-size': '10.5px' } }, fmtBytes(it.sizeBytes)),
                              h('span', { class: 'text-muted mono', style: { 'font-size': '11px' } }, fmtTimeBj(it.createdAt)),
                            ]),
                          ]))
                        ),
                  ])
                : null,
            ]),
          ]),
        ]),

        // Native In-Page Confirmation Modal
        confirmModal.value
          ? h('div', {
              class: 'modal-mask',
              onClick: (ev) => { if (ev.target === ev.currentTarget) confirmModal.value = null; },
            }, [
              h('div', { class: 'modal-box', style: { 'max-width': '480px' } }, [
                h('div', { class: 'modal-header' }, [
                  h('div', { class: 'modal-title' }, confirmModal.value.title),
                  h('button', { type: 'button', class: 'btn ghost sm', onClick: () => { confirmModal.value = null; } }, '关闭'),
                ]),
                h('div', { class: 'text-muted', style: { 'font-size': '12.5px', 'margin-bottom': '12px' } }, confirmModal.value.subtitle),
                h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px', padding: '10px 12px', 'border-radius': '8px', background: 'var(--surface-subtle)', border: '1px solid var(--border)', 'margin-bottom': '16px', 'font-size': '12.5px', color: 'var(--ink)' } },
                  (confirmModal.value.bullets || []).map((b, idx) => h('div', { key: idx }, `• ${b}`))
                ),
                h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '8px' } }, [
                  h('button', { type: 'button', class: 'btn sm', onClick: () => { confirmModal.value = null; } }, '取消'),
                  h('button', {
                    type: 'button',
                    class: wt(['btn sm', confirmModal.value.danger ? 'danger' : 'primary']),
                    onClick: () => confirmModal.value?.onConfirm?.(),
                  }, confirmModal.value.confirmText || '确认执行'),
                ]),
              ]),
            ])
          : null,
      ]);
    },
  });
}

export function create_SettingsSystemOpsPanel() {
  const R = globalThis.__CPH_RUNTIME__;
  const { defineComponent, ref, computed, onMounted, createVNode: h, normalizeClass: wt } = R.vue;

  function fmtTimeBj(ts) {
    if (!ts) return '尚未检测';
    const d = new Date(Number(ts) + 8 * 3600_000);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  }
  function fmtMb(bytes) {
    const n = Number(bytes || 0);
    if (n <= 0) return '0 KB';
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  return defineComponent({
    name: 'SettingsSystemOpsPanel',
    emits: ['notify'],
    setup(_props, { emit }) {
      const verSnap = ref({ lastFullSyncAt: null, clients: {} });
      const loadingVer = ref(true);
      const refreshingVer = ref(false);

      const snapData = ref({ dir: null, items: [], credentialEncryption: { enabled: false, totalAccounts: 0, encryptedCount: 0, plaintextCount: 0 } });
      const loadingSnap = ref(true);
      const creatingSnap = ref(false);
      const migratingEnc = ref(false);

      const clientRows = computed(() => Object.entries(verSnap.value?.clients || {}).map(([key, info]) => ({ key, ...info })));
      const encInfo = computed(() => snapData.value?.credentialEncryption || { enabled: false, totalAccounts: 0, encryptedCount: 0, plaintextCount: 0 });

      async function loadVersions() {
        loadingVer.value = true;
        try {
          verSnap.value = await R.apiFetch('/api/global/client-versions');
        } catch (err) {
          emit('notify', err?.message || '加载伪装版本信息失败', 'error');
        } finally {
          loadingVer.value = false;
        }
      }

      async function refreshVersionsNow() {
        if (refreshingVer.value) return;
        refreshingVer.value = true;
        try {
          const res = await R.apiFetch('/api/global/client-versions/refresh', { method: 'POST', body: '{}', timeoutMs: 30000 });
          verSnap.value = { lastFullSyncAt: res.lastFullSyncAt, clients: res.clients || {} };
          emit('notify', `伪装版本检测完成：成功 ${res.okCount || 0}/${res.checkedCount || 0}，发现 ${res.updatedCount || 0} 项更新（显式刷新会直接热应用）`);
        } catch (err) {
          emit('notify', err?.message || '刷新伪装版本失败', 'error');
        } finally {
          refreshingVer.value = false;
        }
      }

      async function loadSnapshots() {
        loadingSnap.value = true;
        try {
          snapData.value = await R.apiFetch('/api/backup/snapshots');
        } catch (err) {
          emit('notify', err?.message || '加载热备快照列表失败', 'error');
        } finally {
          loadingSnap.value = false;
        }
      }

      async function createSnapshotNow() {
        if (creatingSnap.value) return;
        creatingSnap.value = true;
        try {
          const res = await R.apiFetch('/api/backup/snapshot', { method: 'POST', body: '{}', timeoutMs: 60000 });
          if (res?.ok) {
            emit('notify', `已生成 SQLite 一致性热备：${res.fileName}（${fmtMb(res.sizeBytes)}）`);
            await loadSnapshots();
          } else {
            emit('notify', res?.skipped ? `已跳过热备 (${res.skipped})` : '热备未执行', 'warn');
          }
        } catch (err) {
          emit('notify', err?.message || '热备生成失败', 'error');
        } finally {
          creatingSnap.value = false;
        }
      }

      async function migrateEncryptionNow() {
        if (migratingEnc.value) return;
        migratingEnc.value = true;
        try {
          const res = await R.apiFetch('/api/backup/encrypt-credentials', { method: 'POST', body: '{}' });
          emit('notify', `凭证加密迁移完成：新加密 ${res.migrated || 0} 个，已加密 ${res.alreadyEncrypted || 0} 个`);
          await loadSnapshots();
        } catch (err) {
          emit('notify', err?.message || '凭证加密迁移失败', 'error');
        } finally {
          migratingEnc.value = false;
        }
      }

      onMounted(() => {
        loadVersions();
        loadSnapshots();
      });

      return () => h('div', { style: { 'grid-column': '1 / -1', display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
        h('section', { class: 'cph-cfg-card' }, [
          h('div', { class: 'cph-cfg-head' }, [
            h('div', null, [
              h('div', { class: 'cph-cfg-title' }, '客户端伪装版本自动同步'),
              h('div', { class: 'cph-cfg-sub' }, `每 12 小时静默探测 11 个官方发布源并记录新版本（不自动改写运行时伪装头）· 上次同步：${fmtTimeBj(verSnap.value?.lastFullSyncAt)}`),
            ]),
            h('button', { type: 'button', class: 'btn primary sm', disabled: refreshingVer.value || loadingVer.value, onClick: refreshVersionsNow }, refreshingVer.value ? '检测中...' : '立即检测官方最新版'),
          ]),
          h('div', { class: 'cph-cfg-body' }, [
            clientRows.value.length === 0
              ? h('div', { class: 'text-muted', style: { 'font-size': '12px' } }, loadingVer.value ? '正在加载版本状态...' : '暂无版本数据')
              : h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fill, minmax(220px, 1fr))', gap: '8px' } },
                  clientRows.value.map((c) => h('div', {
                    key: c.key,
                    style: { padding: '8px 10px', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)' },
                  }, [
                    h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px' } }, [
                      h('strong', { style: { 'font-size': '12.5px', color: 'var(--ink)' } }, c.label || c.key),
                      h('span', { class: wt(['pill', c.lastOk === false ? 'red' : c.upgraded ? 'blue' : 'green']), style: { 'font-size': '10.5px' } },
                        c.lastOk === false ? '探测异常' : c.upgraded ? '已热升级' : '已对齐'),
                    ]),
                    h('div', { class: 'mono', style: { 'font-size': '12px', 'margin-top': '4px', color: 'var(--ink)' } }, `v${c.activeVersion}${c.upgraded ? ` (内置 ${c.defaultVersion})` : ''}`),
                    h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } }, c.lastError ? `错误：${c.lastError}` : `检测：${fmtTimeBj(c.checkedAt)}`),
                  ]))
                ),
          ]),
        ]),

        h('section', { class: 'cph-cfg-card' }, [
          h('div', { class: 'cph-cfg-head' }, [
            h('div', null, [
              h('div', { class: 'cph-cfg-title' }, 'SQLite 自动热备快照与凭证加密'),
              h('div', { class: 'cph-cfg-sub' }, '每日 03:30 自动执行 VACUUM INTO 在线热备（默认保留 7 天 / 至少 3 份）'),
            ]),
            h('div', { class: 'row', style: { gap: '6px' } }, [
              h('button', { type: 'button', class: 'btn sm', onClick: () => { if (typeof window !== 'undefined') window.location.hash = '#settings/oss'; } }, '配置 OSS 云备份'),
              h('button', { type: 'button', class: 'btn sm', disabled: loadingSnap.value, onClick: loadSnapshots }, '刷新'),
              h('button', { type: 'button', class: 'btn primary sm', disabled: creatingSnap.value, onClick: createSnapshotNow }, creatingSnap.value ? '热备中...' : '立即生成热备'),
            ]),
          ]),
          h('div', { class: 'cph-cfg-body', style: { display: 'flex', 'flex-direction': 'column', gap: '10px' } }, [
            h('div', {
              class: 'row',
              style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap', padding: '8px 10px', 'border-radius': '8px', background: 'var(--surface-subtle)', border: '1px solid var(--border)' },
            }, [
              h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                h('span', { class: wt(['pill', encInfo.value.enabled ? 'green' : 'amber']) }, encInfo.value.enabled ? '凭证静态加密：AES-256-GCM 已启用' : '凭证静态加密：未启用（明文存储）'),
                h('span', { class: 'text-muted', style: { 'font-size': '12px' } },
                  encInfo.value.enabled
                    ? `已加密 ${encInfo.value.encryptedCount}/${encInfo.value.totalAccounts} 个账号`
                    : '在环境变量设置 CREDENTIAL_MASTER_KEY 后重启即可启用透明加密'),
              ]),
              encInfo.value.enabled && encInfo.value.plaintextCount > 0
                ? h('button', { type: 'button', class: 'btn sm primary', disabled: migratingEnc.value, onClick: migrateEncryptionNow }, migratingEnc.value ? '迁移中...' : `迁移加密剩余 ${encInfo.value.plaintextCount} 个明文号`)
                : null,
            ]),
            (snapData.value?.items || []).length === 0
              ? h('div', { class: 'text-muted', style: { 'font-size': '12px' } }, loadingSnap.value ? '正在加载热备快照清单…' : '暂无本地热备文件，点击右上角「立即生成热备」可马上创建首份一致性快照。')
              : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px' } },
                  (snapData.value.items || []).slice(0, 10).map((it) => h('div', {
                    key: it.fileName,
                    class: 'row',
                    style: { 'justify-content': 'space-between', padding: '6px 10px', border: '1px solid var(--border)', 'border-radius': '6px', 'font-size': '12px' },
                  }, [
                    h('span', { class: 'mono', style: { color: 'var(--ink)', 'font-weight': '600' } }, it.fileName),
                    h('div', { class: 'row', style: { gap: '10px' } }, [
                      h('span', { class: 'pill blue tabular', style: { 'font-size': '11px' } }, fmtMb(it.sizeBytes)),
                      h('span', { class: 'text-muted mono', style: { 'font-size': '11.5px' } }, fmtTimeBj(it.createdAt)),
                    ]),
                  ]))
                ),
          ]),
        ]),
      ]);
    },
  });
}

export async function fetchNextProxyPreview(channelId) {
  const R = globalThis.__CPH_RUNTIME__;
  if (!R?.apiFetch) return null;
  const qs = channelId ? `?channelId=${encodeURIComponent(String(channelId))}` : '';
  return R.apiFetch(`/api/proxies/next${qs}`);
}

export function formatAutoProxyLabel(hint, prefix = '本次') {
  if (!hint) return '自动轮询代理（本反代独立轮询）';
  if (hint.capReached) {
    return `自动轮询代理（已满 ${hint.maxAccountsPerProxy}/${hint.maxAccountsPerProxy}）`;
  }
  const px = hint.nextProxy || (hint.label ? hint : null);
  if (!px) return '自动轮询代理（本反代独立轮询）';
  const capSuffix = hint.maxAccountsPerProxy ? ` (${hint.proxyBoundInChannel ?? 0}/${hint.maxAccountsPerProxy})` : '';
  return `自动轮询代理 · ${px.label}${capSuffix}`;
}

export function create_AccountCredentialModal() {
  const R = globalThis.__CPH_RUNTIME__;
  const { defineComponent, ref, computed, watch, createVNode: h, normalizeClass: wt } = R.vue;
  const Icon = R.Icon;

  return defineComponent({
    name: 'AccountCredentialModal',
    props: {
      mode: { type: String, default: '' },
      channelId: { type: String, required: true },
      channelName: { type: String, default: '' },
      account: { type: Object, default: null },
      proxies: { type: Array, default: () => [] },
    },
    emits: ['close', 'imported', 'notify'],
    setup(props, { emit }) {
      const loadingExport = ref(false);
      const exportError = ref('');
      const exportData = ref(null);
      const copied = ref(false);

      const importText = ref('');
      const customName = ref('');
      const proxyMode = ref('auto');
      const proxyId = ref('');
      const onDuplicate = ref('create');
      const importing = ref(false);
      const dragOver = ref(false);
      const nextProxyHint = ref(null);
      const fileInputRef = ref(null);

      async function loadNextProxy() {
        try {
          const res = await fetchNextProxyPreview(props.channelId);
          nextProxyHint.value = res || null;
        } catch {
          nextProxyHint.value = null;
        }
      }

      async function loadExport() {
        if (!props.account?.id) return;
        loadingExport.value = true;
        exportError.value = '';
        exportData.value = null;
        try {
          exportData.value = await R.apiFetch(`/api/channels/${encodeURIComponent(props.channelId)}/accounts/${encodeURIComponent(props.account.id)}/export-credential`);
        } catch (err) {
          exportError.value = err?.message || '导出账号凭证失败';
        } finally {
          loadingExport.value = false;
        }
      }

      watch(
        () => [props.mode, props.channelId, props.account?.id],
        ([m]) => {
          copied.value = false;
          if (m === 'export') {
            void loadExport();
          } else if (m === 'import') {
            importText.value = '';
            customName.value = '';
            onDuplicate.value = 'create';
            const hasPx = Array.isArray(props.proxies) && props.proxies.length > 0;
            proxyMode.value = hasPx ? 'auto' : 'direct';
            proxyId.value = '';
            if (hasPx) void loadNextProxy();
          }
        },
        { immediate: true },
      );

      const formattedExportJson = computed(() => (exportData.value?.bundle ? JSON.stringify(exportData.value.bundle, null, 2) : ''));

      async function copyExportJson() {
        if (!formattedExportJson.value) return;
        const ok = await R.copyToClipboard(formattedExportJson.value);
        emit('notify', ok ? '已复制完整账号凭证 JSON（不含代理信息）' : '复制失败，请手动全选复制', ok ? 'info' : 'error');
        if (ok) {
          copied.value = true;
          setTimeout(() => { copied.value = false; }, 1800);
        }
      }

      function downloadExportJson() {
        if (!formattedExportJson.value) return;
        const blob = new Blob([formattedExportJson.value], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = exportData.value?.fileName || `cph-cred-${props.channelId}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        emit('notify', `已下载凭证文件 ${a.download}`);
      }

      function readJsonFile(file) {
        if (!file) return;
        if (file.size > 5 * 1024 * 1024) {
          emit('notify', '凭证文件过大（上限 5MB）', 'error');
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          importText.value = String(reader.result || '').trim();
        };
        reader.onerror = () => emit('notify', '读取凭证文件失败', 'error');
        reader.readAsText(file, 'utf-8');
      }

      const importPreview = computed(() => {
        const raw = importText.value.trim();
        if (!raw) return null;
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return { valid: false, error: 'JSON 格式不完整或存在语法错误，请粘贴完整导出的凭证 JSON' };
        }
        if (!parsed || typeof parsed !== 'object') {
          return { valid: false, error: '凭证内容必须是 JSON 对象或数组' };
        }
        const items = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed.accounts) && parsed.format !== 'cph-account-credential'
            ? parsed.accounts
            : [parsed];
        if (items.length === 0) return { valid: false, error: '凭证数组为空' };
        const first = items[0] || {};
        const isBundle = first.format === 'cph-account-credential' || Boolean(first.account?.credentials);
        const srcCid = typeof first.channelId === 'string' && first.channelId.trim() ? first.channelId.trim() : null;
        const mismatch = items.find((it) => it && typeof it.channelId === 'string' && it.channelId.trim() && it.channelId.trim() !== props.channelId);
        if (mismatch) {
          return {
            valid: false,
            error: `渠道不匹配：该凭证属于「${mismatch.channelName || mismatch.channelId} (${mismatch.channelId})」，请切换到对应反代专区后导入`,
          };
        }
        const credObj = isBundle ? (first.account?.credentials || {}) : (first.credentials || first);
        const keys = credObj && typeof credObj === 'object' ? Object.keys(credObj).filter(Boolean) : [];
        const hasFp = isBundle && first.account?.fingerprint && Object.keys(first.account.fingerprint).length > 0;
        return {
          valid: keys.length > 0,
          error: keys.length > 0 ? '' : '未检测到有效凭据字段',
          count: items.length,
          isBundle,
          channelId: srcCid || props.channelId,
          accountName: isBundle ? (first.account?.name || '') : (first.name || ''),
          keyCount: keys.length,
          sampleKeys: keys.slice(0, 6),
          hasFp,
        };
      });

      async function submitImport() {
        if (importing.value) return;
        const raw = importText.value.trim();
        if (!raw) {
          emit('notify', '请先粘贴凭证 JSON 或上传 .json 文件', 'error');
          return;
        }
        if (importPreview.value && !importPreview.value.valid) {
          emit('notify', importPreview.value.error || '凭证格式无效', 'error');
          return;
        }
        importing.value = true;
        try {
          const res = await R.apiFetch(`/api/channels/${encodeURIComponent(props.channelId)}/accounts/import-credential`, {
            method: 'POST',
            body: JSON.stringify({
              payload: raw,
              name: customName.value.trim() || undefined,
              proxyMode: proxyMode.value,
              proxyId: proxyMode.value === 'bound' ? proxyId.value : null,
              onDuplicate: onDuplicate.value,
            }),
          });
          const parts = [];
          if (res.importedCount > 0) parts.push(`新增 ${res.importedCount} 个`);
          if (res.updatedCount > 0) parts.push(`更新 ${res.updatedCount} 个`);
          if (res.skippedCount > 0) parts.push(`跳过 ${res.skippedCount} 个`);
          if (res.errorCount > 0) parts.push(`失败 ${res.errorCount} 个${res.errors?.[0] ? `（${res.errors[0]}）` : ''}`);
          const pxSummary = Array.isArray(res.assignedProxies) && res.assignedProxies.length > 0
            ? ` · 代理: ${res.assignedProxies.slice(0, 2).map((p) => p.proxyLabel).join(', ')}${res.assignedProxies.length > 2 ? ' 等' : ''}`
            : '';
          emit('notify', `凭证导入完成（${parts.join(' / ') || '无变更'}）${pxSummary}`, res.errorCount > 0 ? 'warn' : 'info');
          emit('imported', res);
          emit('close');
        } catch (err) {
          emit('notify', err?.message || '导入凭证失败', 'error');
        } finally {
          importing.value = false;
        }
      }

      return () => {
        if (!props.mode) return null;
        const isExport = props.mode === 'export';
        const pxList = Array.isArray(props.proxies) ? props.proxies : [];
        return h('div', {
          class: 'modal-mask',
          onClick: (ev) => { if (ev.target === ev.currentTarget) emit('close'); },
        }, [
          h('div', { class: 'modal-box', style: { 'max-width': '620px', width: '94vw' } }, [
            h('div', { class: 'modal-header' }, [
              h('div', { class: 'modal-title' }, isExport
                ? `导出账号凭证 — ${props.account?.name || ''}`
                : `导入 ${props.channelName || props.channelId} 账号凭证`),
              h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': '关闭', onClick: () => emit('close') }, [h(Icon, { name: 'close', size: 16 })]),
            ]),
            isExport
              ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
                  h('div', {
                    style: {
                      padding: '10px 12px',
                      'border-radius': '8px',
                      background: 'var(--surface-subtle)',
                      border: '1px solid var(--border)',
                      'font-size': '12px',
                      color: 'var(--ink-secondary)',
                      'line-height': '1.55',
                    },
                  }, '导出的凭证包包含该账号完整访问令牌与绑定设备指纹，可直接发给他人导入任意同类反代实例。系统已自动剥离您的本地代理节点信息，不会泄露您的代理地址与密码。'),
                  loadingExport.value
                    ? h('div', { class: 'text-muted', style: { padding: '20px 0', 'text-align': 'center', 'font-size': '13px' } }, '正在生成便携凭证包…')
                    : exportError.value
                      ? h('div', { class: 'text-rose', style: { padding: '12px', border: '1px solid var(--border)', 'border-radius': '8px', 'font-size': '12.5px' } }, exportError.value)
                      : exportData.value
                        ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '10px' } }, [
                            h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                              h('span', { class: 'pill blue' }, props.channelName || props.channelId),
                              exportData.value.renewal?.badge ? h('span', { class: wt(['pill', exportData.value.renewal.renewable || exportData.value.renewal.status === 'permanent' ? 'green' : 'amber']) }, exportData.value.renewal.badge) : null,
                              h('span', { class: 'pill' }, `${(exportData.value.credentialKeys || []).length} 项凭证字段`),
                              exportData.value.hasFingerprint ? h('span', { class: 'pill' }, '含设备指纹') : null,
                              h('span', { class: 'pill green' }, '已剥离本地代理'),
                            ]),
                            h('textarea', {
                              class: 'textarea mono',
                              rows: 11,
                              readonly: true,
                              style: { 'font-size': '11.5px', 'line-height': '1.45', background: 'var(--surface-subtle)' },
                              value: formattedExportJson.value,
                            }),
                            h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap', 'margin-top': '2px' } }, [
                              h('span', { class: 'mono text-muted', style: { 'font-size': '11.5px' } }, exportData.value.fileName),
                              h('div', { class: 'row', style: { gap: '8px' } }, [
                                h('button', { type: 'button', class: 'btn sm', onClick: () => emit('close') }, '关闭'),
                                h('button', { type: 'button', class: 'btn sm', onClick: copyExportJson }, [
                                  h(Icon, { name: copied.value ? 'check' : 'copy', size: 13 }),
                                  copied.value ? ' 已复制' : ' 复制凭证 JSON',
                                ]),
                                h('button', { type: 'button', class: 'btn primary sm', onClick: downloadExportJson }, [
                                  h(Icon, { name: 'upload', size: 13 }),
                                  ' 下载 .json 文件',
                                ]),
                              ]),
                            ]),
                          ])
                        : null,
                ])
              : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
                  h('div', {
                    style: {
                      padding: '12px',
                      'border-radius': '8px',
                      border: dragOver.value ? '1.5px dashed var(--accent)' : '1px dashed var(--border)',
                      background: 'var(--surface-subtle)',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      gap: '10px',
                      'flex-wrap': 'wrap',
                    },
                    onDragover: (ev) => { ev.preventDefault(); dragOver.value = true; },
                    onDragleave: () => { dragOver.value = false; },
                    onDrop: (ev) => {
                      ev.preventDefault();
                      dragOver.value = false;
                      const f = ev.dataTransfer?.files?.[0];
                      if (f) readJsonFile(f);
                    },
                  }, [
                    h('div', { style: { 'font-size': '12px', color: 'var(--ink-secondary)' } }, '将导出的 .json 凭证文件拖到此处，或点击右侧选择文件（也支持直接粘贴下方 JSON）'),
                    h('input', {
                      ref: fileInputRef,
                      type: 'file',
                      accept: '.json,application/json,text/plain',
                      style: { display: 'none' },
                      onChange: (ev) => {
                        const f = ev.target?.files?.[0];
                        if (f) readJsonFile(f);
                        ev.target.value = '';
                      },
                    }),
                    h('button', { type: 'button', class: 'btn sm', onClick: () => fileInputRef.value?.click?.() }, [
                      h(Icon, { name: 'upload', size: 13 }),
                      ' 选择 .json 文件',
                    ]),
                  ]),
                  h('div', { class: 'field', style: { margin: 0 } }, [
                    h('label', null, '凭证 JSON 内容（支持单个/多个便携凭证包或平台原始 credentials.json）'),
                    h('textarea', {
                      class: 'textarea mono',
                      rows: 7,
                      style: { 'font-size': '11.5px' },
                      value: importText.value,
                      onInput: (ev) => { importText.value = ev.target.value; },
                      placeholder: '{"format":"cph-account-credential","version":1,"channelId":"' + props.channelId + '","account":{...}}',
                    }),
                  ]),
                  importPreview.value
                    ? h('div', {
                        style: {
                          padding: '8px 10px',
                          'border-radius': '8px',
                          border: '1px solid var(--border)',
                          background: importPreview.value.valid ? 'var(--surface-subtle)' : '#fef2f2',
                          'font-size': '12px',
                          color: importPreview.value.valid ? 'var(--ink)' : '#b91c1c',
                        },
                      }, importPreview.value.valid
                        ? `解析就绪：${importPreview.value.isBundle ? '标准凭证包' : '原始通道凭据'} · ${importPreview.value.count} 个账号${importPreview.value.accountName ? `（${importPreview.value.accountName}）` : ''} · ${importPreview.value.keyCount} 项字段${importPreview.value.hasFp ? ' · 含设备指纹' : ''}`
                        : importPreview.value.error)
                    : null,
                  h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(210px, 1fr))', gap: '10px' } }, [
                    h('div', { class: 'field', style: { margin: 0 } }, [
                      h('label', null, '自定义账号备注（可选）'),
                      h('input', {
                        class: 'input',
                        value: customName.value,
                        onInput: (ev) => { customName.value = ev.target.value; },
                        placeholder: importPreview.value?.accountName ? `默认沿用：${importPreview.value.accountName}` : '留空沿用原账号名称',
                      }),
                    ]),
                    h('div', { class: 'field', style: { margin: 0 } }, [
                      h('label', null, '出口代理分配'),
                      h('select', {
                        class: 'select',
                        value: proxyMode.value === 'auto' ? '__auto__' : (proxyMode.value === 'bound' ? proxyId.value : '__direct__'),
                        onChange: (ev) => {
                          const v = ev.target.value;
                          if (v === '__auto__') { proxyMode.value = 'auto'; proxyId.value = ''; }
                          else if (v === '__direct__') { proxyMode.value = 'direct'; proxyId.value = ''; }
                          else { proxyMode.value = 'bound'; proxyId.value = v; }
                        },
                      }, [
                        pxList.length > 0 ? h('option', { value: '__auto__' }, formatAutoProxyLabel(nextProxyHint.value)) : null,
                        h('option', { value: '__direct__' }, '服务器直连 (Direct)'),
                        ...pxList.map((px) => h('option', { key: px.id, value: px.id }, `[${px.protocol}] ${px.label}${px.exitIp ? ` · ${px.exitIp}` : ''}`)),
                      ]),
                    ]),
                  ]),
                  h('div', { class: 'field', style: { margin: 0 } }, [
                    h('label', null, '同凭证重复处理'),
                    h('select', {
                      class: 'select',
                      value: onDuplicate.value,
                      onChange: (ev) => { onDuplicate.value = ev.target.value; },
                    }, [
                      h('option', { value: 'create' }, '始终作为新账号导入'),
                      h('option', { value: 'update' }, '检测到同凭证时覆盖更新原账号'),
                      h('option', { value: 'skip' }, '检测到同凭证时自动跳过'),
                    ]),
                  ]),
                  h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '8px', 'margin-top': '4px' } }, [
                    h('button', { type: 'button', class: 'btn sm', onClick: () => emit('close') }, '取消'),
                    h('button', {
                      type: 'button',
                      class: 'btn primary sm',
                      disabled: importing.value || !importText.value.trim() || Boolean(importPreview.value && !importPreview.value.valid),
                      onClick: submitImport,
                    }, importing.value ? '正在导入…' : '确认导入凭证'),
                  ]),
                ]),
          ]),
        ]);
      };
    },
  });
}

export function create_SettingsOssBackupPanel() {
  const R = globalThis.__CPH_RUNTIME__;
  const { defineComponent, ref, computed, onMounted, createVNode: h, normalizeClass: wt } = R.vue;
  const Icon = R.Icon;

  const PROVIDERS = [
    { id: 'aliyun', label: '阿里云 OSS', endpoint: 'https://oss-cn-hangzhou.aliyuncs.com', region: 'cn-hangzhou', pathStyle: false },
    { id: 'cos', label: '腾讯云 COS', endpoint: 'https://cos.ap-guangzhou.myqcloud.com', region: 'ap-guangzhou', pathStyle: false },
    { id: 'r2', label: 'Cloudflare R2', endpoint: 'https://<account-id>.r2.cloudflarestorage.com', region: 'auto', pathStyle: true },
    { id: 'minio', label: 'MinIO / RustFS', endpoint: 'http://127.0.0.1:9000', region: 'us-east-1', pathStyle: true },
    { id: 'qiniu', label: '七牛云 Kodo', endpoint: 'https://s3.cn-east-1.qiniucs.com', region: 'cn-east-1', pathStyle: false },
    { id: 'aws', label: 'AWS S3', endpoint: 'https://s3.us-east-1.amazonaws.com', region: 'us-east-1', pathStyle: false },
    { id: 's3', label: '通用 S3', endpoint: 'https://s3.example.com', region: 'us-east-1', pathStyle: true },
  ];

  function fmtTimeBj(ts) {
    if (!ts) return '尚未执行';
    const ms = typeof ts === 'number' ? ts : Date.parse(String(ts));
    if (!Number.isFinite(ms) || ms <= 0) return '—';
    const d = new Date(ms + 8 * 3600_000);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  }

  function fmtSize(bytes) {
    const n = Number(bytes || 0);
    if (n <= 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  return defineComponent({
    name: 'SettingsOssBackupPanel',
    emits: ['notify'],
    setup(_props, { emit }) {
      const loading = ref(true);
      const saving = ref(false);
      const testing = ref(false);
      const backingUp = ref(false);
      const loadingList = ref(false);
      const busyKey = ref('');
      const testResult = ref(null);
      const confirmModal = ref(null);

      const statusData = ref(null);
      const backups = ref([]);
      const totalCloudBytes = ref(0);
      const proxies = ref([]);

      const form = ref({
        enabled: false,
        provider: 'aliyun',
        endpoint: '',
        region: 'cn-hangzhou',
        bucket: '',
        accessKeyId: '',
        accessKeySecret: '',
        prefix: 'cph-backups/',
        forcePathStyle: false,
        proxyId: '',
        backupFormat: 'both',
        schedule: 'daily',
        scheduleHour: 3,
        keepCount: 14,
        notifyWebhook: true,
      });

      const savedSnapshot = ref('');
      const formDirty = computed(() => savedSnapshot.value !== '' && JSON.stringify(form.value) !== savedSnapshot.value);
      const hasSavedSecret = computed(() => Boolean(statusData.value?.config?.hasSecret));
      const maskedSecret = computed(() => statusData.value?.config?.accessKeySecretMasked || '****');
      const isConfigured = computed(() => Boolean(statusData.value?.configured));
      const runState = computed(() => statusData.value?.state || {});
      const activeProviderMeta = computed(() => PROVIDERS.find((p) => p.id === form.value.provider) || PROVIDERS[0]);

      function hydrateFromStatus(st) {
        statusData.value = st;
        const c = st?.config || {};
        form.value = {
          enabled: Boolean(c.enabled),
          provider: c.provider || 'aliyun',
          endpoint: c.endpoint || '',
          region: c.region || 'cn-hangzhou',
          bucket: c.bucket || '',
          accessKeyId: c.accessKeyId || '',
          accessKeySecret: '',
          prefix: c.prefix !== undefined ? c.prefix : 'cph-backups/',
          forcePathStyle: Boolean(c.forcePathStyle),
          proxyId: c.proxyId || '',
          backupFormat: c.backupFormat || 'both',
          schedule: c.schedule || 'daily',
          scheduleHour: Number.isFinite(Number(c.scheduleHour)) ? Number(c.scheduleHour) : 3,
          keepCount: Number.isFinite(Number(c.keepCount)) ? Number(c.keepCount) : 14,
          notifyWebhook: c.notifyWebhook !== false,
        };
        savedSnapshot.value = JSON.stringify(form.value);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('cph:oss-status', {
            detail: { enabled: Boolean(c.enabled), configured: Boolean(st?.configured), lastOk: st?.state?.lastBackupOk },
          }));
        }
      }

      async function loadConfig(alsoList = true) {
        loading.value = true;
        try {
          const [st, pxRes] = await Promise.all([
            R.apiFetch('/api/system/oss-backup/config'),
            R.apiFetch('/api/proxies').catch(() => ({ proxies: [] })),
          ]);
          proxies.value = Array.isArray(pxRes?.proxies) ? pxRes.proxies : [];
          hydrateFromStatus(st);
          if (alsoList && st?.configured) {
            await loadBackups(true);
          }
        } catch (err) {
          emit('notify', err?.message || '加载 OSS 备份配置失败', 'error');
        } finally {
          loading.value = false;
        }
      }

      async function loadBackups(silent = false) {
        loadingList.value = true;
        try {
          const res = await R.apiFetch('/api/system/oss-backup/list');
          backups.value = Array.isArray(res?.items) ? res.items : [];
          totalCloudBytes.value = Number(res?.totalBytes || 0);
        } catch (err) {
          if (!silent) emit('notify', err?.message || '拉取 OSS 云端备份清单失败', 'error');
        } finally {
          loadingList.value = false;
        }
      }

      function selectProvider(p) {
        const prevMeta = PROVIDERS.find((x) => x.id === form.value.provider);
        form.value.provider = p.id;
        if (!form.value.region || (prevMeta && form.value.region === prevMeta.region)) {
          form.value.region = p.region;
        }
        form.value.forcePathStyle = p.pathStyle;
      }

      function buildPayload() {
        return {
          enabled: Boolean(form.value.enabled),
          provider: form.value.provider,
          endpoint: form.value.endpoint.trim(),
          region: form.value.region.trim(),
          bucket: form.value.bucket.trim(),
          accessKeyId: form.value.accessKeyId.trim(),
          ...(form.value.accessKeySecret.trim() ? { accessKeySecret: form.value.accessKeySecret.trim() } : {}),
          prefix: form.value.prefix.trim(),
          forcePathStyle: Boolean(form.value.forcePathStyle),
          proxyId: form.value.proxyId ? form.value.proxyId : null,
          backupFormat: form.value.backupFormat,
          schedule: form.value.schedule,
          scheduleHour: Number(form.value.scheduleHour || 0),
          keepCount: Number(form.value.keepCount || 14),
          notifyWebhook: Boolean(form.value.notifyWebhook),
        };
      }

      async function saveConfigNow() {
        if (saving.value) return;
        if (!formDirty.value) { emit('notify', '无未保存修改，无需保存'); return; }
        saving.value = true;
        try {
          const res = await R.apiFetch('/api/system/oss-backup/config', {
            method: 'PUT',
            body: JSON.stringify(buildPayload()),
          });
          hydrateFromStatus(res);
          emit('notify', 'OSS 云备份配置已保存');
          if (res?.configured) {
            await loadBackups(true);
          }
        } catch (err) {
          emit('notify', err?.message || '保存 OSS 备份配置失败', 'error');
        } finally {
          saving.value = false;
        }
      }

      async function testConnectionNow() {
        if (testing.value) return;
        testing.value = true;
        testResult.value = null;
        try {
          const res = await R.apiFetch('/api/system/oss-backup/test', {
            method: 'POST',
            body: JSON.stringify(buildPayload()),
            timeoutMs: 30000,
          });
          testResult.value = { ok: true, message: `连接成功（读写删自检通过，耗时 ${res.latencyMs}ms${res.usedProxy ? ' · 经代理' : ''}）` };
          emit('notify', testResult.value.message);
        } catch (err) {
          testResult.value = { ok: false, message: err?.message || 'OSS 连接测试失败' };
          emit('notify', testResult.value.message, 'error');
        } finally {
          testing.value = false;
        }
      }

      async function runBackupNow() {
        if (backingUp.value) return;
        backingUp.value = true;
        try {
          const res = await R.apiFetch('/api/system/oss-backup/run', {
            method: 'POST',
            body: JSON.stringify({ format: form.value.backupFormat }),
            timeoutMs: 180000,
          });
          const names = (res.uploaded || []).map((f) => `${f.fileName} (${fmtSize(f.size)})`).join('、');
          const pruneTxt = res.prunedCount > 0 ? `，清理旧文件 ${res.prunedCount} 个` : '';
          emit('notify', `OSS 备份完成（${res.durationMs}ms）：${names}${pruneTxt}`);
          await loadConfig(true);
        } catch (err) {
          emit('notify', err?.message || '执行 OSS 备份失败', 'error');
        } finally {
          backingUp.value = false;
        }
      }

      async function downloadBackupItem(item) {
        if (!item?.key) return;
        busyKey.value = `dl:${item.key}`;
        try {
          const headers = {};
          const tok = typeof localStorage !== 'undefined' ? localStorage.getItem('cph_admin_token') : '';
          if (tok) headers.Authorization = `Bearer ${tok}`;
          const res = await fetch(`/api/system/oss-backup/download?key=${encodeURIComponent(item.key)}`, {
            method: 'GET',
            headers,
            credentials: 'include',
          });
          if (!res.ok) {
            const errJson = await res.json().catch(() => null);
            throw new Error(errJson?.error || `下载失败 (HTTP ${res.status})`);
          }
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = item.fileName || 'cph-backup.gz';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          emit('notify', `已开始下载 ${item.fileName}`);
        } catch (err) {
          emit('notify', err?.message || '下载云端备份失败', 'error');
        } finally {
          busyKey.value = '';
        }
      }

      function askRestore(item) {
        confirmModal.value = {
          title: '⚠️ 确认从 OSS 云端备份恢复（将覆盖当前数据）',
          message: `即将从「${item.fileName}」（${fmtSize(item.size)}）热恢复配置、代理、账号与路由数据。恢复前系统会自动创建一份本地 SQLite 安全快照，且不会覆盖当前的 OSS 配置。是否继续？`,
          confirmText: '⚠️ 确认热恢复',
          danger: true,
          onConfirm: async () => {
            confirmModal.value = null;
            busyKey.value = `rst:${item.key}`;
            try {
              const res = await R.apiFetch('/api/system/oss-backup/restore', {
                method: 'POST',
                body: JSON.stringify({ key: item.key }),
                timeoutMs: 120000,
              });
              emit('notify', `云端恢复成功：+${res.proxiesImported || 0} 代理 / +${res.accountsImported || 0} 账号 / +${res.routesImported || 0} 路由 / +${res.keysImported || 0} 密钥`);
            } catch (err) {
              emit('notify', err?.message || '从 OSS 云端恢复失败', 'error');
            } finally {
              busyKey.value = '';
            }
          },
        };
      }

      function askDelete(item) {
        confirmModal.value = {
          title: '⚠️ 删除云端备份文件',
          message: `确定永久删除 OSS 对象「${item.fileName}」？此操作不可撤销。`,
          confirmText: '确认删除',
          danger: true,
          onConfirm: async () => {
            confirmModal.value = null;
            busyKey.value = `del:${item.key}`;
            try {
              await R.apiFetch('/api/system/oss-backup/object', {
                method: 'DELETE',
                body: JSON.stringify({ key: item.key }),
              });
              emit('notify', `已删除云端备份 ${item.fileName}`);
              await loadBackups(true);
            } catch (err) {
              emit('notify', err?.message || '删除云端备份失败', 'error');
            } finally {
              busyKey.value = '';
            }
          },
        };
      }

      onMounted(() => {
        void loadConfig(true);
      });

      return () => (!statusData.value && loading.value)
        ? cphSkeleton(h, '正在加载 OSS 云备份配置…', 5)
        : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
        /* 1. Status & Quick Actions Card */
        h('section', { class: 'cph-cfg-card' }, [
          h('div', { class: 'cph-cfg-head' }, [
            h('div', { style: { flex: '1', 'min-width': '240px' } }, [
              h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                h('div', { class: 'cph-cfg-title' }, 'OSS 对象存储云端备份'),
                h('span', { class: wt(['pill', form.value.enabled && isConfigured.value ? 'green' : isConfigured.value ? 'blue' : 'amber']) },
                  form.value.enabled && isConfigured.value ? '自动备份已启用' : isConfigured.value ? '已配置（手动）' : '尚未配置'),
              ]),
              h('div', { class: 'cph-cfg-sub' }, '兼容阿里云 OSS / 腾讯云 COS / Cloudflare R2 / MinIO / RustFS / 七牛 / AWS S3；支持定时上传 SQLite 热备与便携 JSON，支持下载与热恢复。'),
            ]),
            h('div', { class: 'row', style: { gap: '6px', 'flex-shrink': '0' } }, [
              h('button', { type: 'button', class: 'btn sm', disabled: testing.value || loading.value, onClick: testConnectionNow }, testing.value ? '测试中…' : '测试连接'),
              h('button', { type: 'button', class: 'btn primary sm', disabled: backingUp.value || !isConfigured.value, onClick: runBackupNow }, backingUp.value ? '备份上传中…' : '立即备份到 OSS'),
            ]),
          ]),
          h('div', { class: 'cph-cfg-body' }, [
            h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' } }, [
              h('div', { style: { padding: '10px 12px', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)' } }, [
                h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '目标存储桶'),
                h('div', { class: 'mono', style: { 'font-size': '12.5px', 'font-weight': '600', 'margin-top': '4px', overflow: 'hidden', 'text-overflow': 'ellipsis' } },
                  statusData.value?.config?.bucket ? `${statusData.value.config.bucket}/${statusData.value.config.prefix || ''}` : '未配置'),
              ]),
              h('div', { style: { padding: '10px 12px', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)' } }, [
                h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '最近一次备份'),
                h('div', { class: 'row', style: { gap: '6px', 'margin-top': '4px', 'flex-wrap': 'wrap' } }, [
                  h('span', { class: 'mono', style: { 'font-size': '12.5px', 'font-weight': '600' } }, fmtTimeBj(runState.value.lastBackupAt)),
                  runState.value.lastBackupOk === true ? h('span', { class: 'pill green', style: { 'font-size': '10.5px' } }, '成功') : null,
                  runState.value.lastBackupOk === false ? h('span', { class: 'pill red', style: { 'font-size': '10.5px' } }, '失败') : null,
                ]),
              ]),
              h('div', { style: { padding: '10px 12px', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)' } }, [
                h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '下次定时执行'),
                h('div', { class: 'mono', style: { 'font-size': '12.5px', 'font-weight': '600', 'margin-top': '4px' } },
                  statusData.value?.nextRunAt ? fmtTimeBj(statusData.value.nextRunAt) : '未开启定时'),
              ]),
              h('div', { style: { padding: '10px 12px', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)' } }, [
                h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '云端留存备份'),
                h('div', { class: 'mono tabular', style: { 'font-size': '12.5px', 'font-weight': '600', 'margin-top': '4px' } },
                  `${backups.value.length} 个文件 · ${fmtSize(totalCloudBytes.value)}`),
              ]),
            ]),
            runState.value.lastBackupOk === false && runState.value.lastBackupError
              ? h('div', { style: { 'margin-top': '10px', padding: '8px 10px', 'border-radius': '8px', border: '1px solid #fecaca', background: '#fef2f2', color: '#b91c1c', 'font-size': '12px' } }, `上次备份失败：${runState.value.lastBackupError}`)
              : null,
          ]),
        ]),

        /* 2. OSS Configuration Form */
        h('section', { class: 'cph-cfg-card' }, [
          h('div', { class: 'cph-cfg-head' }, [
            h('div', null, [
              h('div', { class: 'cph-cfg-title' }, '存储端点与定时策略'),
              h('div', { class: 'cph-cfg-sub' }, 'AccessKey Secret 保存后仅脱敏显示；如已配置 CREDENTIAL_MASTER_KEY 将自动使用 AES-256-GCM 静态加密存储。'),
            ]),
            h('label', { class: 'row', style: { gap: '8px', cursor: 'pointer', 'font-size': '12.5px', 'font-weight': '600' } }, [
              h('button', {
                type: 'button',
                role: 'switch',
                'aria-checked': String(Boolean(form.value.enabled)),
                class: wt(['cph-switch', { on: form.value.enabled }]),
                onClick: () => { form.value.enabled = !form.value.enabled; },
              }, [h('span', { class: 'cph-switch-dot' })]),
              h('span', null, form.value.enabled ? '已启用定时云备份' : '未启用定时备份'),
            ]),
          ]),
          h('div', { class: 'cph-cfg-body', style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
            h('div', { class: 'field', style: { margin: 0 } }, [
              h('label', null, '对象存储服务商'),
              h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, PROVIDERS.map((p) =>
                h('button', {
                  key: p.id,
                  type: 'button',
                  class: wt(['btn sm', form.value.provider === p.id ? 'primary' : '']),
                  onClick: () => selectProvider(p),
                }, p.label),
              )),
            ]),
            h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(240px, 1fr))', gap: '10px' } }, [
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, 'Endpoint 接口地址'),
                h('input', {
                  class: 'input mono',
                  value: form.value.endpoint,
                  placeholder: activeProviderMeta.value.endpoint,
                  onInput: (ev) => { form.value.endpoint = ev.target.value; },
                }),
              ]),
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, 'Bucket 存储桶名称'),
                h('input', {
                  class: 'input mono',
                  value: form.value.bucket,
                  placeholder: 'my-backup-bucket',
                  onInput: (ev) => { form.value.bucket = ev.target.value; },
                }),
              ]),
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, 'Region 区域'),
                h('input', {
                  class: 'input mono',
                  value: form.value.region,
                  placeholder: activeProviderMeta.value.region,
                  onInput: (ev) => { form.value.region = ev.target.value; },
                }),
              ]),
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '备份目录前缀'),
                h('input', {
                  class: 'input mono',
                  value: form.value.prefix,
                  placeholder: 'cph-backups/',
                  onInput: (ev) => { form.value.prefix = ev.target.value; },
                }),
              ]),
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, 'AccessKey ID'),
                h('input', {
                  class: 'input mono',
                  autocomplete: 'off',
                  value: form.value.accessKeyId,
                  placeholder: 'LTAI... / AKID...',
                  onInput: (ev) => { form.value.accessKeyId = ev.target.value; },
                }),
              ]),
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, 'AccessKey Secret'),
                h('input', {
                  type: 'password',
                  class: 'input mono',
                  autocomplete: 'new-password',
                  value: form.value.accessKeySecret,
                  placeholder: hasSavedSecret.value ? `已保存（${maskedSecret.value}），留空保持不变` : '填写 AccessKey Secret',
                  onInput: (ev) => { form.value.accessKeySecret = ev.target.value; },
                }),
              ]),
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '备份内容格式'),
                h('select', {
                  class: 'select',
                  value: form.value.backupFormat,
                  onChange: (ev) => { form.value.backupFormat = ev.target.value; },
                }, [
                  h('option', { value: 'both' }, '双格式：SQLite 热备 + 便携 JSON（推荐）'),
                  h('option', { value: 'sqlite' }, '仅 SQLite 一致性热备 (.db.gz)'),
                  h('option', { value: 'json' }, '仅全量配置便携 JSON (.json.gz)'),
                ]),
              ]),
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '出站网络（海外 R2 / S3 可选代理）'),
                h('select', {
                  class: 'select',
                  value: form.value.proxyId || '',
                  onChange: (ev) => { form.value.proxyId = ev.target.value; },
                }, [
                  h('option', { value: '' }, '服务器直连（默认）'),
                  ...proxies.value.map((px) => h('option', { key: px.id, value: px.id }, `[${px.protocol}] ${px.label}${px.exitIp ? ` · ${px.exitIp}` : ''}`)),
                ]),
              ]),
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '自动备份周期'),
                h('select', {
                  class: 'select',
                  value: form.value.schedule,
                  onChange: (ev) => { form.value.schedule = ev.target.value; },
                }, [
                  h('option', { value: 'off' }, '关闭自动备份（仅手动）'),
                  h('option', { value: '6h' }, '每 6 小时自动备份'),
                  h('option', { value: '12h' }, '每 12 小时自动备份'),
                  h('option', { value: 'daily' }, '每天定时自动备份'),
                  h('option', { value: 'weekly' }, '每周日定时自动备份'),
                ]),
              ]),
              form.value.schedule === 'daily' || form.value.schedule === 'weekly'
                ? h('div', { class: 'field', style: { margin: 0 } }, [
                    h('label', null, '每日执行时间（北京时间）'),
                    h('select', {
                      class: 'select',
                      value: String(form.value.scheduleHour),
                      onChange: (ev) => { form.value.scheduleHour = Number(ev.target.value); },
                    }, Array.from({ length: 24 }, (_, hr) =>
                      h('option', { key: hr, value: String(hr) }, `${String(hr).padStart(2, '0')}:00`),
                    )),
                  ])
                : null,
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '云端滚动保留份数（1~100）'),
                h('input', {
                  type: 'number',
                  min: 1,
                  max: 100,
                  class: 'input',
                  value: form.value.keepCount,
                  onInput: (ev) => { form.value.keepCount = Math.max(1, Math.min(100, Number(ev.target.value || 14))); },
                }),
              ]),
            ]),
            h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '12px', 'flex-wrap': 'wrap', padding: '8px 10px', background: 'var(--surface-subtle)', border: '1px solid var(--border)', 'border-radius': '8px' } }, [
              h('div', { class: 'row', style: { gap: '16px', 'flex-wrap': 'wrap' } }, [
                h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                  h('input', { type: 'checkbox', checked: form.value.forcePathStyle, onChange: (ev) => { form.value.forcePathStyle = ev.target.checked; } }),
                  h('span', null, '强制 Path-Style 路径风格（MinIO / R2 / 自建 S3 建议开启）'),
                ]),
                h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                  h('input', { type: 'checkbox', checked: form.value.notifyWebhook, onChange: (ev) => { form.value.notifyWebhook = ev.target.checked; } }),
                  h('span', null, '备份失败时推送 Webhook 告警'),
                ]),
              ]),
              h('div', { class: 'row', style: { gap: '8px' } }, [
                h('button', { type: 'button', class: 'btn sm', disabled: testing.value, onClick: testConnectionNow }, testing.value ? '自检中…' : '测试连接'),
                h('button', { type: 'button', class: 'btn primary sm', disabled: saving.value || !formDirty.value, title: formDirty.value ? '' : '无修改，无需保存', onClick: saveConfigNow }, saving.value ? '保存中…' : '保存 OSS 配置'),
              ]),
            ]),
            testResult.value
              ? h('div', {
                  style: {
                    padding: '8px 10px',
                    'border-radius': '8px',
                    border: `1px solid ${testResult.value.ok ? '#bbf7d0' : '#fecaca'}`,
                    background: testResult.value.ok ? '#f0fdf4' : '#fef2f2',
                    color: testResult.value.ok ? '#166534' : '#b91c1c',
                    'font-size': '12px',
                  },
                }, testResult.value.message)
              : null,
          ]),
        ]),

        /* 3. Cloud Backup Objects List */
        h('section', { class: 'cph-cfg-card' }, [
          h('div', { class: 'cph-cfg-head' }, [
            h('div', null, [
              h('div', { class: 'cph-cfg-title' }, '云端备份文件清单'),
              h('div', { class: 'cph-cfg-sub' }, '支持直接下载归档、热恢复到当前实例（自动先做本地快照）或删除旧归档。'),
            ]),
            h('button', { type: 'button', class: 'btn sm', disabled: loadingList.value || !isConfigured.value, onClick: () => loadBackups(false) }, [
              h(Icon, { name: 'refresh', size: 13 }),
              loadingList.value ? ' 加载中…' : ' 刷新清单',
            ]),
          ]),
          h('div', { class: 'cph-cfg-body' }, [
            !isConfigured.value
              ? h('div', { class: 'text-muted', style: { 'font-size': '12.5px' } }, '请先填写上方 OSS 参数并保存，保存后即可查看与管理云端备份文件。')
              : backups.value.length === 0
                ? h('div', { class: 'text-muted', style: { 'font-size': '12.5px' } }, loadingList.value ? '正在读取云端对象清单…' : '当前备份目录下暂无归档文件，点击上方「立即备份到 OSS」可立刻生成首份云端备份。')
                : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px' } }, backups.value.map((item) =>
                    h('div', {
                      key: item.key,
                      class: 'row',
                      style: { 'justify-content': 'space-between', gap: '10px', 'flex-wrap': 'wrap', padding: '8px 10px', border: '1px solid var(--border)', 'border-radius': '8px', 'font-size': '12px' },
                    }, [
                      h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'min-width': '0' } }, [
                        h('span', { class: wt(['pill', item.kind === 'sqlite' ? 'blue' : 'green']), style: { 'font-size': '10.5px' } }, item.kind === 'sqlite' ? 'SQLite' : 'JSON'),
                        h('span', { class: 'mono', style: { 'font-weight': '600', color: 'var(--ink)', 'word-break': 'break-all' } }, item.fileName),
                        h('span', { class: 'text-muted tabular' }, fmtSize(item.size)),
                        h('span', { class: 'text-muted mono', style: { 'font-size': '11.5px' } }, fmtTimeBj(item.lastModifiedMs || item.lastModified)),
                      ]),
                      h('div', { class: 'row', style: { gap: '6px' } }, [
                        h('button', { type: 'button', class: 'btn sm', disabled: Boolean(busyKey.value), onClick: () => downloadBackupItem(item) }, busyKey.value === `dl:${item.key}` ? '下载中…' : '下载'),
                        h('button', { type: 'button', class: 'btn sm', disabled: Boolean(busyKey.value), onClick: () => askRestore(item) }, busyKey.value === `rst:${item.key}` ? '恢复中…' : '热恢复'),
                        h('button', { type: 'button', class: 'btn sm danger', disabled: Boolean(busyKey.value), onClick: () => askDelete(item) }, '删除'),
                      ]),
                    ]),
                  )),
          ]),
        ]),

        /* 4. Recent Backup Execution History */
        Array.isArray(runState.value.history) && runState.value.history.length > 0
          ? h('section', { class: 'cph-cfg-card' }, [
              h('div', { class: 'cph-cfg-head' }, [
                h('div', null, [
                  h('div', { class: 'cph-cfg-title' }, '最近云备份记录'),
                  h('div', { class: 'cph-cfg-sub' }, '保留最近 20 次手动与定时备份审计日志'),
                ]),
              ]),
              h('div', { class: 'cph-cfg-body', style: { display: 'flex', 'flex-direction': 'column', gap: '6px' } },
                runState.value.history.slice(0, 10).map((rec, idx) => h('div', {
                  key: `${rec.at}-${idx}`,
                  class: 'row',
                  style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap', padding: '6px 10px', border: '1px solid var(--border)', 'border-radius': '6px', 'font-size': '12px' },
                }, [
                  h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                    h('span', { class: wt(['pill', rec.ok ? 'green' : 'red']), style: { 'font-size': '10.5px' } }, rec.ok ? '成功' : '失败'),
                    h('span', { class: 'pill', style: { 'font-size': '10.5px' } }, rec.trigger === 'scheduled' ? '定时' : '手动'),
                    h('span', { class: 'mono text-muted' }, fmtTimeBj(rec.at)),
                    h('span', { style: { color: rec.ok ? 'var(--ink-secondary)' : '#b91c1c' } },
                      rec.ok
                        ? ((rec.files || []).map((f) => `${f.fileName} (${fmtSize(f.size)})`).join(' + ') || '已完成') + (rec.prunedCount ? ` · 清理 ${rec.prunedCount} 旧文件` : '')
                        : (rec.error || '执行失败')),
                  ]),
                  h('span', { class: 'mono text-muted tabular', style: { 'font-size': '11.5px' } }, rec.durationMs ? `${rec.durationMs}ms` : '—'),
                ])),
              ),
            ])
          : null,

        /* Confirmation Modal */
        confirmModal.value
          ? h('div', { class: 'modal-mask', onClick: (ev) => { if (ev.target === ev.currentTarget) confirmModal.value = null; } }, [
              h('div', { class: 'modal-box', style: { 'max-width': '460px' } }, [
                h('div', { class: 'modal-header' }, [
                  h('div', { class: 'modal-title' }, confirmModal.value.title),
                  h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': '关闭', onClick: () => { confirmModal.value = null; } }, [h(Icon, { name: 'close', size: 16 })]),
                ]),
                h('p', { style: { margin: '0 0 16px', 'font-size': '13px', 'line-height': '1.6', color: 'var(--ink-secondary)' } }, confirmModal.value.message),
                h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '8px' } }, [
                  h('button', { type: 'button', class: 'btn sm', onClick: () => { confirmModal.value = null; } }, '取消'),
                  h('button', {
                    type: 'button',
                    class: wt(['btn sm', confirmModal.value.danger ? 'danger' : 'primary']),
                    onClick: () => confirmModal.value?.onConfirm?.(),
                  }, confirmModal.value.confirmText || '确认'),
                ]),
              ]),
            ])
          : null,
      ]);
    },
  });
}

export function create_SettingsDisguiseWatchPanel() {
  const R = globalThis.__CPH_RUNTIME__;
  const { defineComponent, ref, computed, onMounted, onUnmounted, createVNode: h, normalizeClass: wt } = R.vue;
  const Icon = R.Icon;

  function fmtTimeBj(ts) {
    if (!ts) return '尚未执行';
    const ms = typeof ts === 'number' ? ts : Date.parse(String(ts));
    if (!Number.isFinite(ms) || ms <= 0) return '—';
    const d = new Date(ms + 8 * 3600_000);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  }
  function fmtSize(bytes) {
    const n = Number(bytes || 0);
    if (n <= 0) return '0 B';
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  return defineComponent({
    name: 'SettingsDisguiseWatchPanel',
    emits: ['notify'],
    setup(_props, { emit }) {
      const status = ref(null);
      const loading = ref(false);
      const saving = ref(false);
      const checking = ref(false);
      const auditing = ref(false);
      const actionBusy = ref('');
      const showReceiverAdvanced = ref(false);
      const form = ref({ enabled: true, intervalMin: 60, downloadEnabled: false, auditEnabled: true, notifyWebhook: true, autoDeploy: true, autoPush: true, aiAnalyzeEnabled: true, allowAiCodePatch: true, aiModelKey: '', watchedClients: [] });

      // Protocol Sync Hub (external-key push/pull + extensible all-client protocol catalog)
      const psStatus = ref(null);
      const psSaving = ref(false);
      const psBusy = ref('');
      const psForm = ref({
        enabled: false,
        publisherEnabled: false,
        receiverEnabled: false,
        autoPushOnDetect: true,
        autoApplyIncoming: true,
        notifyWebhook: true,
        nodeName: 'channel-proxy-hub',
        selfPublicUrl: '',
        pullIntervalMin: 30,
      });
      const newlyCreatedPubKey = ref('');
      const newKeyLabel = ref('');
      const newKeyClients = ref('*');
      const newUps = ref({ name: '', baseUrl: '', apiKey: '', clientFilter: '*', autoRegisterPush: true });
      const newSub = ref({ name: '', callbackUrl: '', callbackKey: '', clientKeys: '*' });
      const clientFilterText = ref('');
      const showClientEditor = ref(false);
      const clientForm = ref({
        key: '',
        label: '',
        channelId: '',
        version: '',
        userAgent: '',
        headersJson: '{}',
        probeUrl: '',
        probeMode: 'none',
        probePath: '',
        notes: '',
        enabled: true,
      });

      const psClientsFiltered = computed(() => {
        const list = psStatus.value?.clients || [];
        const q = String(clientFilterText.value || '').trim().toLowerCase();
        if (!q) return list;
        return list.filter((c) =>
          String(c.key || '').toLowerCase().includes(q)
          || String(c.label || '').toLowerCase().includes(q)
          || String(c.channelId || '').toLowerCase().includes(q));
      });

      const Health = healthPanel(R);
      const view = ref('versions');
      const focusRole = ref('');
      const query = ref('');
      const filter = ref('all');
      const watchError = ref(''), syncError = ref('');
      const psLoading = ref(false), lastRead = ref(null);
      const busy = computed(() => !!(saving.value || checking.value || auditing.value || actionBusy.value || psSaving.value || psBusy.value));
      // Keep local changes per field. A partial PATCH must not reset other draft fields.
      function draft(model) {
        const baseline = ref(null);
        const eq = (a, b) => (Array.isArray(a) || Array.isArray(b)) ? JSON.stringify(a || []) === JSON.stringify(b || []) : a === b;
        const changes = () => Object.fromEntries(Object.entries(model.value).filter(([k, v]) => baseline.value && !eq(v, baseline.value[k])));
        return {
          dirty: computed(() => Object.keys(changes()).length > 0),
          discard() { if (baseline.value) model.value = JSON.parse(JSON.stringify(baseline.value)); },
          changes,
          merge(next, saved = {}) {
            const local = changes();
            for (const k of Object.keys(saved)) delete local[k];
            baseline.value = JSON.parse(JSON.stringify(next));
            model.value = { ...JSON.parse(JSON.stringify(next)), ...local };
          },
        };
      }
      const watchDraft = draft(form), syncDraft = draft(psForm);
      let stopped = false, watchSeq = 0, syncSeq = 0;
      function hydratePs(st, saved) {
        const { generatedReceiveKey, ...safeStatus } = st;
        psStatus.value = safeStatus;
        const c = st?.config || {};
        syncDraft.merge({
          enabled: Boolean(c.enabled),
          publisherEnabled: Boolean(c.publisherEnabled),
          receiverEnabled: Boolean(c.receiverEnabled),
          autoPushOnDetect: c.autoPushOnDetect !== false,
          autoApplyIncoming: c.autoApplyIncoming !== false,
          notifyWebhook: c.notifyWebhook !== false,
          nodeName: c.nodeName || 'channel-proxy-hub',
          selfPublicUrl: c.selfPublicUrl || '',
          pullIntervalMin: Number.isFinite(Number(c.pullIntervalMin)) ? Number(c.pullIntervalMin) : 30,
        }, saved);
      }

      async function copyText(txt, label = '内容') {
        if (!txt) return;
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(txt);
            emit('notify', `已复制${label}`);
            return;
          }
        } catch {}
        window.prompt(`请复制${label}：`, txt);
      }

      async function loadPsStatus() {
        const seq = ++syncSeq;
        psLoading.value = true;
        try {
          const next = await R.apiFetch('/api/system/protocol-sync/status');
          if (stopped || seq !== syncSeq) return;
          if (!next?.config) throw Error('同步配置响应不完整');
          hydratePs(next);
          syncError.value = '';
        } catch (err) {
          if (!stopped && seq === syncSeq) syncError.value = err?.message || '协议同步状态不可用';
        } finally {
          if (seq === syncSeq) psLoading.value = false;
        }
      }

      async function savePsConfig(extra = {}, fieldsOnly = null) {
        if (psSaving.value || !psStatus.value) return false;
        ++syncSeq;
        psLoading.value = false;
        psSaving.value = true;
        try {
          const payload = fieldsOnly && typeof fieldsOnly === 'object'
            ? { ...fieldsOnly, ...extra }
            : { ...syncDraft.changes(), ...extra };
          const res = await R.apiFetch('/api/system/protocol-sync/config', {
            method: 'PATCH',
            body: JSON.stringify(payload),
          });
          hydratePs(res, payload);
          syncError.value = '';
          if (res?.generatedReceiveKey) emit('notify', '接收密钥已更新，可在高级设置中复制');
          emit('notify', res?.config?.enabled ? '协议更新外接同步配置已保存并启用' : '协议更新外接同步配置已保存（当前关闭）');
          return true;
        } catch (err) {
          emit('notify', err?.message || '保存协议同步配置失败', 'error');
          return false;
        } finally {
          psSaving.value = false;
        }
      }

      async function revealReceiveKey() {
        psBusy.value = 'reveal-rx';
        try {
          const res = await R.apiFetch('/api/system/protocol-sync/receive-key/reveal', { method: 'POST', body: '{}' });
          if (res?.receiveKey) await copyText(res.receiveKey, '本机接收密钥');
          await loadPsStatus();
        } catch (err) {
          emit('notify', err?.message || '获取接收密钥失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      async function createPubKey() {
        psBusy.value = 'new-key';
        try {
          const allowed = String(newKeyClients.value || '*').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
          const res = await R.apiFetch('/api/system/protocol-sync/publish-keys', {
            method: 'POST',
            body: JSON.stringify({ label: newKeyLabel.value.trim(), allowedClients: allowed.length ? allowed : ['*'] }),
          });
          newlyCreatedPubKey.value = res?.plainKey || '';
          newKeyLabel.value = '';
          emit('notify', '已签发外接协议同步密钥，请妥善保存');
          await loadPsStatus();
        } catch (err) {
          emit('notify', err?.message || '签发密钥失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      async function togglePubKey(k) {
        psBusy.value = 'edit';
        try {
          await R.apiFetch(`/api/system/protocol-sync/publish-keys/${encodeURIComponent(k.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !k.enabled }),
          });
          await loadPsStatus();
        } catch (err) {
          emit('notify', err?.message || '更新密钥状态失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      async function deletePubKey(k) {
        if (!cphConfirmDanger(`确认删除外接密钥「${k.label}」？使用该密钥的下游将无法继续同步。`)) return;
        psBusy.value = 'edit';
        try {
          await R.apiFetch(`/api/system/protocol-sync/publish-keys/${encodeURIComponent(k.id)}`, { method: 'DELETE' });
          emit('notify', '已删除外接同步密钥');
          await loadPsStatus();
        } catch (err) {
          emit('notify', err?.message || '删除密钥失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      async function toggleRole(field, val) {
        const previous = psForm.value[field];
        psForm.value[field] = Boolean(val);
        // Only send the toggled role: posting the whole form would carry the local master-switch value and
        // silently save unsaved edits, and would prevent the backend from auto-enabling the module for a role.
        if (!await savePsConfig({}, { [field]: Boolean(val) })) psForm.value[field] = previous;
      }

      async function addUpstreamSource() {
        if (!newUps.value.baseUrl.trim() || !newUps.value.apiKey.trim()) {
          emit('notify', '请填写上游地址与外接 Key', 'warn');
          return;
        }
        psBusy.value = 'add-ups';
        try {
          // Receiver only needs to connect: if no public URL configured, default to current console origin
          // (skipped for localhost) so the upstream can register our push callback automatically.
          if (psForm.value.receiverEnabled && !String(psForm.value.selfPublicUrl || '').trim()) {
            try {
              const origin = typeof window !== 'undefined' ? window.location.origin : '';
              if (/^https?:\/\//i.test(origin) && !/^https?:\/\/(localhost|127\.0\.0\.1)(?::|$)/i.test(origin)) {
                if (!await savePsConfig({}, { selfPublicUrl: origin })) return;
              }
            } catch { /* ignore */ }
          }
          const filter = String(newUps.value.clientFilter || '*').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
          const res = await R.apiFetch('/api/system/protocol-sync/upstreams', {
            method: 'POST',
            body: JSON.stringify({
              name: newUps.value.name.trim(),
              baseUrl: newUps.value.baseUrl.trim(),
              apiKey: newUps.value.apiKey.trim(),
              clientFilter: filter.length ? filter : ['*'],
              autoRegisterPush: Boolean(newUps.value.autoRegisterPush),
              syncNow: true,
            }),
          });
          newUps.value = { name: '', baseUrl: '', apiKey: '', clientFilter: '*', autoRegisterPush: true };
          const sr = res?.syncResult;
          if (sr?.ok) {
            emit('notify', `已接入上游并同步 ${sr.appliedCount ?? 0} 项更新${sr.subscribed ? '（已自动注册实时推送回调）' : ''}${sr.pushWarning ? ` · ${sr.pushWarning}` : ''}`, sr.pushWarning ? 'warn' : undefined);
          } else if (sr?.error) {
            emit('notify', `上游已保存，首次同步未成功：${sr.error}`, 'warn');
          } else {
            emit('notify', '已接入外部协议源');
          }
          await Promise.all([loadPsStatus(), loadStatus()]);
        } catch (err) {
          emit('notify', err?.message || '接入上游协议源失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      async function syncUpstream(ups) {
        psBusy.value = `sync:${ups.id}`;
        try {
          const res = await R.apiFetch(`/api/system/protocol-sync/upstreams/${encodeURIComponent(ups.id)}/sync`, {
            method: 'POST',
            body: '{}',
          });
          emit('notify', `同步 [${ups.name}] 完成：收到 ${res.receivedCount} 项，热生效 ${res.appliedCount} 项${res.subscribed ? '（推送回调已绑定）' : ''}${res.pushWarning ? ` · ${res.pushWarning}` : ''}`, res.pushWarning ? 'warn' : undefined);
          await Promise.all([loadPsStatus(), loadStatus()]);
        } catch (err) {
          emit('notify', err?.message || '同步上游失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      async function removeUpstream(ups) {
        if (!cphConfirmDanger('确认移除此上游？移除后将不再从该上游拉取协议更新。')) return;
        psBusy.value = 'edit';
        try {
          await R.apiFetch(`/api/system/protocol-sync/upstreams/${encodeURIComponent(ups.id)}`, { method: 'DELETE' });
          emit('notify', `已移除上游 [${ups.name}]`);
          await loadPsStatus();
        } catch (err) {
          emit('notify', err?.message || '删除上游失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      async function addManualSubscriber() {
        if (!newSub.value.callbackUrl.trim() || !newSub.value.callbackKey.trim()) {
          emit('notify', '请填写下游接收地址与下游接收密钥', 'warn');
          return;
        }
        psBusy.value = 'add-sub';
        try {
          const keys = String(newSub.value.clientKeys || '*').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
          await R.apiFetch('/api/system/protocol-sync/subscribers', {
            method: 'POST',
            body: JSON.stringify({
              name: newSub.value.name.trim(),
              callbackUrl: newSub.value.callbackUrl.trim(),
              callbackKey: newSub.value.callbackKey.trim(),
              clientKeys: keys.length ? keys : ['*'],
            }),
          });
          newSub.value = { name: '', callbackUrl: '', callbackKey: '', clientKeys: '*' };
          emit('notify', '已添加下游推送目标');
          await loadPsStatus();
        } catch (err) {
          emit('notify', err?.message || '添加下游目标失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      async function pushNow(opts = {}) {
        psBusy.value = opts.subscriberId ? `push:${opts.subscriberId}` : 'push-all';
        try {
          const res = await R.apiFetch('/api/system/protocol-sync/push', {
            method: 'POST',
            body: JSON.stringify(opts),
          });
          if (res?.skipped) emit('notify', `推送已跳过：${res.skipped}`, 'warn');
          else emit('notify', `协议推送完成：成功 ${res.pushedCount ?? 0}/${res.totalTargets ?? 0} 台下游机子`);
          await loadPsStatus();
        } catch (err) {
          emit('notify', err?.message || '推送失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      async function removeSubscriber(sub) {
        if (!cphConfirmDanger('确认移除此下游？移除后将不再向该下游推送协议更新。')) return;
        psBusy.value = 'edit';
        try {
          await R.apiFetch(`/api/system/protocol-sync/subscribers/${encodeURIComponent(sub.id)}`, { method: 'DELETE' });
          emit('notify', `已删除下游目标 [${sub.name}]`);
          await loadPsStatus();
        } catch (err) {
          emit('notify', err?.message || '删除下游失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      function openEditClient(c = null) {
        if (c) {
          clientForm.value = {
            key: c.key || '',
            label: c.label || '',
            channelId: c.channelId || '',
            version: c.version || '',
            userAgent: c.userAgent || '',
            headersJson: JSON.stringify(c.headers || {}, null, 2),
            probeUrl: c.probeUrl || '',
            probeMode: c.probeMode || 'none',
            probePath: c.probePath || '',
            notes: c.notes || '',
            enabled: c.enabled !== false,
          };
        } else {
          clientForm.value = {
            key: '',
            label: '',
            channelId: '',
            version: '1.0.0',
            userAgent: '',
            headersJson: '{}',
            probeUrl: '',
            probeMode: 'none',
            probePath: '',
            notes: '',
            enabled: true,
          };
        }
        showClientEditor.value = true;
      }

      async function saveClientProtocol(pushAfter = false) {
        const k = String(clientForm.value.key || '').trim();
        if (!k) {
          emit('notify', '请填写客户端标识 key', 'warn');
          return;
        }
        let parsedHeaders = {};
        try {
          const raw = String(clientForm.value.headersJson || '{}').trim() || '{}';
          parsedHeaders = JSON.parse(raw);
          if (!parsedHeaders || typeof parsedHeaders !== 'object' || Array.isArray(parsedHeaders)) {
            throw new Error('请求头覆盖必须是 JSON 对象');
          }
        } catch (err) {
          emit('notify', `附加请求头 JSON 格式错误：${err.message}`, 'error');
          return;
        }
        psBusy.value = pushAfter ? 'save-client-push' : 'save-client';
        try {
          const res = await R.apiFetch(`/api/system/protocol-sync/clients/${encodeURIComponent(k)}`, {
            method: 'PUT',
            body: JSON.stringify({
              label: clientForm.value.label.trim(),
              channelId: clientForm.value.channelId.trim(),
              version: clientForm.value.version.trim(),
              userAgent: clientForm.value.userAgent.trim(),
              headers: parsedHeaders,
              probeUrl: clientForm.value.probeUrl.trim(),
              probeMode: clientForm.value.probeMode,
              probePath: clientForm.value.probePath.trim(),
              notes: clientForm.value.notes.trim(),
              enabled: Boolean(clientForm.value.enabled),
              pushNow: pushAfter,
            }),
          });
          showClientEditor.value = false;
          const pushTxt = pushAfter && res?.pushResult
            ? (res.pushResult.skipped ? '（未开启对外发布，跳过推送）' : ` · 已推送 ${res.pushResult.pushedCount}/${res.pushResult.totalTargets} 台下游`)
            : '';
          emit('notify', `客户端 [${k}] 协议 v${res?.client?.version || ''} 已热生效${pushTxt}`);
          await Promise.all([loadPsStatus(), loadStatus()]);
        } catch (err) {
          emit('notify', err?.message || '保存客户端协议失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      async function deleteClientOverride(c) {
        if (!cphConfirmDanger('确认删除自定义配置或恢复默认值？自定义的版本号、UA 与请求头将被清除。')) return;
        psBusy.value = 'edit';
        try {
          await R.apiFetch(`/api/system/protocol-sync/clients/${encodeURIComponent(c.key)}`, { method: 'DELETE' });
          emit('notify', c.builtin ? `已还原 [${c.label}] 为默认基线` : `已删除自定义客户端 [${c.label}]`);
          await Promise.all([loadPsStatus(), loadStatus()]);
        } catch (err) {
          emit('notify', err?.message || '删除客户端记录失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      async function probeCustomClientNow(c, commit = false) {
        psBusy.value = `probe:${c.key}`;
        try {
          const res = await R.apiFetch(`/api/system/protocol-sync/clients/${encodeURIComponent(c.key)}/probe`, {
            method: 'POST',
            body: JSON.stringify({ commit: Boolean(commit) }),
          });
          if (!res.changed) emit('notify', `[${c.label}] 当前已是最新 v${res.discovered}`);
          else if (res.applied) emit('notify', `[${c.label}] 发现新版 v${res.discovered} 并已热生效`);
          else emit('notify', `[${c.label}] 发现新版 v${res.discovered}（未应用，点「探测并热生效」或编辑保存后生效）`);
          await loadPsStatus();
        } catch (err) {
          emit('notify', err?.message || '探测失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      const clientRows = computed(() => {
        const snap = status.value?.snapshot?.clients || {};
        const latest = status.value?.state?.latest || {};
        const pendingMap = new Map();
        for (const p of status.value?.state?.pendingUpdates || []) if (!pendingMap.has(p.key) || p.to.localeCompare(pendingMap.get(p.key).to, 'en', { numeric: true }) > 0) pendingMap.set(p.key, p);
        return Object.entries(snap).map(([key, info]) => {
          const live = latest[key] || null;
          const pending = pendingMap.get(key) || null;
          const baked = info.defaultVersion;
          const active = info.activeVersion;
          const upstream = live?.version || null;
          const deployed = pending?.to === active && pending?.deploy?.status === 'deployed';
          let stateLabel = '已对齐';
          let tone = 'green';
          if (pending?.deploy?.status === 'rollback_failed') { stateLabel = '回滚未确认'; tone = 'red'; }
          else if (pending?.deploy?.status === 'verification_pending') { stateLabel = '已写入，待验收'; tone = 'amber'; }
          else if (pending?.iteration?.phase === 'exhausted') { stateLabel = '重试已耗尽'; tone = 'red'; }
          else if (!live && !pending) { stateLabel = '未巡检'; tone = 'slate'; }
          else if (live && live.skipped) { stateLabel = '无公开源'; tone = ''; }
          else if (live && live.ok === false) { stateLabel = '探测异常'; tone = 'red'; }
          else if (pending?.review) { stateLabel = '待审核'; tone = 'amber'; }
          else if (pending?.superseded) { stateLabel = '已被替代'; tone = 'slate'; }
          else if (deployed && pending.push?.status === 'error') { stateLabel = '已生效，推送失败'; tone = 'amber'; }
          else if (deployed) { stateLabel = '已生效'; tone = 'green'; }
          else if (pending?.deploy?.status === 'error') { stateLabel = '部署失败'; tone = 'red'; }
          else if (pending?.analysis?.aiReview) { stateLabel = 'AI 复审 · 保留当前版'; tone = 'slate'; }
          else if (pending?.deploy?.status === 'blocked_manual_review') { stateLabel = '需人工复核'; tone = 'amber'; }
          else if (pending) { stateLabel = pending.deploy?.status === 'unverified' ? '未验证' : '待同步'; tone = 'amber'; }
          else if (live?.dismissed && live.updated) { stateLabel = '已忽略'; tone = 'slate'; }
          else if (upstream && upstream !== active) { stateLabel = live.updated ? '有更新' : '版本不一致'; tone = 'blue'; }
          else if (active !== baked) { stateLabel = '已热升级'; tone = 'blue'; }
          return {
            key,
            label: info.label || key,
            baked,
            active,
            upstream,
            live,
            pending,
            stateLabel,
            tone,
            download: pending?.download || null,
          };
        });
      });

      const visibleRows = computed(() => {
        const q = query.value.trim().toLowerCase();
        return clientRows.value.filter(c => (!q || [c.label, c.key, c.active, c.baked, c.live?.version].join(' ').toLowerCase().includes(q)) &&
          (filter.value === 'all' || (filter.value === 'pending' ? c.pending : c.stateLabel === filter.value)));
      });
      const eventLabels = { 'ai-code-patched': 'AI 源码改写', 'ai-code-patch-rolled-back': '补丁已回滚', 'ai-review-hold': 'AI 复审后保留当前版', 'traffic-verified': '正式流量验收通过', rollback_failed: '回滚未确认', verification_pending: '等待验收', push_failed: '下游未确认', 'analysis-unverified': '分析未通过', 'update-blocked-manual': '待人工审核', 'update-action-failed': '操作未完成', 'update-ai-upgraded': 'AI 分析后部署', 'update-analyzed': '分析完成', 'update-detected': '发现更新', 'update-resolved': '已同步', 'update-superseded': '新版取代旧待审', 'update-dismissed': '已忽略', 'update-deployed': '已部署', 'update-pushed': '已推送', 'canary-rollback-retry': '金丝雀回滚降级重试', 'rollback-recovery-queued': '流量回滚后待审核', 'version-quarantined': '异常版本已隔离', 'check-error': '巡检失败' };
      const strategyLabels = { 'builtin-lightweight-canary': '本地内置轻量探活', 'full-ai-override': 'AI 完整适配', 'version-only-safe': '纯版本安全降级', 'version-only-canary': '纯版本金丝雀验证' };
      const canaryLabels = { passed: '实网金丝雀通过', offline_verified: '离线配置校验通过', inconclusive: '探活待实时观察', failed: '金丝雀未通过' };
      const auditSummary = computed(() => status.value?.state?.lastAuditSummary || null);
      const auditFindings = computed(() => status.value?.state?.latestAudit?.findings || []);
      const historyRows = computed(() => status.value?.state?.history || []);
      const experience = computed(() => status.value?.experience || null);
      const recovering = ref(false);

      function hydrate(st, saved) {
        status.value = st;
        const c = st?.config || {};
        watchDraft.merge({
          enabled: c.enabled !== false,
          intervalMin: Number.isFinite(Number(c.intervalMin)) ? Number(c.intervalMin) : 60,
          downloadEnabled: Boolean(c.downloadEnabled),
          auditEnabled: c.auditEnabled !== false,
          notifyWebhook: c.notifyWebhook !== false,
          aiAnalyzeEnabled: c.aiAnalyzeEnabled !== false,
          allowAiCodePatch: c.allowAiCodePatch !== false,
          aiModelKey: c.aiModelKey || '',
          watchedClients: Array.isArray(c.watchedClients) ? [...c.watchedClients] : [],
          autoDeploy: c.autoDeploy !== false,
          autoPush: c.autoPush !== false,
        }, saved);
      }

      async function loadStatus() {
        const seq = ++watchSeq;
        loading.value = true;
        try {
          const next = await R.apiFetch('/api/system/disguise-watch/status');
          if (stopped || seq !== watchSeq) return;
          if (!next?.config) throw Error('监控配置响应不完整');
          hydrate(next);
          watchError.value = '';
          lastRead.value = Date.now();
        } catch (err) {
          if (!stopped && seq === watchSeq) watchError.value = err?.message || '加载伪装监控状态失败';
        } finally {
          if (seq === watchSeq) loading.value = false;
        }
      }

      async function saveConfig() {
        if (saving.value || !status.value) return;
        ++watchSeq;
        loading.value = false;
        saving.value = true;
        try {
          const patch = watchDraft.changes();
          const res = await R.apiFetch('/api/system/disguise-watch/config', { method: 'PATCH', body: JSON.stringify(patch) });
          hydrate({ ...status.value, config: res.config }, patch);
          emit('notify', res?.config?.enabled ? `伪装监控已开启（每 ${res.config.intervalMin} 分钟巡检）` : '伪装监控已保存（当前关闭）');
          await loadStatus();
        } catch (err) {
          emit('notify', err?.message || '保存伪装监控配置失败', 'error');
        } finally {
          saving.value = false;
        }
      }

      async function runCheckNow() {
        if (checking.value) return;
        checking.value = true;
        try {
          const res = await R.apiFetch('/api/system/disguise-watch/check', { method: 'POST', body: '{}', timeoutMs: 120000 });
          if (res?.skipped) {
            emit('notify', `巡检已跳过：${res.skipped}`, 'warn');
          } else {
            const newly = (res?.newlyDetected || []).length;
            const pending = (res?.pendingUpdates || []).length;
            const skippedTip = res?.sync?.skippedCount ? `，无公开源跳过 ${res.sync.skippedCount} 项` : '';
            emit('notify', `巡检完成：探测 ${res?.sync?.okCount ?? 0}/${res?.sync?.checkedCount ?? 0} 成功${skippedTip}，新发现 ${newly} 项更新，待同步 ${pending} 项`);
          }
          await loadStatus();
        } catch (err) {
          emit('notify', err?.message || '伪装监控巡检失败', 'error');
        } finally {
          checking.value = false;
        }
      }

      async function runRecoverNow() {
        if (recovering.value) return;
        recovering.value = true;
        try {
          const res = await R.apiFetch('/api/system/disguise-watch/recover', { method: 'POST', body: JSON.stringify({ force: true }) });
          const n = res?.count ?? 0;
          emit('notify', n > 0 ? `已排队 ${n} 项待处理升级进入后台自主迭代` : '当前没有可自动重试的待处理项');
          await loadStatus();
        } catch (err) {
          emit('notify', err?.message || '触发自主迭代失败', 'error');
        } finally {
          recovering.value = false;
        }
      }

      async function runAuditNow() {
        if (auditing.value) return;
        auditing.value = true;
        try {
          const res = await R.apiFetch('/api/system/disguise-watch/audit', { method: 'POST', body: '{}' });
          const s = res?.audit?.summary || {};
          emit('notify', `伪装审计完成：PASS ${s.pass ?? 0} / WARN ${s.warn ?? 0} / FAIL ${s.fail ?? 0}`);
          await loadStatus();
        } catch (err) {
          emit('notify', err?.message || '伪装审计失败', 'error');
        } finally {
          auditing.value = false;
        }
      }

      async function runUpdateAction(action, key, to, extra = {}) {
        const busyKey = `${action}:${key}`;
        if (actionBusy.value) return;
        actionBusy.value = busyKey;
        try {
          const res = await R.apiFetch('/api/system/disguise-watch/action', {
            method: 'POST',
            body: JSON.stringify({ action, key, to, ...extra }),
            timeoutMs: 120000,
          });
          const r = (res?.results || [])[0];
          const label = r ? `${r.key}${r.to ? ' v' + r.to : ''}` : key;
          if (r && r.ok === false) {
            emit('notify', `${action === 'deploy' ? '热部署' : action === 'ai-upgrade' ? 'AI 分析升级' : action === 'ai-code-patch' ? 'AI 源码改写' : action === 'rollback-patch' ? '补丁回滚' : action === 'analyze' ? 'AI 分析' : action === 'download' ? '下载' : action === 'push' ? '推送' : '操作'} ${label} 失败：${r.error || r.result?.error || r.result?.reason || '未知错误'}`, 'error');
          } else if (action === 'ai-code-patch') {
            const pr = r?.result || res?.result || {};
            emit('notify', pr.status === 'no_changes_needed'
              ? `${label} AI 核对源码已兼容，无需改动（${pr.summary || 'ok'}）`
              : `${label} AI 源码改写完成：已更新 ${(pr.files || []).length} 个文件（备份 ${pr.patchId || '已保存'}）`);
          } else if (action === 'rollback-patch') {
            const rb = r?.result || res?.result || {};
            emit('notify', `已回滚补丁 ${rb.patchId || extra.patchId || ''}，恢复 ${(rb.restored || []).length} 个文件`);
          } else if (action === 'download') {
            const st = r?.result?.status;
            emit('notify', `安装包 ${label}：${st === 'downloaded' ? '下载完成' : st === 'exists' ? '已存在' : st === 'skipped' ? '跳过（' + (r?.result?.reason || '') + '）' : '已处理'}`);
          } else if (action === 'analyze') {
            const diff = r?.result?.diff || {};
            emit('notify', `AI 分析完成 ${label}（风险：${diff.breakingRisk || 'low'}）：${(diff.summary || '已完成对比').slice(0, 80)}`);
          } else if (action === 'ai-upgrade') {
            const dep = r?.result?.deploy || {};
            const ai = r?.result?.analysis || {};
            emit('notify', `${label} AI 报告已通过，已部署，业务待验收${dep.appliedAiOverrides ? '（含请求头覆写）' : ''}${ai.modelUsed ? ' · 模型 ' + ai.modelUsed : ''}`);
          } else if (action === 'deploy') {
            emit('notify', `${label} 已热部署生效（零重启）${extra.pushAfterDeploy ? (r.result?.pushed ? '，下游已推送' : '，请核对下游推送记录') : ''}`);
          } else if (action === 'retry') {
            emit('notify', `${label} 自主迭代已收敛生效${r?.result?.canary?.status ? '（' + (canaryLabels[r.result.canary.status] || r.result.canary.status) + '）' : ''}`);
          } else if (action === 'clear-quarantine') {
            emit('notify', `已解除 ${label} 的版本隔离，下轮将重新参与自动迭代`);
          } else if (action === 'push') {
            const rr = r?.result || {};
            emit('notify', rr.status === 'skipped' ? `推送 ${label} 已跳过：${rr.reason || '未开启发布'}` : `已推送 ${label} 至 ${rr.pushedCount ?? 0}/${rr.totalTargets ?? 0} 台下游`);
          } else {
            emit('notify', `已忽略 ${label} 的更新提醒`);
          }
          await Promise.all([loadStatus(), loadPsStatus()]);
          document.dispatchEvent(new Event('cph:protocol-refresh'));
        } catch (err) {
          emit('notify', err?.message || '执行操作失败', 'error');
        } finally {
          actionBusy.value = '';
        }
      }

      async function handleIncomingPending(keys, apply) {
        const busyKey = apply ? 'incoming-apply' : 'incoming-dismiss';
        if (psBusy.value) return;
        psBusy.value = busyKey;
        try {
          const res = await R.apiFetch('/api/system/protocol-sync/incoming/apply', {
            method: 'POST',
            body: JSON.stringify({ keys, apply }),
          });
          emit('notify', apply
            ? `已热生效 ${res?.applied?.length ?? 0} 项待确认协议更新，剩余 ${res?.remaining ?? 0} 项`
            : `已忽略 ${res?.dismissed ?? 0} 项待确认协议更新`);
          await Promise.all([loadPsStatus(), loadStatus()]);
        } catch (err) {
          emit('notify', err?.message || '处理待确认协议更新失败', 'error');
        } finally {
          psBusy.value = '';
        }
      }

      function refresh() {
        if (stopped || busy.value || document.hidden || loading.value || psLoading.value) return;
        void Promise.all([loadStatus(), loadPsStatus()]);
      }
      let timer;
      onMounted(() => {
        refresh();
        timer = setInterval(refresh, 30000);
        document.addEventListener('visibilitychange', refresh);
        document.addEventListener('cph:review-changed', refresh);
      });
      onUnmounted(() => {
        stopped = true;
        clearInterval(timer);
        document.removeEventListener('visibilitychange', refresh);
        document.removeEventListener('cph:review-changed', refresh);
      });

      const INTERVALS = [
        { v: 5, label: '5 分钟' }, { v: 15, label: '15 分钟' }, { v: 30, label: '30 分钟' },
        { v: 60, label: '1 小时' }, { v: 120, label: '2 小时' }, { v: 360, label: '6 小时' },
        { v: 720, label: '12 小时' }, { v: 1440, label: '24 小时' },
      ];

      const isPublisher = computed(() => !!psForm.value.enabled && !!psForm.value.publisherEnabled);
      const isReceiver = computed(() => !!psForm.value.enabled && !!psForm.value.receiverEnabled);
      const clientCount = computed(() => Object.keys(status.value?.snapshot?.clients || {}).length || Object.keys(status.value?.bakedDefaults || {}).length || 0);

      const settings = () => h('section', { class: 'cph-cfg-card' }, [
          h('div', { class: 'cph-cfg-head' }, [
            h('div', null, [
              h('div', { class: 'cph-cfg-title' }, '客户端伪装版本监控（内置可选）'),
              h('div', { class: 'cph-cfg-sub' }, `巡检、下载和自动操作分别配置。上次巡检：` + fmtTimeBj(status.value?.state?.lastCheckAt)),
            ]),
            h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
              h('button', { type: 'button', class: 'btn sm', disabled: auditing.value, onClick: runAuditNow }, auditing.value ? '审计中...' : '立即伪装审计'),
              h('button', { type: 'button', class: 'btn primary sm', disabled: checking.value, onClick: runCheckNow }, checking.value ? '巡检中...' : '立即巡检官方版本'),
            ]),
          ]),
          h('div', { class: 'cph-cfg-body', style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
            h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(min(100%, 190px), 1fr))', gap: '10px', 'align-items': 'end' } }, [
              h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                h('label', null, '启用后台定时巡检'),
                h('label', { class: 'row', style: { gap: '8px', cursor: 'pointer', padding: '7px 0' } }, [
                  h('input', { type: 'checkbox', checked: !!form.value.enabled, onChange: (ev) => { form.value.enabled = ev.target.checked; } }),
                  h('span', { style: { 'font-size': '12.5px' } }, form.value.enabled ? '已开启（后台定时探测）' : '未开启（仅手动）'),
                ]),
              ]),
              h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                h('label', null, '巡检周期'),
                h('select', { class: 'select', value: String(form.value.intervalMin), onChange: (ev) => { form.value.intervalMin = Number(ev.target.value); } },
                  INTERVALS.map((it) => h('option', { key: it.v, value: String(it.v) }, it.label))),
              ]),
              h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                h('label', null, '发现新版本与 AI 改写策略'),
                h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '5px', padding: '4px 0' } }, [
                  h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                    h('input', { type: 'checkbox', checked: !form.value.downloadEnabled, onChange: (ev) => { form.value.downloadEnabled = !ev.target.checked; } }),
                    h('span', null, '直接采用本地内置客户端（轻量模式：仅版本热更 + 实网探活，不反复下载/删除安装包）'),
                  ]),
                  h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                    h('input', { type: 'checkbox', checked: !!form.value.allowAiCodePatch, onChange: (ev) => { form.value.allowAiCodePatch = ev.target.checked; } }),
                    h('span', null, '允许 AI 直接改写加密 / 鉴权 / 协议源码（不限制 Tier 3，沙盒语法校验 + 自动备份 + 失败回滚）'),
                  ]),
                  h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                    h('input', { type: 'checkbox', checked: form.value.aiAnalyzeEnabled, onChange: ev => { form.value.aiAnalyzeEnabled = ev.target.checked; } }),
                    h('span', null, '启用 AI 升级分析与异常自愈（结合下方模型）'),
                  ]),
                  h('label', { style: { display: 'flex', 'flex-direction': 'column', gap: '3px', 'font-size': '12px' } }, [
                    h('span', { class: 'text-muted' }, '首选分析 / 改写模型（留空自动选择本机可用路由）'),
                    h('input', { class: 'input mono', list: 'cph-dw-model-list', value: form.value.aiModelKey, maxlength: 120, placeholder: '留空自动选择，或从下拉框选模型', onInput: ev => { form.value.aiModelKey = ev.target.value; } }),
                    h('datalist', { id: 'cph-dw-model-list' },
                      (status.value?.availableModels || []).map((m) => h('option', { key: m.key, value: m.key }, m.label || m.model))),
                  ]),
                  h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                    h('input', { type: 'checkbox', checked: !!form.value.autoDeploy, onChange: (ev) => { form.value.autoDeploy = ev.target.checked; } }),
                    h('span', null, '自动热部署生效（零重启，可选）'),
                  ]),
                  isPublisher.value
                    ? h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                        h('input', { type: 'checkbox', checked: !!form.value.autoPush, onChange: (ev) => { form.value.autoPush = ev.target.checked; } }),
                        h('span', null, '自动对接推送给下游'),
                      ])
                    : (isReceiver.value
                        ? null
                        : h('button', { class: 'btn sm', type: 'button', onClick: () => navigate('sync', 'down') }, '自动推送：前往发送端设置')),
                  h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                    h('input', { type: 'checkbox', checked: form.value.auditEnabled, onChange: ev => { form.value.auditEnabled = ev.target.checked; } }),
                    h('span', null, '巡检后执行审计'),
                  ]),
                  h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                    h('input', { type: 'checkbox', checked: !!form.value.notifyWebhook, onChange: (ev) => { form.value.notifyWebhook = ev.target.checked; } }),
                    h('span', null, '发送 Webhook 告警'),
                  ]),
                ]),
              ]),
              h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                h('label', null, '审计与状态'),
                h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap', padding: '4px 0' } }, [
                  h('span', { class: wt(['pill', status.value?.running ? 'amber' : 'green']), style: { 'font-size': '10.5px' } }, status.value?.running ? '巡检进行中' : '空闲'),
                  h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, status.value?.nextRunAt ? '下次：' + fmtTimeBj(status.value.nextRunAt) : '未安排下次巡检'),
                ]),
              ]),
            ]),
            h('div', { style: { padding: '10px', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)', display: 'flex', 'flex-direction': 'column', gap: '8px' } }, [
              h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px', 'flex-wrap': 'wrap' } }, [
                h('div', null, [
                  h('strong', { style: { 'font-size': '12.5px' } }, `本地内置客户端监控范围（${form.value.watchedClients.length === 0 ? '全部 ' + clientRows.value.length + ' 个内置客户端' : '已选 ' + form.value.watchedClients.length + ' / ' + clientRows.value.length}）`),
                  h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } }, '留空即监控全部内置客户端；也可只勾选关心的内置客户端，未勾选的不探测、不下载、不更新。'),
                ]),
                h('div', { class: 'row', style: { gap: '6px' } }, [
                  h('button', { type: 'button', class: 'btn sm', onClick: () => { form.value.watchedClients = []; } }, '全部内置客户端'),
                  h('button', { type: 'button', class: 'btn sm', onClick: () => { form.value.watchedClients = ['workbuddyCn', 'workbuddyIntl', 'raccoon', 'zcode', 'muse'].filter((k) => clientRows.value.some((c) => c.key === k)); } }, '仅选主力'),
                ]),
              ]),
              h('div', { style: { display: 'flex', 'flex-wrap': 'wrap', gap: '6px' } },
                clientRows.value.map((c) => {
                  const active = form.value.watchedClients.length === 0 || form.value.watchedClients.includes(c.key);
                  return h('label', {
                    key: c.key,
                    style: { display: 'inline-flex', 'align-items': 'center', gap: '5px', padding: '4px 8px', border: '1px solid var(--border)', 'border-radius': '6px', background: active ? 'var(--surface)' : 'transparent', cursor: 'pointer', 'font-size': '11.5px', opacity: active ? '1' : '0.6' },
                  }, [
                    h('input', {
                      type: 'checkbox',
                      checked: active,
                      onChange: (ev) => {
                        const allKeys = clientRows.value.map((x) => x.key);
                        const cur = form.value.watchedClients.length === 0 ? [...allKeys] : [...form.value.watchedClients];
                        const next = ev.target.checked ? [...new Set([...cur, c.key])] : cur.filter((x) => x !== c.key);
                        form.value.watchedClients = next.length >= allKeys.length ? [] : next;
                      },
                    }),
                    h('span', null, c.label),
                  ]);
                })),
            ]),
            h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '6px' } }, [
              h('button', { type: 'button', class: 'btn primary sm', disabled: saving.value || !watchDraft.dirty.value, onClick: saveConfig }, saving.value ? '保存中...' : '保存监控配置'),
            ]),
          ]),
        ]);

      const versions = () => h('section', { class: 'cph-cfg-card' }, [
          h('div', { class: 'cph-cfg-head' }, [
            h('div', null, [
              h('div', { class: 'cph-cfg-title' }, `${clientCount.value} 路官方客户端版本对照`),
              h('div', { class: 'cph-cfg-sub' }, '对照内置版本、当前生效版本与最近一次巡检结果。刷新状态不会触发巡检。'),
            ]),
            (status.value?.state?.pendingUpdates || []).length > 0
              ? h('button', { type: 'button', class: 'btn sm', disabled: recovering.value || !!actionBusy.value, onClick: runRecoverNow }, recovering.value ? '调度中…' : '立即触发自主迭代')
              : null,
          ]),
          h('div', { class: 'cph-cfg-body' }, [
            h('div', { class: 'watch-filter' }, [
              h('input', { class: 'input', type: 'search', placeholder: '搜索客户端、标识或版本', 'aria-label': '搜索客户端', value: query.value, onInput: e => { query.value = e.target.value; } }),
              h('select', { class: 'select', 'aria-label': '筛选状态', value: filter.value, onChange: e => { filter.value = e.target.value; } }, [
                h('option', { value: 'all' }, '全部状态'), h('option', { value: 'pending' }, '有待处理项'),
                ...Array.from(new Set(clientRows.value.map(c => c.stateLabel).concat(filter.value === 'all' || filter.value === 'pending' ? [] : [filter.value]))).map(label => h('option', { value: label }, label)),
              ]),
              h('span', { class: 'text-muted' }, `${visibleRows.value.length} / ${clientRows.value.length}`),
            ]),
            visibleRows.value.length === 0
              ? h('div', { class: 'text-muted', style: { 'font-size': '12px' } }, loading.value ? '正在加载版本状态...' : clientRows.value.length ? '没有符合筛选条件的客户端' : '暂无版本数据')
              : h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fill, minmax(min(100%, 250px), 1fr))', gap: '8px' } },
                  visibleRows.value.map((c) => h('div', {
                    key: c.key,
                    style: { padding: '8px 10px', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)' },
                  }, [
                    h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px' } }, [
                      h('strong', { style: { 'font-size': '12.5px', color: 'var(--ink)' } }, c.label),
                      h('span', { class: wt(['pill', c.tone]), style: { 'font-size': '10.5px' } }, c.stateLabel),
                    ]),
                    h('div', { class: 'mono', style: { 'font-size': '12px', 'margin-top': '4px', color: 'var(--ink)' } }, `生效 v${c.active} · 内置 v${c.baked}`),
                    h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } },
                      c.live
                        ? (c.live.skipped ? '无公开版本探测源（手动/协议同步维护）' : (c.live.ok === false ? `探测失败：${c.live.error || '未知错误'}` : `检测版本 v${c.live.version} · 检测于 ${fmtTimeBj(c.live.checkedAt)}${c.live.dismissed ? ' · 已忽略提醒' : ''}`))
                        : '尚未探测'),
                    c.live?.ok === false && h('div', { class: 'text-muted' }, `连续失败 ${c.live.consecutiveFailures ?? 1} 次 · ${c.live.lastSuccessAt ? `上次成功 ${fmtTimeBj(c.live.lastSuccessAt)}，当时 v${c.live.version}` : '暂无成功时间记录'}`),
                    c.pending?.deploy?.reason && h('div', { class: 'watch-alert' }, c.pending.deploy.reason),
                    c.pending?.deploy?.status === 'error' && h('div', { class: 'watch-alert' }, c.pending.deploy.error || '部署未完成，请查看操作记录'),
                    c.pending && c.pending.to !== c.active && !c.pending.superseded && !c.pending.deploy && h('div', { class: 'muted' }, status.value.alertOnly ? '仅告警，不自动部署' : !status.value.config.enabled ? '定时巡检已关闭' : !status.value.config.autoDeploy ? '自动部署已关闭' : `待处理版本 v${c.pending.to}`),
                    c.pending?.review ? h('div', { class: 'muted' }, `v${c.pending.review.version} 仍待审核，当前 v${c.active}。请在上游接口状态中复核。`) : null,
                    c.pending?.quarantined ? h('div', { class: 'watch-alert', style: { 'font-size': '11.5px', 'margin-top': '2px' } }, `已隔离 v${c.pending.quarantined.version}：${c.pending.quarantined.reason}`) : null,
                    c.pending?.iteration
                      ? h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } },
                          `自主迭代：第 ${c.pending.iteration.attempts || 0}/${c.pending.iteration.maxAttempts || 4} 轮 · ${strategyLabels[c.pending.iteration.strategy] || c.pending.iteration.strategy || '自动'}` +
                          (c.pending.iteration.nextRetryAt ? ` · 下次自动重试 ${fmtTimeBj(c.pending.iteration.nextRetryAt)}` : ''))
                      : null,
                    c.pending?.deploy?.canary
                      ? h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } },
                          `金丝雀验证：${canaryLabels[c.pending.deploy.canary.status] || c.pending.deploy.canary.status} · ${c.pending.deploy.canary.summary || ''}`)
                      : null,
                    c.pending?.deploy?.reason && !c.pending.review ? h('div', { class: 'muted' }, c.pending.deploy.reason) : null,
                    c.pending && c.pending.download
                      ? h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } },
                          c.pending.download.status === 'downloaded' || c.pending.download.status === 'exists'
                            ? `安装包：${c.pending.download.status === 'downloaded' ? '已下载' : '已存在'} ${fmtSize(c.pending.download.size)}`
                            : `安装包：${c.pending.download.reason || c.pending.download.error || c.pending.download.status}`)
                      : null,
                    c.pending && c.pending.deploy && c.pending.deploy.status === 'deployed'
                      ? h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } }, `已热部署 v${c.pending.deploy.version} · ${fmtTimeBj(c.pending.deploy.at)}`)
                      : null,
                    c.pending && c.pending.push
                      ? h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } },
                          c.pending.push.status === 'pushed'
                            ? `已推送下游 ${c.pending.push.pushedCount ?? 0}/${c.pending.push.totalTargets ?? 0} · ${fmtTimeBj(c.pending.push.at)}`
                            : `推送：${c.pending.push.reason || c.pending.push.error || c.pending.push.status}`)
                      : null,
                    c.pending && c.pending.analysis && c.pending.analysis.diff
                      ? h('div', { style: { 'font-size': '11px', 'margin-top': '5px', padding: '6px 8px', background: 'rgba(59,130,246,0.08)', 'border-radius': '6px', color: 'var(--text)' } }, [
                          h('div', { style: { 'font-weight': '600', 'margin-bottom': '2px' } },
                            `${c.pending.analysis.aiUsed ? 'AI 报告' : '未验证，非有效 AI 报告'}（风险: ${c.pending.analysis.diff.breakingRisk || 'low'}${c.pending.analysis.modelUsed ? ' · ' + c.pending.analysis.modelUsed : ''}）`),
                          c.pending.analysis.diff.tier ? h('div', {}, `Tier ${c.pending.analysis.diff.tier} · ${c.pending.analysis.diff.tierLabel}`) : null,
                          h('div', { class: 'muted' }, c.pending.analysis.diff.summary || ''),
                          h('div', { class: 'muted' }, `扫描 ${c.pending.analysis.extracted?.scannedFiles ?? '—'} 个文件 · 分析耗时 ${c.pending.analysis.durationMs ?? '—'} ms`),
                          c.pending.analysis.aiReview ? h('div', { class: 'muted' }, `AI 复审 · ${c.pending.analysis.aiReview.modelUsed || '未获得有效结果'}：${c.pending.analysis.aiReview.summary}`) : null,
                          ...(c.pending.analysis.reviewTasks || []).map(task => h('div', { class: 'muted' }, task)),
                        ])
                      : null,
                    c.pending
                      ? h('div', { class: 'row', style: { gap: '4px', 'margin-top': '6px', 'flex-wrap': 'wrap' } }, [
                          h('span', { class: 'pill amber', style: { 'font-size': '10px' } }, c.pending.superseded ? `历史版本 v${c.pending.to}` : `待同步 → v${c.pending.to}`),
                          h('button', { type: 'button', class: 'btn sm', disabled: !!actionBusy.value, onClick: () => runUpdateAction('download', c.key, c.pending.to) },
                            actionBusy.value === `download:${c.key}` ? '下载中...' : (c.pending.download && (c.pending.download.status === 'downloaded' || c.pending.download.status === 'exists') ? '重新检查安装包' : '下载安装包')),
                          h('button', { type: 'button', class: 'btn sm', disabled: !!actionBusy.value, onClick: () => runUpdateAction('analyze', c.key, c.pending.to) },
                            actionBusy.value === `analyze:${c.key}` ? 'AI分析中...' : 'AI分析对比'),
                          c.pending.deploy && c.pending.deploy.status === 'deployed'
                            ? null
                            : h('button', { type: 'button', class: 'btn sm primary', disabled: !!actionBusy.value || !!c.pending.review || c.pending.superseded, onClick: () => runUpdateAction('ai-upgrade', c.key, c.pending.to) },
                                actionBusy.value === `ai-upgrade:${c.key}` ? 'AI升级中...' : 'AI分析并升级覆盖'),
                          c.pending.deploy && c.pending.deploy.status === 'deployed'
                            ? null
                            : h('button', { type: 'button', class: 'btn sm', disabled: !!actionBusy.value || !!c.pending.review || c.pending.superseded, onClick: () => runUpdateAction('retry', c.key, c.pending.to) },
                                actionBusy.value === `retry:${c.key}` ? '迭代中...' : '立即重试迭代'),
                          c.pending.deploy && c.pending.deploy.status === 'deployed'
                            ? null
                            : h('button', { type: 'button', class: 'btn sm', disabled: !!actionBusy.value || !!c.pending.review || !!c.pending.analysis?.aiReview || c.pending.superseded, onClick: () => runUpdateAction('deploy', c.key, c.pending.to) },
                                actionBusy.value === `deploy:${c.key}` ? '部署中...' : '仅热部署版本'),
                          isPublisher.value && (!c.pending.deploy || c.pending.deploy.status !== 'deployed')
                            ? h('button', { type: 'button', class: 'btn sm', disabled: !!actionBusy.value || !!c.pending.review || !!c.pending.analysis?.aiReview || c.pending.superseded, onClick: () => runUpdateAction('deploy', c.key, c.pending.to, { pushAfterDeploy: true }) },
                                actionBusy.value === `deploy:${c.key}` ? '部署中...' : '部署并推送下游')
                            : null,
                          isPublisher.value
                            ? h('button', { type: 'button', class: 'btn sm', disabled: !!actionBusy.value || !!c.pending.review || !!c.pending.analysis?.aiReview || c.active !== c.pending.to, onClick: () => runUpdateAction('push', c.key, c.pending.to) },
                                actionBusy.value === `push:${c.key}` ? '推送中...' : '仅推送下游')
                            : null,
                          h('button', { type: 'button', class: 'btn sm', disabled: !!actionBusy.value, onClick: () => runUpdateAction('dismiss', c.key, c.pending.to) }, '忽略'),
                        ])
                      : null,
                    status.value?.config?.allowAiCodePatch && status.value?.aiCodePatchReady
                      ? h('div', { class: 'row', style: { gap: '4px', 'margin-top': '6px', 'flex-wrap': 'wrap' } }, [
                          h('button', {
                            type: 'button',
                            class: 'btn sm',
                            disabled: !!actionBusy.value,
                            onClick: () => {
                              const note = window.prompt(`为 ${c.label} 触发 AI 自主源码改写（可修改加密/鉴权/协议/活动代码；留空按默认最新状态自检）：`, '');
                              if (note === null) return;
                              runUpdateAction('ai-code-patch', c.key, c.pending?.to || c.active, { instructions: note });
                            },
                          }, actionBusy.value === `ai-code-patch:${c.key}` ? 'AI改写中...' : 'AI源码改写（含加密/鉴权）'),
                        ])
                      : null,
                  ]))
                ),
          ]),
        ]);

      const audit = () => [h('section', { class: 'cph-cfg-card' }, [
          h('div', { class: 'cph-cfg-head' }, [
            h('div', null, [
              h('div', { class: 'cph-cfg-title' }, '请求伪装审计结果'),
              h('div', { class: 'cph-cfg-sub' }, '核对源码通道伪装常量 / UA 字符串是否与当前生效版本一致，并扫描旧版本残留 · 上次审计：' + fmtTimeBj(status.value?.state?.lastAuditAt)),
            ]),
            auditSummary.value
              ? h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                  h('span', { class: 'pill green', style: { 'font-size': '11px' } }, `PASS ${auditSummary.value.pass ?? 0}`),
                  h('span', { class: wt(['pill', (auditSummary.value.warn ?? 0) > 0 ? 'amber' : 'green']), style: { 'font-size': '11px' } }, `WARN ${auditSummary.value.warn ?? 0}`),
                  h('span', { class: wt(['pill', (auditSummary.value.fail ?? 0) > 0 ? 'red' : 'green']), style: { 'font-size': '11px' } }, `FAIL ${auditSummary.value.fail ?? 0}`),
                ])
              : null,
          ]),
          h('div', { class: 'cph-cfg-body' }, [
            auditFindings.value.length === 0
              ? h('div', { class: 'text-muted', style: { 'font-size': '12px' } }, status.value?.state?.lastAuditAt ? '无发现（伪装常量与当前基线全部一致）' : '尚未执行审计')
              : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '4px' } },
                  auditFindings.value.map((f, i) => h('div', { key: i, class: 'row', style: { gap: '8px', 'align-items': 'flex-start', 'font-size': '12px' } }, [
                    h('span', { class: wt(['pill', f.level === 'FAIL' ? 'red' : 'amber']), style: { 'font-size': '10.5px', 'flex-shrink': '0' } }, f.level),
                    h('span', { class: 'text-muted', style: { 'flex-shrink': '0' } }, `[${f.area}]`),
                    h('span', { style: { color: 'var(--ink-secondary)', 'word-break': 'break-all' } }, f.message),
                  ]))),
          ]),
        ]),

        experience.value
          ? h('section', { class: 'cph-cfg-card' }, [
              h('div', { class: 'cph-cfg-head' }, [
                h('div', null, [
                  h('div', { class: 'cph-cfg-title' }, '自主迭代经验库'),
                  h('div', { class: 'cph-cfg-sub' }, '持久化记录各客户端成功收敛、自动降级自愈、金丝雀回滚与异常版本隔离，供后续 AI 分析与重试策略参考'),
                ]),
                h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                  h('span', { class: 'pill green', style: { 'font-size': '11px' } }, `最近 25 条事件中探活通过 ${experience.value.metrics?.recentPassed ?? 0}`),
                  h('span', { class: 'pill slate', style: { 'font-size': '11px' } }, `自动修复 ${experience.value.metrics?.totalAutoHealed ?? 0}`),
                  h('span', { class: wt(['pill', (experience.value.metrics?.totalRollbacks ?? 0) > 0 ? 'amber' : 'slate']), style: { 'font-size': '11px' } }, `回滚 ${experience.value.metrics?.totalRollbacks ?? 0}`),
                  h('span', { class: wt(['pill', (experience.value.metrics?.quarantinedCount ?? 0) > 0 ? 'red' : 'slate']), style: { 'font-size': '11px' } }, `已隔离 ${experience.value.metrics?.quarantinedCount ?? 0}`),
                ]),
              ]),
              h('div', { class: 'cph-cfg-body', style: { display: 'flex', 'flex-direction': 'column', gap: '8px' } }, [
                (experience.value.quarantined || []).length > 0
                  ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '4px' } },
                      experience.value.quarantined.map((q) => h('div', {
                        key: `${q.key}@${q.version}`,
                        class: 'row',
                        style: { 'justify-content': 'space-between', gap: '8px', padding: '6px 10px', border: '1px solid var(--border)', 'border-radius': '6px', 'font-size': '12px' },
                      }, [
                        h('span', null, `已隔离 ${q.key} v${q.version} · ${q.reason}`),
                        h('button', { type: 'button', class: 'btn sm', disabled: !!actionBusy.value, onClick: () => runUpdateAction('clear-quarantine', q.key, q.version) }, '解除隔离'),
                      ])))
                  : null,
                (experience.value.recentEvents || []).length === 0
                  ? h('div', { class: 'text-muted', style: { 'font-size': '12px' } }, '尚无自主迭代经验记录，首次自动部署与金丝雀验证完成后将自动沉淀。')
                  : (experience.value.recentEvents || []).slice(0, 12).map((ev, i) => h('div', {
                      key: i,
                      class: 'row',
                      style: { 'justify-content': 'space-between', gap: '8px', padding: '5px 10px', border: '1px solid var(--border)', 'border-radius': '6px', 'font-size': '12px', 'flex-wrap': 'wrap' },
                    }, [
                      h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                        h('span', { class: wt(['pill', ev.type === 'converged' && ev.canaryStatus === 'passed' ? 'green' : ev.type === 'rollback' || ev.type === 'quarantined' ? 'red' : 'amber']), style: { 'font-size': '10.5px' } },
                          ev.type === 'converged' ? (ev.canaryStatus === 'passed' ? '探活通过' : '未确认') : ev.type === 'rollback' ? '已回滚' : ev.type === 'quarantined' ? '已隔离' : '失败记录'),
                        h('span', { style: { color: 'var(--ink-secondary)' } },
                          `${ev.key}${ev.to ? ' v' + ev.to : ''}${ev.strategy ? ' · ' + (strategyLabels[ev.strategy] || ev.strategy) : ''}${ev.canaryStatus ? ' · ' + (canaryLabels[ev.canaryStatus] || ev.canaryStatus) : ''}${ev.reason ? ' · ' + ev.reason : ''}`),
                      ]),
                      h('span', { class: 'mono text-muted', style: { 'font-size': '11px' } }, fmtTimeBj(ev.at)),
                    ])),
              ]),
            ])
          : null,
        (status.value?.codePatches || []).length > 0
          ? h('section', { class: 'cph-cfg-card' }, [
              h('div', { class: 'cph-cfg-head' }, [
                h('div', null, [
                  h('div', { class: 'cph-cfg-title' }, `AI 源码改写与备份快照（${status.value.codePatches.length} 条）`),
                  h('div', { class: 'cph-cfg-sub' }, '每次 AI 修改加密 / 鉴权 / 协议源码前均已保存完整原文件备份，支持一键无损回滚。'),
                ]),
              ]),
              h('div', { class: 'cph-cfg-body', style: { display: 'flex', 'flex-direction': 'column', gap: '6px' } },
                status.value.codePatches.slice(0, 12).map((cp) => h('div', {
                  key: cp.patchId,
                  class: 'row',
                  style: { 'justify-content': 'space-between', gap: '8px', padding: '6px 10px', border: '1px solid var(--border)', 'border-radius': '6px', 'font-size': '12px', 'flex-wrap': 'wrap' },
                }, [
                  h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '2px' } }, [
                    h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                      h('span', { class: wt(['pill', cp.rolledBackAt ? 'slate' : 'green']), style: { 'font-size': '10.5px' } }, cp.rolledBackAt ? '已回滚' : '已生效'),
                      h('strong', null, `${cp.key}${cp.to ? ' v' + cp.to : ''}`),
                      h('span', { class: 'mono text-muted', style: { 'font-size': '11px' } }, `${(cp.files || []).join(', ')}`),
                    ]),
                    h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, `${cp.summary || 'AI 源码补丁'}${cp.modelUsed ? ' · ' + cp.modelUsed : ''} · ${fmtTimeBj(cp.at)}`),
                  ]),
                  !cp.rolledBackAt
                    ? h('button', { type: 'button', class: 'btn sm danger', disabled: !!actionBusy.value, onClick: () => cphConfirmDanger(`确认回滚补丁 ${cp.patchId} 并恢复原始源码？`) && runUpdateAction('rollback-patch', cp.key, cp.to, { patchId: cp.patchId }) }, '回滚补丁')
                    : null,
                ]))),
            ])
          : null,
        historyRows.value.length > 0
          ? h('section', { class: 'cph-cfg-card' }, [
              h('div', { class: 'cph-cfg-head' }, [
                h('div', null, [
                  h('div', { class: 'cph-cfg-title' }, '巡检与更新事件历史'),
                  h('div', { class: 'cph-cfg-sub' }, `最近 ${historyRows.value.length} 条（同一版本更新只告警一次，不重复刷屏）`),
                ]),
              ]),
              h('div', { class: 'cph-cfg-body', style: { display: 'flex', 'flex-direction': 'column', gap: '6px' } },
                historyRows.value.map((rec, i) => h('div', {
                  key: i,
                  class: 'row',
                  style: { 'justify-content': 'space-between', gap: '8px', padding: '6px 10px', border: '1px solid var(--border)', 'border-radius': '6px', 'font-size': '12px', 'flex-wrap': 'wrap' },
                }, [
                  h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                    h('span', { class: wt(['pill', rec.type === 'check-error' ? 'red' : 'slate']), style: { 'font-size': '10.5px' } },
                      eventLabels[rec.type] || rec.type || '记录'),
                    h('span', { style: { color: 'var(--ink-secondary)' } }, rec.error || (rec.updates || [rec]).map(u => [u.key, [u.from, u.to].filter(Boolean).join(' → '), u.verification ? [u.aiUsed ? 'AI 报告有效' : '仅版本', u.model, u.durationMs != null ? `${u.durationMs} ms` : '', u.appliedOverrides ? '含配置覆盖' : '无额外覆盖'].filter(Boolean).join(' · ') : ''].filter(Boolean).join(' ')).join('，') || rec.note || '—'),
                  ]),
                  h('span', { class: 'mono text-muted', style: { 'font-size': '11.5px' } }, fmtTimeBj(rec.at)),
                ]))),
            ])
          : null];

      const sync = () => h('section', { class: 'cph-cfg-card' }, [
          h('div', { class: 'cph-cfg-head' }, [
            h('div', null, [
              h('div', { class: 'cph-cfg-title' }, '协议更新外接 Key 推送与同步（内置可选）'),
              h('div', { class: 'cph-cfg-sub' }, (isPublisher.value
                ? '发送端已开启：可对外签发 Key、管理下游推送目标并一键推送全部客户端协议'
                : (isReceiver.value ? '接收端已开启，更新处理方式见高级设置' : '支持接收上游协议更新（对接上游 Key），或开启发送端对外签发 Key 推送下游')
                ) + ` · 当前修订 rev.${psStatus.value?.revision ?? 1}`),
            ]),
            h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
              h('span', { class: wt(['pill', psForm.value.enabled ? 'green' : 'slate']), style: { 'font-size': '10.5px' } }, psForm.value.enabled ? '已启用' : '未启用'),
              h('button', { type: 'button', class: 'btn primary sm', disabled: psSaving.value || !syncDraft.dirty.value, onClick: () => savePsConfig() }, psSaving.value ? '保存中...' : '保存同步配置'),
            ]),
          ]),
          h('div', { class: 'cph-cfg-body', style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
            h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))', gap: '10px', 'align-items': 'end' } }, [
              h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                h('label', null, '同步模块总开关'),
                h('label', { class: 'row', style: { gap: '8px', cursor: 'pointer', padding: '6px 0' } }, [
                  h('input', { type: 'checkbox', checked: !!psForm.value.enabled, onChange: (ev) => { psForm.value.enabled = ev.target.checked; } }),
                  h('span', { style: { 'font-size': '12.5px' } }, psForm.value.enabled ? '已开启协议外接同步' : '关闭（默认不对外暴露）'),
                ]),
              ]),
              h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                h('label', null, '本机节点名称'),
                h('input', { class: 'input', value: psForm.value.nodeName, placeholder: '例如: main-node', onInput: (ev) => { psForm.value.nodeName = ev.target.value; } }),
              ]),
            ]),

            // Role switches: isolate active single role (receiver-only hides sender UI, publisher-only hides receiver UI)
            (() => {
              const receiverOnly = isReceiver.value && !isPublisher.value;
              const publisherOnly = isPublisher.value && !isReceiver.value;
              return h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', gap: '10px' } }, [
                !publisherOnly
                  ? h('div', { class: 'watch-role', 'data-role': 'up', style: { padding: '12px', border: focusRole.value === 'up' ? '1px solid var(--ink)' : '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)' } }, [
                      h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '6px' } }, [
                        h('strong', { style: { 'font-size': '12.5px' } }, '接收端（对接上游，接收更新）'),
                        h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                          h('input', { type: 'checkbox', checked: !!psForm.value.receiverEnabled, onChange: (ev) => toggleRole('receiverEnabled', ev.target.checked) }),
                          h('span', null, '开启接收（立即保存）'),
                        ]),
                      ]),
                      h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, '开启后只需在下方填写上游地址与对方外接 Key 完成对接；本机仅暴露接收推送接口，不对外提供发布能力。'),
                    ])
                  : null,
                !receiverOnly
                  ? h('div', { class: 'watch-role', 'data-role': 'down', style: { padding: '12px', border: focusRole.value === 'down' ? '1px solid var(--ink)' : '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)' } }, [
                      h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '6px' } }, [
                        h('strong', { style: { 'font-size': '12.5px' } }, '发送端（对外签发 Key / 主动推下游）'),
                        h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                          h('input', { type: 'checkbox', checked: !!psForm.value.publisherEnabled, onChange: (ev) => toggleRole('publisherEnabled', ev.target.checked) }),
                          h('span', null, '开启发送端（立即保存）'),
                        ]),
                      ]),
                      h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, '开启后才会显示外接 Key 签发、下游推送目标、全客户端协议目录与推送按钮。'),
                    ])
                  : null,
              ]);
            })(),

            !psForm.value.enabled && (psForm.value.receiverEnabled || psForm.value.publisherEnabled)
              ? h('p', { class: 'watch-alert' }, '同步总开关已关闭。开启总开关并保存同步配置后，已选角色才会运行。') : null,
            focusRole.value === 'up' && !isReceiver.value
              ? h('p', { class: 'cph-cfg-sub' }, '上游对接未运行。开启接收后，可填写上游地址、外接 Key，并设置自动拉取与更新确认方式。') : null,
            focusRole.value === 'down' && !isPublisher.value
              ? h('p', { class: 'cph-cfg-sub' }, '下游推送未运行。开启发送端后，可签发外接 Key、添加下游并管理推送。') : null,
            // ── Receiver: only needs to connect to upstream (advanced options collapsed) ──
            isReceiver.value
              ? h('div', { style: { border: '1px solid var(--border)', 'border-radius': '8px', padding: '10px', display: 'flex', 'flex-direction': 'column', gap: '10px' } }, [
                  h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '8px' } }, [
                    h('div', { class: 'row', style: { 'justify-content': 'space-between', 'flex-wrap': 'wrap', gap: '6px' } }, [
                      h('strong', { class: 'watch-upstream', style: { 'font-size': '12.5px' } }, '对接上游协议源'),
                      h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, '填写上游地址和外接 Key。是否自动生效由高级设置决定。'),
                    ]),
                    h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(min(100%, 168px), 1fr))', gap: '6px', 'align-items': 'center' } }, [
                      h('input', { class: 'input', value: newUps.value.name, placeholder: '备注名', onInput: (ev) => { newUps.value.name = ev.target.value; } }),
                      h('input', { class: 'input mono', value: newUps.value.baseUrl, placeholder: '上游地址 https://master.example.com', onInput: (ev) => { newUps.value.baseUrl = ev.target.value; } }),
                      h('input', { class: 'input mono', type: 'password', value: newUps.value.apiKey, placeholder: '对方的外接 Key (cph_ps_...)', onInput: (ev) => { newUps.value.apiKey = ev.target.value; } }),
                      h('input', { class: 'input mono', value: newUps.value.clientFilter, placeholder: '* 或 workbuddyCn,raccoon,zcode', onInput: (ev) => { newUps.value.clientFilter = ev.target.value; } }),
                      h('button', { type: 'button', class: 'btn primary sm', disabled: psBusy.value === 'add-ups', onClick: addUpstreamSource }, psBusy.value === 'add-ups' ? '接入中...' : '接入并同步'),
                    ]),
                    (psStatus.value?.upstreams || []).length > 0
                      ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px' } },
                          (psStatus.value.upstreams || []).map((u) => h('div', {
                            key: u.id,
                            class: 'row',
                            style: { 'justify-content': 'space-between', padding: '6px 10px', border: '1px solid var(--border)', 'border-radius': '6px', 'font-size': '12px', gap: '8px', 'flex-wrap': 'wrap' },
                          }, [
                            h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                              h('strong', null, u.name),
                              h('span', { class: 'mono text-muted', style: { 'font-size': '11.5px' } }, u.baseUrl),
                              h('span', { class: wt(['pill', u.subscribed ? 'green' : 'blue']), style: { 'font-size': '10.5px' } }, u.subscribed ? '已注册实时推送' : '拉取模式'),
                              h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, `范围: ${(u.clientFilter || ['*']).join(',')} · rev.${u.lastRevision || 0}`),
                              u.lastSyncError ? h('span', { class: 'pill red', style: { 'font-size': '10.5px' } }, u.lastSyncError) : null,
                            ]),
                            h('div', { class: 'row', style: { gap: '6px' } }, [
                              h('button', { type: 'button', class: 'btn sm', disabled: psBusy.value === `sync:${u.id}`, onClick: () => syncUpstream(u) }, psBusy.value === `sync:${u.id}` ? '同步中...' : '立即同步'),
                              h('button', { type: 'button', class: 'btn sm danger', onClick: () => removeUpstream(u) }, '移除'),
                            ]),
                          ])))
                      : h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '尚未对接任何外部协议源'),
                  ]),

                  h('div', { class: 'row', style: { 'justify-content': 'space-between', 'flex-wrap': 'wrap', gap: '6px' } }, [
                    h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, `推送接口：POST /api/protocol-sync/receive${psForm.value.selfPublicUrl ? ` · 本机地址 ${psForm.value.selfPublicUrl}` : ''}${psStatus.value?.config?.hasReceiveKey ? ' · 接收密钥已生成' : ''}`),
                    h('button', { type: 'button', class: 'btn sm', onClick: () => { showReceiverAdvanced.value = !showReceiverAdvanced.value; } }, showReceiverAdvanced.value ? '收起高级设置' : '高级设置'),
                  ]),

                  showReceiverAdvanced.value
                    ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '10px', paddingTop: '8px', borderTop: '1px solid var(--border)' } }, [
                        h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: '10px', 'align-items': 'end' } }, [
                          h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                            h('label', null, '本机公网地址（用于自动接收上游推送）'),
                            h('input', { class: 'input mono', value: psForm.value.selfPublicUrl, placeholder: 'https://your-domain.com', onInput: (ev) => { psForm.value.selfPublicUrl = ev.target.value; } }),
                          ]),
                          h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                            h('label', null, '上游兜底定时拉取'),
                            h('select', { class: 'select', value: String(psForm.value.pullIntervalMin), onChange: (ev) => { psForm.value.pullIntervalMin = Number(ev.target.value); } }, [
                              { v: 0, label: '关闭定时拉取（仅推送/手动）' },
                              { v: 5, label: '每 5 分钟' },
                              { v: 15, label: '每 15 分钟' },
                              { v: 30, label: '每 30 分钟' },
                              { v: 60, label: '每 1 小时' },
                              { v: 360, label: '每 6 小时' },
                              { v: 1440, label: '每 24 小时' },
                            ].map((it) => h('option', { key: it.v, value: String(it.v) }, it.label))),
                          ]),
                        ]),
                        h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                          h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '本机接收密钥：'),
                          h('span', { class: 'mono', style: { 'font-size': '11.5px', color: 'var(--ink-secondary)' } },
                            psStatus.value?.config?.receiveKeyMasked || '尚未生成接收密钥'),
                          h('button', { type: 'button', class: 'btn sm', disabled: psBusy.value === 'reveal-rx', onClick: revealReceiveKey }, '复制接收密钥'),
                          h('button', { type: 'button', class: 'btn sm', disabled: psSaving.value, onClick: () => cphConfirmDanger('确定轮换接收密钥吗？轮换后原接收密钥立即失效，下游需更新密钥后才能继续同步。') && savePsConfig({ rotateReceiveKey: true }, {}) }, '轮换密钥'),
                        ]),
                        h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                          h('input', { type: 'checkbox', checked: psForm.value.autoApplyIncoming !== false, onChange: (ev) => { psForm.value.autoApplyIncoming = ev.target.checked; } }),
                          h('span', null, '接收上游更新时自动热生效（关闭则进入待确认列表，由管理员选择性应用）'),
                        ]),
                      ])
                    : null,

                  // Selective incoming pending updates (when autoApplyIncoming is off)
                  (psStatus.value?.incomingPending || []).length > 0
                    ? h('div', { style: { border: '1px solid var(--border)', 'border-radius': '8px', padding: '10px', display: 'flex', 'flex-direction': 'column', gap: '8px' } }, [
                        h('div', { class: 'row', style: { 'justify-content': 'space-between', 'flex-wrap': 'wrap', gap: '6px' } }, [
                          h('strong', { style: { 'font-size': '12.5px' } }, `待确认的上游协议更新（${psStatus.value.incomingPending.length} 项）`),
                          h('button', { type: 'button', class: 'btn sm primary', disabled: !!psBusy.value, onClick: () => handleIncomingPending(null, true) }, psBusy.value === 'incoming-apply' ? '应用中...' : '全部热生效'),
                        ]),
                        h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '5px' } },
                          psStatus.value.incomingPending.map((x) => h('div', {
                            key: `${x.key}@${x.version}`,
                            class: 'row',
                            style: { 'justify-content': 'space-between', padding: '5px 8px', border: '1px solid var(--border)', 'border-radius': '6px', 'font-size': '11.5px', gap: '6px', 'flex-wrap': 'wrap' },
                          }, [
                            h('div', null, [
                              h('strong', null, x.label || x.key),
                              h('span', { class: 'mono text-muted', style: { 'margin-left': '6px' } }, `${x.key} v${x.previousVersion || '?'} → v${x.version}`),
                              h('span', { class: 'text-muted', style: { 'margin-left': '6px' } }, `来源 ${x.source || '-'} · ${fmtTimeBj(x.receivedAt)}`),
                            ]),
                            h('div', { class: 'row', style: { gap: '4px' } }, [
                              h('button', { type: 'button', class: 'btn sm primary', disabled: !!psBusy.value, onClick: () => handleIncomingPending([`${x.key}@${x.version}`], true) }, '热生效'),
                              h('button', { type: 'button', class: 'btn sm', disabled: !!psBusy.value, onClick: () => handleIncomingPending([`${x.key}@${x.version}`], false) }, '忽略'),
                            ]),
                          ]))),
                      ])
                    : null,
                ])
              : null,

            // ── Publisher-only: keys, subscribers, push controls, catalog ──
            isPublisher.value
              ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
                  h('div', { style: { padding: '10px', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)', display: 'flex', 'flex-direction': 'column', gap: '6px' } }, [
                    h('div', { class: 'row', style: { 'justify-content': 'space-between', 'flex-wrap': 'wrap', gap: '6px' } }, [
                      h('strong', { class: 'watch-downstream', style: { 'font-size': '12.5px' } }, '发送端设置'),
                      h('span', { class: 'text-muted mono', style: { 'font-size': '11px' } }, '拉取/订阅：/api/protocol-sync/feed · /subscribe'),
                    ]),
                    h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer', 'font-size': '12px' } }, [
                      h('input', { type: 'checkbox', checked: !!psForm.value.autoPushOnDetect, onChange: (ev) => { psForm.value.autoPushOnDetect = ev.target.checked; } }),
                      h('span', null, '自定义探测源命中新版本时自动推送给所有下游（伪装监控的推送由各自「自动对接推送给下游」开关控制）'),
                    ]),
                  ]),

                  // Publisher keys + downstream subscribers
                  h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))', gap: '10px' } }, [
                    h('div', { style: { border: '1px solid var(--border)', 'border-radius': '8px', padding: '10px', display: 'flex', 'flex-direction': 'column', gap: '8px' } }, [
                      h('strong', { style: { 'font-size': '12.5px' } }, '本机对外签发的外接 Key（给别人接入本机）'),
                      h('div', { class: 'row', style: { gap: '6px' } }, [
                        h('input', { class: 'input', style: { flex: '1' }, value: newKeyLabel.value, placeholder: '备注（如：节点 B）', onInput: (ev) => { newKeyLabel.value = ev.target.value; } }),
                        h('input', { class: 'input mono', style: { width: '130px' }, value: newKeyClients.value, placeholder: '* 或客户端key', onInput: (ev) => { newKeyClients.value = ev.target.value; } }),
                        h('button', { type: 'button', class: 'btn sm primary', disabled: psBusy.value === 'new-key', onClick: createPubKey }, '签发 Key'),
                      ]),
                      newlyCreatedPubKey.value
                        ? h('div', { style: { padding: '6px 8px', border: '1px solid var(--border)', 'border-radius': '6px', background: 'var(--surface-subtle)', 'font-size': '11.5px' } }, [
                            h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px' } }, [
                              h('span', { class: 'mono', style: { 'word-break': 'break-all' } }, '新密钥仅本次可复制，请妥善保存'),
                              h('button', { type: 'button', class: 'btn sm', onClick: () => copyText(newlyCreatedPubKey.value, '外接同步 Key') }, '复制'),
                            ]),
                          ])
                        : null,
                      (psStatus.value?.publishKeys || []).length === 0
                        ? h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '暂未签发外接 Key')
                        : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '5px' } },
                            (psStatus.value.publishKeys || []).map((k) => h('div', {
                              key: k.id,
                              class: 'row',
                              style: { 'justify-content': 'space-between', padding: '5px 8px', border: '1px solid var(--border)', 'border-radius': '6px', 'font-size': '11.5px', gap: '6px' },
                            }, [
                              h('div', null, [
                                h('strong', null, k.label),
                                h('span', { class: 'mono text-muted', style: { 'margin-left': '6px' } }, k.keyMasked),
                                h('span', { class: 'text-muted', style: { 'margin-left': '6px' } }, `调用 ${k.useCount || 0} 次`),
                              ]),
                              h('div', { class: 'row', style: { gap: '4px' } }, [
                                h('button', { type: 'button', class: 'btn sm', onClick: () => togglePubKey(k) }, k.enabled ? '停用' : '启用'),
                                h('button', { type: 'button', class: 'btn sm danger', onClick: () => deletePubKey(k) }, '删除'),
                              ]),
                            ]))),
                    ]),

                    h('div', { style: { border: '1px solid var(--border)', 'border-radius': '8px', padding: '10px', display: 'flex', 'flex-direction': 'column', gap: '8px' } }, [
                      h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px' } }, [
                        h('strong', { style: { 'font-size': '12.5px' } }, `下游推送目标（${(psStatus.value?.subscribers || []).length} 台）`),
                        h('button', { type: 'button', class: 'btn sm primary', disabled: psBusy.value === 'push-all', onClick: () => pushNow({}) }, psBusy.value === 'push-all' ? '推送中...' : '一键全量推送'),
                      ]),
                      h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit,minmax(min(100%,140px),1fr))', gap: '5px' } }, [
                        h('input', { class: 'input', value: newSub.value.name, placeholder: '下游名', onInput: (ev) => { newSub.value.name = ev.target.value; } }),
                        h('input', { class: 'input mono', value: newSub.value.callbackUrl, placeholder: 'https://b.com（自动补全 /api/protocol-sync/receive）', onInput: (ev) => { newSub.value.callbackUrl = ev.target.value; } }),
                        h('input', { class: 'input mono', type: 'password', value: newSub.value.callbackKey, placeholder: '下游接收密钥', onInput: (ev) => { newSub.value.callbackKey = ev.target.value; } }),
                        h('button', { type: 'button', class: 'btn sm', disabled: psBusy.value === 'add-sub', onClick: addManualSubscriber }, '添加'),
                      ]),
                      (psStatus.value?.subscribers || []).length === 0
                        ? h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '暂无下游推送目标（下游拿本机 Key 订阅后会自动出现在这里）')
                        : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '5px' } },
                            (psStatus.value.subscribers || []).map((sub) => h('div', {
                              key: sub.id,
                              class: 'row',
                              style: { 'justify-content': 'space-between', padding: '5px 8px', border: '1px solid var(--border)', 'border-radius': '6px', 'font-size': '11.5px', gap: '6px', 'flex-wrap': 'wrap' },
                            }, [
                              h('div', null, [
                                h('strong', null, sub.name),
                                h('span', { class: 'text-muted', style: { 'margin-left': '6px' } }, sub.source === 'key-subscribe' ? 'Key自动注册' : '手动'),
                                sub.lastPushStatus
                                  ? h('span', { class: wt(['pill', sub.lastPushStatus === 'ok' ? 'green' : 'red']), style: { 'font-size': '10px', 'margin-left': '6px' } }, sub.lastPushStatus)
                                  : null,
                                sub.lastPushError
                                  ? h('div', { style: { color: '#DC2626', 'font-size': '11px', 'margin-top': '2px' } }, `上次推送失败：${sub.lastPushError}`)
                                  : null,
                              ]),
                              h('div', { class: 'row', style: { gap: '4px' } }, [
                                h('button', { type: 'button', class: 'btn sm', disabled: psBusy.value === `push:${sub.id}`, onClick: () => pushNow({ subscriberId: sub.id }) }, '推送'),
                                h('button', { type: 'button', class: 'btn sm danger', onClick: () => removeSubscriber(sub) }, '移除'),
                              ]),
                            ]))),
                    ]),
                  ]),

                  // Full client protocol catalog (publisher mode only)
                  h('div', { style: { border: '1px solid var(--border)', 'border-radius': '8px', padding: '10px', display: 'flex', 'flex-direction': 'column', gap: '10px' } }, [
                    h('div', { class: 'row', style: { 'justify-content': 'space-between', 'flex-wrap': 'wrap', gap: '6px' } }, [
                      h('div', null, [
                        h('strong', { style: { 'font-size': '12.5px' } }, `全客户端协议目录（${(psStatus.value?.clients || []).length} 个 · 每个客户端均可加入与热更新）`),
                        h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } }, '涵盖全部内置通道客户端，支持自定义添加任意新客户端、版本号、User-Agent 模板、附加请求头与自定义探测源，保存后零重启生效并可一键推送至下游'),
                      ]),
                      h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                        h('input', { class: 'input', style: { width: '160px', height: '30px' }, value: clientFilterText.value, placeholder: '搜索客户端/通道...', onInput: (ev) => { clientFilterText.value = ev.target.value; } }),
                        h('button', { type: 'button', class: 'btn primary sm', onClick: () => openEditClient(null) }, '+ 添加客户端协议'),
                      ]),
                    ]),
                    showClientEditor.value
                      ? h('div', { style: { padding: '12px', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)', display: 'flex', 'flex-direction': 'column', gap: '8px' } }, [
                          h('div', { class: 'row', style: { 'justify-content': 'space-between' } }, [
                            h('strong', { style: { 'font-size': '12.5px' } }, '编辑 / 新增客户端协议配置'),
                            h('button', { type: 'button', class: 'btn sm', onClick: () => { showClientEditor.value = false; } }, '收起'),
                          ]),
                          h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(min(100%, 170px), 1fr))', gap: '8px' } }, [
                            h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                              h('label', null, '客户端标识 key'),
                              h('input', { class: 'input mono', value: clientForm.value.key, placeholder: '例如: workbuddyCn / myClient', onInput: (ev) => { clientForm.value.key = ev.target.value; } }),
                            ]),
                            h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                              h('label', null, '显示名称'),
                              h('input', { class: 'input', value: clientForm.value.label, placeholder: '例如: 玻尔桌面端', onInput: (ev) => { clientForm.value.label = ev.target.value; } }),
                            ]),
                            h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                              h('label', null, '绑定通道 channelId'),
                              h('input', { class: 'input mono', value: clientForm.value.channelId, placeholder: '如 workbuddy-cn / trae / *', onInput: (ev) => { clientForm.value.channelId = ev.target.value; } }),
                            ]),
                            h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                              h('label', null, '当前协议/客户端版本'),
                              h('input', { class: 'input mono', value: clientForm.value.version, placeholder: '1.2.3', onInput: (ev) => { clientForm.value.version = ev.target.value; } }),
                            ]),
                          ]),
                          h('div', { style: { display: 'grid', 'grid-template-columns': '1.4fr 1fr', gap: '8px' } }, [
                            h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                              h('label', null, 'User-Agent 覆盖模板（可选，支持 {{version}}）'),
                              h('input', { class: 'input mono', value: clientForm.value.userAgent, placeholder: 'MyClient/{{version}}', onInput: (ev) => { clientForm.value.userAgent = ev.target.value; } }),
                            ]),
                            h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                              h('label', null, '协议变更备注'),
                              h('input', { class: 'input', value: clientForm.value.notes, placeholder: '可选说明', onInput: (ev) => { clientForm.value.notes = ev.target.value; } }),
                            ]),
                          ]),
                          h('div', { style: { display: 'grid', 'grid-template-columns': '1.4fr 0.7fr 0.9fr', gap: '8px' } }, [
                            h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                              h('label', null, '自定义探测源 URL（可选）'),
                              h('input', { class: 'input mono', value: clientForm.value.probeUrl, placeholder: 'https://.../latest.json', onInput: (ev) => { clientForm.value.probeUrl = ev.target.value; } }),
                            ]),
                            h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                              h('label', null, '解析方式'),
                              h('select', { class: 'select', value: clientForm.value.probeMode, onChange: (ev) => { clientForm.value.probeMode = ev.target.value; } }, [
                                { v: 'none', l: '手动维护' }, { v: 'json', l: 'JSON 字段' }, { v: 'yaml', l: 'YAML/正则' },
                                { v: 'npm', l: 'NPM Latest' }, { v: 'pypi', l: 'PyPI JSON' }, { v: 'github', l: 'GitHub Release' },
                              ].map((o) => h('option', { key: o.v, value: o.v }, o.l))),
                            ]),
                            h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                              h('label', null, '字段路径 / 正则'),
                              h('input', { class: 'input mono', value: clientForm.value.probePath, placeholder: '如 data.version', onInput: (ev) => { clientForm.value.probePath = ev.target.value; } }),
                            ]),
                          ]),
                          h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                            h('label', null, '附加请求头覆盖 JSON（可选，支持 {{version}}，禁止覆盖鉴权头）'),
                            h('textarea', { class: 'textarea mono', rows: '2', value: clientForm.value.headersJson, placeholder: '{"X-Client-Version":"{{version}}"}', onInput: (ev) => { clientForm.value.headersJson = ev.target.value; } }),
                          ]),
                          h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '6px' } }, [
                            h('button', { type: 'button', class: 'btn sm', disabled: psBusy.value === 'save-client', onClick: () => saveClientProtocol(false) }, '保存并热生效'),
                            h('button', { type: 'button', class: 'btn primary sm', disabled: psBusy.value === 'save-client-push', onClick: () => saveClientProtocol(true) }, '保存并推送全部下游'),
                          ]),
                        ])
                      : null,

                    h('div', { style: { display: 'grid', 'grid-template-columns': 'repeat(auto-fill, minmax(min(100%, 260px), 1fr))', gap: '8px' } },
                      psClientsFiltered.value.map((c) => h('div', {
                        key: c.key,
                        style: { padding: '8px 10px', border: '1px solid var(--border)', 'border-radius': '8px', background: 'var(--surface-subtle)' },
                      }, [
                        h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '6px' } }, [
                          h('strong', { style: { 'font-size': '12.5px' } }, c.label),
                          h('span', { class: wt(['pill', c.source && c.source !== 'builtin' ? 'blue' : 'slate']), style: { 'font-size': '10px' } }, c.source || 'builtin'),
                        ]),
                        h('div', { class: 'mono', style: { 'font-size': '11.5px', 'margin-top': '3px', color: 'var(--ink)' } }, `${c.key} · v${c.version}${c.channelId ? ` · ${c.channelId}` : ''}`),
                        (c.userAgent || (c.headers && Object.keys(c.headers).length > 0) || (c.runtimeVersions && Object.keys(c.runtimeVersions).length > 0) || (c.pathRewrites && c.pathRewrites.length > 0) || (c.removeHeaders && c.removeHeaders.length > 0) || (c.queryParams && Object.keys(c.queryParams).length > 0) || (c.bodyDefaults && Object.keys(c.bodyDefaults).length > 0))
                          ? h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } }, [
                              c.userAgent ? '已覆写 UA' : '',
                              Object.keys(c.headers || {}).length > 0 ? `附加 ${Object.keys(c.headers).length} 头` : '',
                              (c.removeHeaders || []).length > 0 ? `移除 ${c.removeHeaders.length} 头` : '',
                              Object.keys(c.runtimeVersions || {}).length > 0 ? `运行时 ${Object.keys(c.runtimeVersions).join('/')}` : '',
                              (c.pathRewrites || []).length > 0 ? `路径重写 ${c.pathRewrites.length} 条` : '',
                              Object.keys(c.queryParams || {}).length > 0 ? `查询参数 ${Object.keys(c.queryParams).length} 项` : '',
                              Object.keys(c.bodyDefaults || {}).length > 0 ? `默认字段 ${Object.keys(c.bodyDefaults).length} 项` : '',
                            ].filter(Boolean).join(' · '))
                          : null,
                        h('div', { class: 'row', style: { gap: '4px', 'margin-top': '6px', 'flex-wrap': 'wrap' } }, [
                          h('button', { type: 'button', class: 'btn sm', onClick: () => openEditClient(c) }, '编辑'),
                          c.probeUrl && c.probeMode !== 'none'
                            ? h('button', { type: 'button', class: 'btn sm', disabled: psBusy.value === `probe:${c.key}`, onClick: () => probeCustomClientNow(c, false) }, '探测（只看）')
                            : null,
                          c.probeUrl && c.probeMode !== 'none'
                            ? h('button', { type: 'button', class: 'btn sm', disabled: psBusy.value === `probe:${c.key}`, onClick: () => probeCustomClientNow(c, true) }, '探测并热生效')
                            : null,
                          c.source && c.source !== 'builtin'
                            ? h('button', { type: 'button', class: 'btn sm danger', onClick: () => deleteClientOverride(c) }, c.builtin ? '还原' : '删除')
                            : null,
                        ]),
                      ]))),
                  ]),
                ])
              : null,

            // Subtle role-switch footer when single-role isolation is active
            (isReceiver.value && !isPublisher.value)
              ? h('div', { class: 'row', style: { 'justify-content': 'space-between', paddingTop: '8px', borderTop: '1px dashed var(--border)', gap: '8px' } }, [
                  h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '当前为纯接收端模式，发送端界面与对外发布接口均已隐藏并禁用。'),
                  h('button', { type: 'button', class: 'btn sm', disabled: psSaving.value, onClick: () => savePsConfig({}, { roleMode: 'publisher' }) }, '切换为纯发送端'),
                ])
              : (isPublisher.value && !isReceiver.value)
                ? h('div', { class: 'row', style: { 'justify-content': 'space-between', paddingTop: '8px', borderTop: '1px dashed var(--border)', gap: '8px' } }, [
                    h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '当前为纯发送端模式，接收端界面与上游接收接口均已隐藏并禁用。'),
                    h('button', { type: 'button', class: 'btn sm', disabled: psSaving.value, onClick: () => savePsConfig({}, { roleMode: 'receiver' }) }, '切换为纯接收端'),
                  ])
                : null,
          ]),
        ]);

      function navigate(target, role = '') {
        view.value = target;
        focusRole.value = role;
        if (role === 'up') showReceiverAdvanced.value = true;
        if (role && R.vue.nextTick) R.vue.nextTick(() => {
          const root = document.querySelector('.watch-page');
          const selector = role === 'up' && isReceiver.value ? '.watch-upstream' : role === 'down' && isPublisher.value ? '.watch-downstream' : `[data-role="${role}"]`;
          root?.querySelector(selector)?.scrollIntoView({ block: 'nearest' });
        });
      }
      function shortcuts() {
        const w = status.value?.config;
        const p = psStatus.value?.config;
        const receiver = p?.enabled && p.receiverEnabled;
        const publisher = p?.enabled && p.publisherEnabled;
        const summary = (cfg, error, value) => error ? '读取失败 · 点击重试' : !cfg ? '正在读取…' : value;
        const entry = (id, name, detail, hint, target, role = '') => h('button', {
          key: id, class: 'watch-entry', type: 'button', 'aria-label': name,
          onClick: () => {
            navigate(target, role);
            if ((target === 'sync' ? syncError : watchError).value) refresh();
          },
        }, [h('strong', null, name), h('span', null, detail), h('small', null, hint)]);
        const receiverOnly = receiver && !publisher;
        const publisherOnly = publisher && !receiver;
        return h('div', { class: 'watch-entries' }, [
          entry('schedule', '自动更新', summary(w, watchError.value, w?.enabled ? `每 ${w?.intervalMin} 分钟巡检` : '定时巡检未开启'),
            `${w?.downloadEnabled ? '下载安装包' : '本地内置客户端轻量模式'} · ${w?.allowAiCodePatch ? 'AI 源码改写(含加密/鉴权)' : '仅配置热部署'}`, 'settings'),
          !publisherOnly
            ? entry('up', '上游对接', summary(p, syncError.value, `${receiver ? '接收中' : '接收端关闭'} · ${psStatus.value?.upstreams?.length ?? 0} 个上游`),
                receiver ? `${p.pullIntervalMin ? '每 ' + p.pullIntervalMin + ' 分钟拉取' : '仅推送或手动'} · ${p.autoApplyIncoming ? '自动生效' : '人工确认'}` : '接入上游 · 定时拉取 · 自动生效', 'sync', 'up')
            : null,
          !receiverOnly
            ? entry('down', '下游推送', summary(p, syncError.value, `${publisher ? '发送端开启' : '发送端关闭'} · ${psStatus.value?.subscribers?.length ?? 0} 个下游`),
                '签发密钥 · 下游管理 · 推送设置', 'sync', 'down')
            : null,
        ]);
      }

      return () => {
        const syncView = view.value === 'sync';
        const data = syncView ? psStatus.value : status.value;
        const error = syncView ? syncError.value : watchError.value;
        const edit = syncView ? syncDraft : watchDraft;
        const tabs = [['versions', '版本对照'], ['health', 'AI 调用分析'], ['audit', '审计与历史'], ['settings', '巡检设置'], ['sync', '协议同步']];
        const content = { settings, versions, audit, sync }[view.value];
        return h('div', { class: 'watch-page' }, [
          h('style', null, `.watch-page{grid-column:1/-1;display:grid;grid-template-columns:minmax(0,1fr);gap:12px;min-width:0}.watch-page .row,.watch-page .cph-cfg-head{flex-wrap:wrap}.watch-page .cph-cfg-head{gap:10px}.watch-page :is(div,section,fieldset,input,select){min-width:0;overflow-wrap:anywhere}.watch-page fieldset{display:grid;gap:12px;grid-template-columns:minmax(0,1fr);border:0;padding:0;margin:0}.watch-page .watch-bar{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.watch-page .watch-tabs{border-bottom:1px solid var(--border);gap:2px}.watch-tabs button{background:none;border:0;border-bottom:2px solid transparent;padding:10px 12px;color:var(--muted);font:inherit;cursor:pointer}.watch-tabs button[aria-pressed=true]{color:var(--ink);border-color:currentColor;font-weight:600}.watch-page .watch-filter{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}.watch-filter input{flex:1 1 160px}.watch-filter select{width:auto}.watch-page .watch-alert{font-size:13px;color:#b45309}.watch-page .cph-cfg-card{box-shadow:none}.watch-page .watch-bar .text-muted{font-size:12px}`),
          h('style', null, `.watch-entries{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,215px),1fr));gap:10px}.watch-entry{display:grid;gap:6px;text-align:left;background:var(--surface);padding:12px 14px;border:1px solid var(--border);border-radius:9px;cursor:pointer;color:var(--ink);font:inherit}.watch-entry:hover,.watch-entry:focus-visible{border-color:var(--ink)}.watch-entry strong{font-size:14px}.watch-entry strong:after{content:'›';float:right}.watch-entry span{font-size:13px}.watch-entry small{color:var(--muted);font-size:12px}.watch-page .watch-role{scroll-margin:14px}@media(max-width:550px){.watch-entry{grid-template-columns:auto 1fr;gap:4px 10px}.watch-entry strong:after{display:none}.watch-entry span{text-align:right}.watch-entry small{grid-column:1/-1}}`),
          shortcuts(),
          h('div', { id: 'cph-protocol-slot' }),
          h('nav', { class: 'watch-bar watch-tabs', 'aria-label': '伪装监控分区' }, tabs.map(([id, title]) => h('button', {
            type: 'button', key: id, 'aria-pressed': view.value === id,
            onClick: () => navigate(id),
          }, title + (id === 'settings' && watchDraft.dirty.value || id === 'sync' && syncDraft.dirty.value ? ' · 未保存' : '')))),
          h('div', { class: 'watch-bar' }, [
            h('span', { class: 'text-muted' }, syncView ? `同步配置 · 修订 ${psStatus.value?.revision ?? '—'}` : `上次巡检：${fmtTimeBj(status.value?.state?.lastCheckAt)} · ${status.value?.running ? '巡检中' : status.value?.config?.enabled ? '定时巡检已开启' : '手动巡检'}`),
            h('button', { class: 'btn sm', disabled: busy.value || loading.value || psLoading.value, onClick: refresh }, loading.value || psLoading.value ? '刷新中…' : '刷新状态'),
            !syncView && lastRead.value && h('span', { class: 'text-muted' }, '读取于 ' + fmtTimeBj(lastRead.value)),
            edit.dirty.value && h('button', { class: 'btn sm', disabled: busy.value, onClick: edit.discard }, '放弃未保存修改'),
          ]),
          !syncView && view.value !== 'health' && status.value?.state && (() => {
            const { state, nextRunAt, stateSaveFailed, rollout, experience: exp, autoDeployInFlight } = status.value;
            const summary = state.lastCheckSummary;
            const outcome = !summary ? '暂无结果' : summary.failed ? '巡检中断' : `${summary.partial ? '部分检测' : '最近检测'}：成功 ${summary.okCount}，失败 ${summary.failCount}，跳过 ${summary.skippedCount}`;
            const expMetrics = exp?.metrics;
            return h('div', { class: 'text-muted', style: { fontSize: '12px' } }, [
              rollout && h('div', { role: 'status' }, `最近自动部署记录：${rollout.lastAutoDeployAt ? fmtTimeBj(rollout.lastAutoDeployAt) : '历史中暂无记录'} · 运行版本落后 ${rollout.pending.length} 个客户端${rollout.unknown ? ` · ${rollout.unknown} 条无法核对` : ''}${autoDeployInFlight ? ` · 正在执行 ${autoDeployInFlight} 项自主迭代` : ''}${expMetrics ? ` · 累计自主收敛 ${expMetrics.totalConverged ?? 0} 次（自愈 ${expMetrics.totalAutoHealed ?? 0} / 回滚 ${expMetrics.totalRollbacks ?? 0}）` : ''}`),
              rollout?.stalledCount > 0 && h('div', { class: 'watch-alert', role: 'alert' }, `已积压至少 ${rollout.thresholdMin} 分钟：` + rollout.pending.filter(p => p.stalled).map(p => `${p.key} ${p.active} → ${p.target}`).join('、')),
              `${outcome} · 最近全量巡检成功：${state.lastSuccessAt ? fmtTimeBj(state.lastSuccessAt) : '暂无记录'} · 连续异常 ${state.consecutiveFailures ?? 0} 轮`,
              nextRunAt ? ` · 下次巡检：${fmtTimeBj(nextRunAt)}` : '',
              stateSaveFailed && h('div', { class: 'watch-alert', role: 'alert' }, '状态保存失败，当前显示的可能是旧记录。'),
            ]);
          })(),
          view.value !== 'health' && error && h('div', { role: 'alert', class: 'watch-alert' }, `${error}。${data ? '当前保留上次数据，' : ''}请刷新重试。`),
          view.value === 'health' ? h(Health) : data ? h('fieldset', { key: view.value, disabled: busy.value || !!error, 'aria-label': tabs.find(([id]) => id === view.value)[1] }, [content()])
            : !error && h('div', { role: 'status' }, '正在读取配置…'),
        ]);
      };

    },
  });
}

