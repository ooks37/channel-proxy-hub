/* ZYAPI Flagship Global Router Command Center (v3 — Master-Detail Workbench, Drag-Reorder Pipeline, Telemetry & Dry-Run Simulator) */
import { createVisibility } from './cph-visibility.js?v=1.40.0';

const ROUTE_STRATEGIES = [
  { value: 'channel-then-expiry', short: '顺位 · 舱内策略', label: '按渠道顺位优先（舱内尊重各分舱选号/权重策略）', pill: 'blue', desc: '按 P1→P2→P3 顺位逐级兜底；进入目标分舱后自动执行该分舱配置的选号策略（如按账号权重 Weighted-RR / FEFO / 低延迟）。' , plain: '先用 P1，P1 不行才用 P2，依次往后兜底。' },
  { value: 'smart-health', short: '智能健康 / 低延迟', label: '智能健康感知（综合成功率 · EWMA 延迟 · 负载 · 权重）', pill: 'green', desc: '实时追踪各账号 EWMA 首字延迟、近期成功率与并发饱和度，自动绕开 429 高发或变慢的渠道，同时保留账号权重倾向。' , plain: '系统看谁最近又快又稳，就优先用谁，顺位只是参考。' },
  { value: 'cost-first', short: '低成本 / 性价比', label: '低成本优先（免费通道 → ¥/1M 最低 → 积分消耗最少）', pill: 'emerald', desc: '优先调度免费通道（0x/Free），其次按「积分与性价比」中配置的 ¥/1M 单价或实测积分消耗从低到高自动路由。' , plain: '先用免费的，再用便宜的，尽量少花积分。' },
  { value: 'expiring-then-channel', short: '临期优先 · 兜底顺位', label: '跨渠道短期临期积分优先 → 再按顺位兜底', pill: 'amber', desc: '先耗尽全站短期签到/临期积分包（防止过期浪费），耗完后自动回归 P1→P2 顺位。' , plain: '先把快过期的积分用掉，用完再按 P1、P2 顺序走。' },
  { value: 'global-expiry-first', short: '全局 FEFO', label: '全局最早过期优先 (FEFO)', pill: 'amber', desc: '无视渠道顺位，全站所有目标中谁的积分包最早到期就先用谁。' , plain: '不管顺位，谁的积分最快过期就先用谁。' },
  { value: 'weighted-rr', short: '目标加权轮询', label: '多渠道平滑加权轮询 (SWRR)', pill: 'purple', desc: '按各目标配置的权重比例（如 3:1）精确平滑分流，不扎堆冲击单一渠道。' , plain: '按权重分流量：权重越大，分到的请求越多。' },
  { value: 'balance-first', short: '高余额优先', label: '剩余积分最多优先', pill: 'slate', desc: '优先选择剩余积分最充裕的目标与账号。' , plain: '谁剩的积分最多，就优先用谁。' },
];

const INNER_STRAT_LABELS = {
  'expiry-first': 'FEFO 临期',
  'weighted-rr': '按账号权重',
  'balance-first': '高余额优先',
  'round-robin': '均衡轮询',
  'least-load': '最低并发',
  'least-latency': '最低延迟',
  'priority-failover': '优先级主备',
  priority: '优先级主备',
  'least-used': '最低负载',
  random: '随机',
};

const CTX_SIM_PRESETS = [
  { label: '8K 日常对话', tokens: 8000 },
  { label: '64K 代码助手', tokens: 64000 },
  { label: '200K 长上下文', tokens: 200000 },
  { label: '350K 超长(破300K)', tokens: 350000 },
  { label: '800K 极限(1M档)', tokens: 800000 },
];

export const CANONICAL_PREFIXES = ['pro/', 'sn-', 'trae-', 'person-', 'zaicoding_', 'zai_', 'anthropic/', 'openai/', 'google/', 'deepseek-ai/', 'moonshotai/', 'zhipuai/', 'minimaxai/', 'sensetime/', 'bytedance/', 'qwen/', 'meta-llama/', 'z-ai/', 'raccoon/', 'workbuddy-cn/', 'workbuddy-intl/', 'zcode-cn/', 'zcode-intl/', 'modelscope-cn/', 'qoder-cn/', 'qoder-intl/', 'doubao/', 'doubao-work/', 'aws-quick/', 'phanthy-work/', 'codex/', 'chatgpt/', 'muse/', 'muse-ai/'];

export function modelOptionLabel(m) {
  const uid = String(m?.upstreamId || m?.modelId || '').trim();
  const name = String(m?.displayName || m?.modelId || uid).trim();
  return uid && uid !== m?.modelId ? `${name} · ${m.modelId}` : name;
}

export function normalizeCanonicalModelKey(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^(pro\/|sn\-|trae\-|person\-|zaicoding\_|zai\_|anthropic\/|openai\/|google\/|deepseek\-ai\/|moonshotai\/|zhipuai\/|minimaxai\/|sensetime\/|bytedance\/|qwen\/|meta\-llama\/|z\-ai\/|raccoon\/|workbuddy\-cn\/|workbuddy\-intl\/|zcode\-cn\/|zcode\-intl\/|modelscope\-cn\/|qoder\-cn\/|qoder\-intl\/|doubao\/|doubao\-work\/|aws\-quick\/|phanthy\-work\/|codex\/|chatgpt\/|muse\/|muse\-ai\/)/, '');
  for (let prev = ''; prev !== s;) {
    prev = s;
    s = s
      .replace(/-(p|sg|solo|free|official)$/, '')
      .replace(/-(?:202[4-9]|2[4-9])(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, '')
      .replace(/-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, '');
  }
  return s.replace(/(\d)-(\d)/g, '$1.$2').replace(/_/g, '-');
}

// Loose matching is for display only; never use the folded text as a route ID.
export function modelSearchKey(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/[\s._:/-]+/g, '');
}
export function searchModelCatalog(entries, query) {
  const words = query.split(/\s+/).map(modelSearchKey).filter(Boolean);
  const needle = modelSearchKey(query);
  const rank = e => !needle ? 0 : e.keys.includes(needle) ? 2 : e.keys.some(k => k.startsWith(needle)) ? 1 : 0;
  return entries.filter(e => words.every(w => e.keys.some(k => k.includes(w))))
    .sort((a,b) => rank(b) - rank(a) || Number(b.active) - Number(a.active) || a.modelId.localeCompare(b.modelId));
}

function stratMeta(val) {
  return ROUTE_STRATEGIES.find((s) => s.value === val) || ROUTE_STRATEGIES[0];
}

// 人话：这个候选为什么排在这里（只解释现有策略，不改变后端调度）
function largestRemainderPcts(weights) {
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const raw = weights.map((w) => (w / total) * 100);
  const base = raw.map((v) => Math.floor(v));
  let rest = 100 - base.reduce((a, b) => a + b, 0);
  const order = raw.map((v, i) => [v - base[i], i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; k < order.length && rest > 0; k++, rest--) base[order[k][1]]++;
  return base;
}
function candidateReason(route, t, idx, pool, blocked, weightPct) {
  const pos = `P${idx + 1}`;
  if (!t.enabled) return `${pos} 已停用：不会被选中，启用后才参与调度。`;
  if (blocked) return `${pos} 当前被冷却/屏蔽：暂时跳过，恢复后按原顺位参与。`;
  if (pool && Number(pool.enabledAccounts || 0) === 0) return `${pos} 没有可用账号：现在选不中，给这个渠道加账号后才会生效。`;
  switch (route?.strategy) {
    case 'weighted-rr': return `${pos} 按权重分流：权重 ${Math.max(1, Number(t.weight || 1))}，约占启用候选流量的 ${weightPct}%。`;
    case 'smart-health': return `${pos} 只是参考顺位：实际按近期成功率、延迟和负载动态挑，健康时可能被提前。`;
    case 'cost-first': return idx === 0 ? `${pos} 成本优先时的靠前候选：免费/便宜的先用，顺位用于同价时兜底。` : `${pos} 成本兜底：前面的更贵或不可用时才轮到它。`;
    case 'expiring-then-channel': return `${pos} 兜底顺位：先用快过期的积分，临期积分用完后按 P1→P2 走到这里。`;
    case 'global-expiry-first': return `${pos} 仅作记录：全局 FEFO 不看顺位，谁的积分最早到期先用谁。`;
    case 'balance-first': return `${pos} 仅作参考：实际优先用剩余积分最多的候选。`;
    default: return idx === 0 ? `${pos} 首选：请求先发到这里，失败或不可用才切到下一个。` : `${pos} 第 ${idx + 1} 顺位兜底：前面 ${idx} 个都失败/不可用时才轮到它。`;
  }
}
function candidateStatus(t, pool, blocked) {
  if (!t.enabled) return { label: '已停用', pill: 'slate' };
  if (blocked) return { label: '冷却/屏蔽中', pill: 'red' };
  if (!pool || Number(pool.enabledAccounts || 0) === 0) return { label: '无可用账号', pill: 'red' };
  return { label: `可用 · ${pool.enabledAccounts} 个账号`, pill: 'green' };
}

function fmtPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return `${(Math.max(0, Math.min(1, n)) * 100).toFixed(1)}%`;
}

function fmtMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}

function fmtCtx(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(v / 1000)}K`;
}

function injectRouterWorkbenchStyles() {
  if (typeof document === 'undefined' || document.getElementById('cph-rt-v3-style')) return;
  const style = document.createElement('style');
  style.id = 'cph-rt-v3-style';
  style.textContent = `
.cph-rt-kpi-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.cph-rt-kpi-mini { background: var(--surface); border: 1px solid var(--border); border-left: 3px solid var(--rt-accent, var(--accent)); border-radius: 10px; padding: 9px 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; transition: border-color .14s, box-shadow .14s; }
.cph-rt-kpi-mini.clickable { cursor: pointer; }
.cph-rt-kpi-mini.clickable:hover { border-color: var(--rt-accent, var(--accent)); box-shadow: var(--shadow-xs); }
.cph-rt-kpi-mini-l { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.cph-rt-kpi-mini-lbl { font-size: 11px; color: var(--muted); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cph-rt-kpi-mini-val { font-size: 17px; font-weight: 800; letter-spacing: -0.02em; color: var(--ink); line-height: 1.2; white-space: nowrap; }
.cph-rt-kpi-mini-r { display: flex; flex-direction: column; align-items: flex-end; gap: 3px; flex-shrink: 0; }
.cph-rt-discover-bar { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 8px 12px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.cph-rt-workbench { display: grid; grid-template-columns: 318px minmax(0, 1fr); gap: 14px; align-items: start; }
.cph-rt-rail { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; position: sticky; top: 12px; display: flex; flex-direction: column; max-height: calc(100vh - 180px); }
.cph-rt-rail-head { padding: 10px 11px; border-bottom: 1px solid var(--border-subtle); background: var(--surface-subtle); display: flex; flex-direction: column; gap: 7px; }
.cph-rt-rail-list { overflow-y: auto; padding: 6px; display: flex; flex-direction: column; gap: 4px; }
.cph-rt-rail-item { width: 100%; text-align: left; border: 1px solid transparent; border-radius: 9px; background: transparent; padding: 9px 10px; cursor: pointer; display: flex; flex-direction: column; gap: 5px; transition: background .12s, border-color .12s, box-shadow .12s; position: relative; }
.cph-rt-rail-item:hover { background: var(--surface-subtle); border-color: var(--border); }
.cph-rt-rail-item.active { background: var(--accent-soft, #EEF2FF); border-color: var(--accent, #4F46E5); box-shadow: 0 1px 4px rgba(79, 70, 229, .10); }
.cph-rt-rail-item.is-disabled { opacity: .62; }
.cph-rt-rail-row1 { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; }
.cph-rt-rail-name { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
.cph-rt-rail-model { font-size: 13px; font-weight: 700; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cph-rt-rail-row2 { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; font-size: 11px; color: var(--muted); }
.cph-rt-copy-mini { border: 1px solid var(--border); background: var(--surface); color: var(--muted); border-radius: 5px; padding: 1px 5px; font-size: 10px; cursor: pointer; flex-shrink: 0; line-height: 1.4; }
.cph-rt-copy-mini:hover { border-color: var(--accent); color: var(--accent); }
.cph-rt-detail { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; min-width: 0; }
.cph-rt-detail-head { padding: 14px 16px; border-bottom: 1px solid var(--border-subtle); display: flex; flex-direction: column; gap: 10px; background: var(--surface); }
.cph-rt-detail-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.cph-rt-detail-controls { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 8px 10px; border-radius: 9px; background: var(--surface-subtle); border: 1px solid var(--border-subtle); }
.cph-rt-pipe-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 16px; border-bottom: 1px solid var(--border-subtle); background: var(--surface-subtle); flex-wrap: wrap; }
.cph-rt-pipe-list { padding: 12px 16px 16px; display: flex; flex-direction: column; gap: 8px; }
.cph-rt-pipe-row { display: grid; grid-template-columns: 22px 76px minmax(180px, 1.4fr) minmax(180px, 1.3fr) auto; gap: 10px; align-items: center; padding: 10px 12px; border-radius: 10px; background: var(--surface-subtle); border: 1px solid var(--border); transition: border-color .12s, background .12s, opacity .12s, transform .12s; }
.cph-rt-pipe-row:hover { border-color: var(--border-strong, #CBD5E1); background: var(--surface); }
.cph-rt-pipe-row.is-off { opacity: .55; background: #F8FAFC; }
.cph-rt-pipe-row.is-blocked { border-color: #FCA5A5; background: #FFF7F7; }
.cph-rt-pipe-row.is-dragging { opacity: .45; }
.cph-rt-pipe-row.is-drag-over { border-color: var(--accent, #4F46E5); box-shadow: 0 0 0 2px rgba(79, 70, 229, .18); }
.cph-rt-drag-handle { cursor: grab; color: var(--muted); font-size: 14px; user-select: none; text-align: center; line-height: 1; }
.cph-rt-drag-handle:active { cursor: grabbing; }
.cph-rt-pipe-prio { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
.cph-rt-prio-p1 { background: var(--accent, #4F46E5); color: #fff; border-color: var(--accent, #4F46E5); }
.cph-rt-weight-stepper { display: inline-flex; align-items: center; gap: 2px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); padding: 1px 2px; }
.cph-rt-weight-stepper button { border: 0; background: transparent; cursor: pointer; padding: 0 4px; font-size: 11px; color: var(--ink-secondary); font-weight: 700; }
.cph-rt-weight-stepper button:hover { color: var(--accent); }
.cph-rt-pipe-ch { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.cph-rt-pipe-stats { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.cph-rt-pipe-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
.cph-rt-act-btn { border: 1px solid var(--border); background: var(--surface); color: var(--ink-secondary); border-radius: 6px; padding: 3px 7px; font-size: 11px; font-weight: 600; cursor: pointer; line-height: 1.3; transition: all .12s; }
.cph-rt-act-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.cph-rt-act-btn:disabled { opacity: .4; cursor: not-allowed; }
.cph-rt-act-btn.pin { color: #4338CA; border-color: #C7D2FE; background: #EEF2FF; }
.cph-rt-act-btn.on { color: #047857; border-color: #A7F3D0; background: #ECFDF5; }
.cph-rt-act-btn.off { color: #B45309; border-color: #FDE68A; background: #FFFBEB; }
.cph-model-picker { margin-bottom: 14px; font-size: 12px; }
.cph-model-results { max-height: min(24vh, 220px); overflow: auto; border-block: 1px solid var(--border, #8883); }
.cph-model-results > button { width: 100%; display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 8px; background: transparent; color: inherit; font: inherit; text-align: left; border: none; cursor: pointer; }
.cph-model-results > button:hover:not(:disabled) { background: #8881; }
.cph-model-results > button:disabled { opacity: .65; cursor: default; }
.cph-model-results span:first-child { overflow-wrap: anywhere; }
.cph-model-results span:last-child { flex-shrink: 0; }
.cph-model-results small { display: block; font-size: 12px; }
.cph-rt-edit-cols { display: grid; grid-template-columns: 38px 155px 1fr 64px 92px 86px; gap: 6px; padding: 0 10px 4px; font-size: 11px; font-weight: 600; color: var(--muted); }
@media (max-width: 1080px) {
  .cph-rt-kpi-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cph-rt-workbench { grid-template-columns: 1fr; }
  .cph-rt-rail { position: static; max-height: 300px; }
  .cph-rt-pipe-row { grid-template-columns: 20px 68px minmax(0, 1fr); }
  .cph-rt-pipe-stats { grid-column: 1 / -1; }
  .cph-rt-pipe-actions { grid-column: 1 / -1; justify-content: flex-end; }
}
@media (max-width: 640px) {
  .cph-rt-kpi-strip { grid-template-columns: 1fr; }
  .cph-rt-edit-cols { display: none; }
}
/* ── 人类使用习惯重构 ── */
.cph-rt-intro { background: var(--surface); border: 1px solid var(--border); border-left: 3px solid var(--accent, #4F46E5); border-radius: 12px; padding: 12px 16px; display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
.cph-rt-intro-main { font-size: 13.5px; line-height: 1.55; color: var(--ink); }
.cph-rt-intro-cur { font-size: 12.5px; line-height: 1.55; color: var(--ink-secondary); display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.cph-rt-intro-order { font-family: monospace; font-size: 12px; word-break: break-all; }
.cph-rt-skel { display: flex; flex-direction: column; gap: 12px; }
.cph-rt-skel-bar { border-radius: 10px; background: linear-gradient(90deg, var(--surface-subtle) 25%, var(--border-subtle) 50%, var(--surface-subtle) 75%); background-size: 200% 100%; animation: cph-rt-shimmer 1.2s infinite; }
@keyframes cph-rt-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
@media (prefers-reduced-motion: reduce) { .cph-rt-skel-bar { animation: none; } }
.cph-rt-rail-main { width: 100%; text-align: left; border: 0; background: transparent; padding: 0 52px 0 0; cursor: pointer; display: flex; flex-direction: column; gap: 5px; font: inherit; }
.cph-rt-rail-item .cph-rt-copy-mini { position: absolute; top: 8px; right: 8px; }
.cph-rt-reason { font-size: 11.5px; line-height: 1.45; color: var(--muted); }
.cph-rt-wbar { height: 6px; border-radius: 999px; background: var(--border-subtle); overflow: hidden; min-width: 64px; }
.cph-rt-wbar > div { height: 100%; background: var(--accent, #4F46E5); border-radius: 999px; transition: width .15s; }
.cph-rt-save-state { font-size: 11.5px; color: var(--muted); }
.cph-rt-model-search { display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px; }
.cph-rt-model-list { display: flex; flex-direction: column; gap: 4px; max-height: 320px; overflow-y: auto; }
.cph-rt-model-opt { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; text-align: left; border: 1px solid var(--border); background: var(--surface); border-radius: 9px; padding: 8px 10px; cursor: pointer; font: inherit; min-height: 40px; }
.cph-rt-model-opt:hover:not(:disabled) { border-color: var(--accent); }
.cph-rt-model-opt.active { border-color: var(--accent, #4F46E5); background: var(--accent-soft, #EEF2FF); }
.cph-rt-model-opt:disabled { opacity: .55; cursor: not-allowed; }
.cph-rt-model-opt-name { font-family: monospace; font-size: 12.5px; font-weight: 600; word-break: break-all; }
.cph-rt-empty-note { text-align: center; padding: 28px 16px; color: var(--muted); font-size: 13px; line-height: 1.6; }
@media (max-width: 1080px) {
  .cph-rt-workbench { grid-template-columns: 1fr; }
  .cph-rt-rail { position: static; max-height: 320px; }
}
@media (max-width: 720px) {
  .cph-rt-workbench { grid-template-columns: 1fr; }
  .cph-rt-rail { max-height: 280px; }
  .cph-rt-detail-controls, .cph-rt-detail-top, .cph-rt-pipe-head { flex-direction: column; align-items: stretch; }
  .cph-rt-pipe-row { grid-template-columns: 20px minmax(0, 1fr); }
  .cph-rt-pipe-prio, .cph-rt-pipe-stats, .cph-rt-pipe-actions { grid-column: 1 / -1; }
  .cph-rt-pipe-actions { justify-content: flex-start; flex-wrap: wrap; }
  .cph-rt-act-btn, .cph-rt-copy-mini, .cph-rt-weight-stepper button, .cph-rt-model-opt, .tab-btn { min-height: 40px; min-width: 40px; }
  .cph-rt-rail-item { min-height: 40px; }
  .cph-rt-intro { padding: 10px 12px; }
  .table-wrap { overflow-x: auto; }
}
`;
  document.head.appendChild(style);
}

export function create_GlobalRouterView() {
  const R = globalThis.__CPH_RUNTIME__;
  const {
    defineComponent,
    ref,
    computed,
    watch,
    onMounted,
    onUnmounted,
    createVNode: h,
    normalizeClass: wt,
  } = R.vue;

  const VALID_TABS = ['routes', 'simulate', 'runtime', 'playground', 'media'];
  let nextRid = 1;

  return defineComponent({
    name: 'GlobalRouterView',
    props: {
      channels: { type: Array, default: () => [] },
      initialTab: { type: String, default: 'routes' },
    },
    emits: ['notify', 'open-channel', 'tab-change', 'refresh-sidebar'],
    setup(props, { emit }) {
      injectRouterWorkbenchStyles();
      const podVis = createVisibility({ ref, computed, createVNode: h, onMounted, onUnmounted }, 'pods');
      const parseTab = (tb) => (VALID_TABS.includes(tb) ? tb : 'routes');
      const activeTab = ref(parseTab(props.initialTab));
      watch(() => props.initialTab, (tb) => {
        const next = parseTab(tb);
        if (activeTab.value !== next) activeTab.value = next;
      });

      const routes = ref([]);
      const runtime = ref({ inFlightByAccount: {}, activeStickySessions: 0, queuedRequests: 0 });
      const channelPools = ref([]);
      const channelModels = ref({});
      const blockedModelsByChannel = ref({});
      const customApiEndpoints = ref([]);
      const targetTelemetry = ref({});
      const routeStats24h = ref({});
      const stickySessions = ref([]);
      const learnedCtx = ref([]);

      const loading = ref(true);
      const loadedOnce = ref(false);
      const weightSaveState = ref('');
      const playgroundSearch = ref('');
      const syncingAllModels = ref(false);
      const copiedGateway = ref(false);
      const copiedModelId = ref('');
      const probingRouteId = ref('');
      const probeResults = ref({});

      const selectedRouteId = ref('');
      const routeSearch = ref('');
      const routeStrategyFilter = ref('');
      const routeStatusFilter = ref('all');
      const showSuggestions = ref(true);

      const dragFromIdx = ref(-1);
      const dragOverIdx = ref(-1);

      const showModal = ref(false);
      const savingRoute = ref(false);
      const modelQuery = ref('');
      const modelSource = ref('');
      const activeOnly = ref(false);
      const modelLimit = ref(20);
      watch([modelQuery, modelSource, activeOnly], () => { modelLimit.value = 20; });
      const form = ref({
        id: '',
        unifiedModel: '',
        displayName: '',
        aliasesText: '',
        strategy: 'channel-then-expiry',
        stickyTtlSec: 1800,
        queueTimeoutMs: 15000,
        maxRetries: '',
        enabled: true,
        targets: [],
      });

      const showSnippet = ref(false);
      const optModal = ref(null);
      const loadingOptId = ref('');

      const simRouteId = ref('');
      const simInputTokens = ref(8000);
      const simSessionKey = ref('');
      const simBusy = ref(false);
      const simResult = ref(null);

      const stickySearch = ref('');
      const playgroundModel = ref('');
      const optimizingAll = ref(false);
      const syncingCrossChannel = ref(false);
      const autoCrossChannelFallback = ref(true);
      const togglingAutoFallback = ref(false);
      const reorderingKey = ref('');

      let pollTimer = null;

      const brand = (cid) => R.getChannelBrand(cid) || { icon: '?', color: '#475569', bg: '#F1F5F9', border: '#CBD5E1' };
      const fmtNum = (n) => (n == null ? '—' : R.formatNumber(n));
      const fmtExp = (ts) => R.formatExpiryCountdown(ts);
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const gatewayBaseUrl = `${origin}/v1`;

      const poolMap = computed(() => {
        const m = new Map();
        for (const p of channelPools.value) m.set(p.channelId, p);
        return m;
      });
      const getPool = (cid) => poolMap.value.get(cid) || null;
      const enabledAccountsForChannel = (cid) => Number(getPool(cid)?.enabledAccounts ?? 0);

      const sortedChannels = computed(() =>
        [...(props.channels || [])].sort((a, b) => {
          const ea = enabledAccountsForChannel(a.meta?.id);
          const eb = enabledAccountsForChannel(b.meta?.id);
          if (ea > 0 && eb === 0) return -1;
          if (eb > 0 && ea === 0) return 1;
          if (eb !== ea) return eb - ea;
          return String(a.meta?.name || '').localeCompare(String(b.meta?.name || ''));
        })
      );

      function modelsForChannel(cid) {
        return channelModels.value[cid] || props.channels.find((c) => c.meta?.id === cid)?.meta?.defaultModels || [];
      }
      function enabledModelsForChannel(cid) {
        const all = modelsForChannel(cid);
        const active = all.filter((m) => m.enabled !== false);
        return active.length > 0 ? active : all;
      }
      function isModelInChannelCatalog(cid, upstreamModel) {
        if (cid === 'custom-api') return false;
        const list = enabledModelsForChannel(cid);
        return list.some((m) => (m.upstreamId || m.modelId) === upstreamModel);
      }
      function findMatchingModelInChannel(cid, hintModel) {
        const list = enabledModelsForChannel(cid);
        if (!list.length || !String(hintModel || '').trim()) return null;
        const raw = String(hintModel).trim().toLowerCase();
        const canon = normalizeCanonicalModelKey(hintModel);
        return (
          list.find((m) => String(m.upstreamId || '').toLowerCase() === raw || String(m.modelId || '').toLowerCase() === raw) ||
          list.find(
            (m) =>
              normalizeCanonicalModelKey(m.modelId) === canon ||
              normalizeCanonicalModelKey(m.upstreamId) === canon ||
              (Array.isArray(m.aliases) && m.aliases.some((al) => normalizeCanonicalModelKey(al) === canon))
          ) ||
          null
        );
      }

      const discoveredModelGroups = computed(() => {
        const map = new Map();
        const routedKeys = new Set();
        for (const r of routes.value) {
          routedKeys.add(r.canonicalKey || normalizeCanonicalModelKey(r.unifiedModel));
          for (const al of r.aliasKeys || (r.aliases || []).map(normalizeCanonicalModelKey)) routedKeys.add(al);
        }
        for (const ch of sortedChannels.value) {
          const cid = ch.meta?.id;
          if (!cid || cid === 'custom-api' || !podVis.visible(cid)) continue;
          const accCnt = enabledAccountsForChannel(cid);
          for (const m of enabledModelsForChannel(cid)) {
            const uid = String(m.upstreamId || m.modelId || '').trim();
            const mid = String(m.modelId || uid).trim();
            if (!uid || mid.toLowerCase() === 'auto') continue;
            const key = m.canonicalKey || normalizeCanonicalModelKey(mid) || normalizeCanonicalModelKey(uid);
            if (!key || /^[0-9a-f]{12,}$/i.test(key)) continue;
            let grp = map.get(key);
            if (!grp) {
              grp = {
                key,
                unifiedModel: key,
                displayName: String(m.displayName || key).replace(/\s*\([^)]*\)\s*$/, '').trim() || key,
                entries: [],
                enabledChannelCount: 0,
                routed: routedKeys.has(key),
              };
              map.set(key, grp);
            }
            if (!grp.entries.some((e) => e.channelId === cid)) {
              grp.entries.push({ channelId: cid, upstreamModel: uid, upstreamLabel: modelOptionLabel(m), enabledAccounts: accCnt, credits: String(m.capabilities?.credits || '').trim() });
              if (accCnt > 0) grp.enabledChannelCount++;
            }
          }
        }
        return Array.from(map.values())
          .map((g) => { g.entries.sort((a, b) => b.enabledAccounts - a.enabledAccounts); return g; })
          .sort((a, b) => {
            if (a.routed !== b.routed) return a.routed ? 1 : -1;
            if (b.enabledChannelCount !== a.enabledChannelCount) return b.enabledChannelCount - a.enabledChannelCount;
            return b.entries.length - a.entries.length || a.unifiedModel.localeCompare(b.unifiedModel);
          });
      });

      const suggestedCrossChannelGroups = computed(() =>
        discoveredModelGroups.value.filter((g) => !g.routed && g.enabledChannelCount >= 2).slice(0, 8)
      );

      const totalInFlight = computed(() =>
        Object.values(runtime.value.inFlightByAccount || {}).reduce((a, b) => a + Number(b || 0), 0)
      );

      function getTargetTele(cid, upstreamModel) {
        const direct = targetTelemetry.value[`${cid}::${String(upstreamModel || '').toLowerCase()}`];
        if (direct) return direct;
        const nk = normalizeCanonicalModelKey(upstreamModel);
        return nk ? (targetTelemetry.value[`${cid}::norm::${nk}`] || null) : null;
      }

      function getRouteStat(r) {
        const keys = Array.from(new Set([r.unifiedModel, ...(r.aliases || [])].map((k) => String(k || '').toLowerCase()).filter(Boolean)));
        let reqs = 0;
        let ok = 0;
        let failovers = 0;
        let r429 = 0;
        let ttftSum = 0;
        let ttftCnt = 0;
        for (const k of keys) {
          const st = routeStats24h.value[k];
          if (!st) continue;
          reqs += st.requests24h;
          ok += Math.round(st.requests24h * st.successRate24h);
          failovers += st.failovers24h;
          r429 += st.r429;
          if (st.avgTtftMs != null) {
            ttftSum += st.avgTtftMs * st.requests24h;
            ttftCnt += st.requests24h;
          }
        }
        return {
          requests24h: reqs,
          successRate24h: reqs > 0 ? ok / reqs : null,
          failovers24h: failovers,
          failoverRate24h: reqs > 0 ? failovers / reqs : 0,
          r429,
          avgTtftMs: ttftCnt > 0 ? Math.round(ttftSum / ttftCnt) : null,
        };
      }

      function isTargetBlocked(cid, upstreamModel) {
        const list = blockedModelsByChannel.value[cid];
        if (!Array.isArray(list)) return false;
        const low = String(upstreamModel || '').toLowerCase();
        return list.some((m) => String(m || '').toLowerCase() === low);
      }

      const endpointIndex = computed(() => new Map(customApiEndpoints.value.map(ep => [ep.id, ep])));
      const pinnedEndpoint = t => t.channelId === 'custom-api' && t.accountId ? endpointIndex.value.get(t.accountId) : null;
      const invalidPin = t => t.channelId === 'custom-api' && t.accountId && !pinnedEndpoint(t)?.enabled;
      const endpointLabel = t => {
        if (!t.accountId) return '全部匹配端点';
        const ep = pinnedEndpoint(t);
        return ep ? `${ep.name}${ep.enabled ? '' : '（已停用）'}` : '绑定端点不存在';
      };
      const endpointModels = computed(() => {
        const byId = new Map();
        for (const ep of customApiEndpoints.value) {
          const ids = ep.catalog?.map(m => m.modelId) ?? [...(ep.discoveredModels || []), ...String(ep.supportedModels || '').split(/[,，;\n]+/)];
          byId.set(ep.id, [...new Set(ids.map(m => String(m).trim()).filter(m => m && !m.includes('*')))]);
        }
        return byId;
      });
      function resetPicker(query) {
        modelQuery.value = query;
        modelSource.value = '';
        activeOnly.value = false;
        modelLimit.value = 20;
      }
      const catalog = computed(() => {
        const result = [];
        for (const ch of sortedChannels.value) {
          const cid = ch.meta.id;
          if (!podVis.visible(cid)) continue;
          const models = modelsForChannel(cid);
          const add = (m, ep, mapped) => {
            const modelId = m.modelId || m.upstreamId;
            const upstreamModel = ep ? modelId : m.upstreamId || modelId;
            if (!modelId) return;
            const accountId = ep?.id || '';
            const label = ep ? `${ch.meta.name} / ${ep.name}` : ch.meta.name;
            const disabled = m.enabled === false || ep?.enabled === false || isTargetBlocked(cid, upstreamModel);
            const active = !disabled && (ep ? ep.enabled : enabledAccountsForChannel(cid) > 0);
            const keys = [modelId, upstreamModel, m.displayName, m.canonicalKey, ...(m.aliases || []), mapped, cid, label, ep?.baseUrl].map(modelSearchKey).filter(Boolean);
            result.push({ channelId: cid, accountId, label, modelId, upstreamModel, mapped, name: m.displayName, context: m.capabilities?.maxInputTokens, keys, active, disabled });
          };
          if (cid !== 'custom-api') {
            for (const m of models) add(m);
          } else {
            const byId = new Map(models.map(m => [m.modelId.toLowerCase(), m]));
            for (const ep of customApiEndpoints.value) {
              const rows = ep.catalog ?? endpointModels.value.get(ep.id).map(modelId => ({ modelId }));
              for (const row of rows) add({ ...byId.get(row.modelId.toLowerCase()), modelId: row.modelId }, ep, row.mappedModel);
            }
          }
        }
        return result;
      });
      const matches = computed(() => searchModelCatalog(catalog.value.filter(e =>
        (!modelSource.value || e.channelId === modelSource.value) && (!activeOnly.value || e.active)), modelQuery.value));
      const alreadyAdded = e => form.value.targets.some(t => t.channelId === e.channelId && (t.accountId || '') === e.accountId && t.upstreamModel === e.upstreamModel);
      function addModel(e) {
        if (alreadyAdded(e) || e.disabled) return;
        const f = form.value;
        if (!f.unifiedModel.trim()) f.unifiedModel = e.modelId;
        f.targets.push({ _rid: nextRid++, channelId: e.channelId, accountId: e.accountId,
          upstreamModel: e.upstreamModel, priority: f.targets.length + 1, weight: 1,
          maxContextTokens: '', enabled: true, customMode: e.channelId === 'custom-api' });
      }
      function renderModelPicker() {
        const list = matches.value;
        const existing = !form.value.id && routes.value.find(r => [r.unifiedModel, ...(r.aliases || [])].some(id => id.toLowerCase() === form.value.unifiedModel.trim().toLowerCase()));
        const more = list.length - modelLimit.value;
        return h('section', { class: 'cph-model-picker', 'aria-label': '上游模型目录' }, [
          h('div', { class: 'row', style: { flexWrap: 'wrap', gap: '8px' } }, [
            h('input', { class: 'input', type: 'search', placeholder: '搜模型、别名、渠道或端点，如 deepseek flash', 'aria-label': '搜索上游模型',
              style: { flex: '2 1 240px', minWidth: 0 }, value: modelQuery.value, onInput: ev => { modelQuery.value = ev.target.value; } }),
            h('select', { class: 'select', style: { flex: '1 1 125px', minWidth: 0 }, 'aria-label': '筛选模型渠道', value: modelSource.value,
              onChange: ev => { modelSource.value = ev.target.value; } }, [h('option', { value: '' }, '全部渠道'),
              ...sortedChannels.value.filter(c => podVis.visible(c.meta.id)).map(c => h('option', { value: c.meta.id }, c.meta.name))]),
            h('label', { class: 'row' }, [h('input', { type: 'checkbox', checked: activeOnly.value, onChange: ev => { activeOnly.value = ev.target.checked; } }), '仅有启用账号']),
          ]),
          h('div', { class: 'text-muted', style: { margin: '6px 0' } }, `匹配 ${list.length} 项 · 选择后追加到顺位，自定义 API 绑定所选端点`),
          existing ? h('div', { role: 'status' }, [`已存在路由 ${existing.unifiedModel}，请改名或`,
            h('button', { type: 'button', class: 'btn sm', onClick: () => {
              if (window.confirm('放弃当前新建草稿，改为编辑已有路由？')) openEdit(existing);
            } }, '编辑已有路由')]) : null,
          h('div', { key: JSON.stringify([modelQuery.value, modelSource.value, activeOnly.value]), class: 'cph-model-results' }, [
            ...list.slice(0, modelLimit.value).map(e => {
              const selected = alreadyAdded(e);
              const names = [...new Set([e.name, e.modelId, e.upstreamModel, e.mapped].filter(Boolean))];
              return h('button', { type: 'button', disabled: selected || e.disabled, onClick: () => addModel(e) }, [
                h('span', null, [h('strong', null, names[0]), h('small', { class: 'text-muted' }, [e.label, ...names.slice(1), e.context ? `目录窗口 ${fmtCtx(e.context)}` : '', !e.active && !e.disabled ? '无启用账号' : ''].filter(Boolean).join(' · '))]),
                h('span', null, selected ? '已添加' : e.disabled ? '已停用' : '+ 添加'),
              ]);
            }),
            more > 0 ? h('button', { type: 'button', onClick: () => { modelLimit.value += 40; } }, `显示更多（剩余 ${more} 项）`) : null,
            !list.length ? h('div', null, ['没有匹配项，可手动添加目标或', h('button', { type: 'button', class: 'btn ghost sm', onClick: () => resetPicker('') }, '清除筛选')]) : null,
          ]),
        ]);
      }

      function routeHasWarning(r) {
        if (!r.enabled) return false;
        const enabledT = (r.targets || []).filter((t) => t.enabled);
        if (enabledT.length === 0) return true;
        const st = getRouteStat(r);
        if (st.requests24h >= 5 && st.successRate24h != null && st.successRate24h < 0.9) return true;
        if (enabledT.some((t) => invalidPin(t))) return true;
        const usableT = enabledT.filter((t) => enabledAccountsForChannel(t.channelId) > 0 && !isTargetBlocked(t.channelId, t.upstreamModel));
        return usableT.length === 0;
      }

      const kpiMetrics = computed(() => {
        const enabledRoutes = routes.value.filter((r) => r.enabled).length;
        const warnRoutes = routes.value.filter(routeHasWarning).length;
        const totalTargets = routes.value.reduce((s, r) => s + (r.targets || []).filter((t) => t.enabled).length, 0);
        let req24h = 0;
        let ok24h = 0;
        let fo24h = 0;
        for (const r of routes.value) {
          const st = getRouteStat(r);
          req24h += st.requests24h;
          ok24h += st.successRate24h != null ? Math.round(st.requests24h * st.successRate24h) : 0;
          fo24h += st.failovers24h;
        }
        const cooledChannels = channelPools.value.filter((p) => Number(p.activeCooldownCount || 0) > 0).length;
        const weightedChannels = channelPools.value.filter((p) => p.loadBalanceStrategy === 'weighted-rr' || p.hasCustomWeights).length;
        return {
          totalRoutes: routes.value.length,
          enabledRoutes,
          warnRoutes,
          totalTargets,
          req24h,
          okRate24h: req24h > 0 ? ok24h / req24h : 1,
          failoverRate24h: req24h > 0 ? fo24h / req24h : 0,
          cooledChannels,
          weightedChannels,
        };
      });

      const filteredRoutes = computed(() => {
        const words = routeSearch.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
        return routes.value.filter((r) => {
          if (routeStrategyFilter.value && r.strategy !== routeStrategyFilter.value) return false;
          if (routeStatusFilter.value === 'enabled' && !r.enabled) return false;
          if (routeStatusFilter.value === 'warn' && !routeHasWarning(r)) return false;
          if (routeStatusFilter.value === 'disabled' && r.enabled) return false;
          if (!words.length) return true;
          const hay = [
            r.unifiedModel,
            r.displayName,
            ...(r.aliases || []),
            ...(r.targets || []).flatMap((t) => [t.channelId, getPool(t.channelId)?.channelName || '', t.upstreamModel, pinnedEndpoint(t)?.name, pinnedEndpoint(t)?.baseUrl]),
          ].join(' ').toLowerCase();
          const folded = modelSearchKey(hay);
          return words.every(word => folded.includes(modelSearchKey(word)));
        });
      });

      const selectedRoute = computed(() => {
        const list = filteredRoutes.value;
        if (!list.length) return null;
        return list.find((r) => r.id === selectedRouteId.value) || list[0];
      });

      watch(filteredRoutes, (list) => {
        if (!list.length) {
          selectedRouteId.value = '';
          return;
        }
        if (!selectedRouteId.value || !list.some((r) => r.id === selectedRouteId.value)) {
          selectedRouteId.value = list[0].id;
        }
      }, { immediate: true });

      const filteredSticky = computed(() => {
        const q = stickySearch.value.trim().toLowerCase();
        if (!q) return stickySessions.value;
        return stickySessions.value.filter((s) =>
          `${s.stickyKey} ${s.channelName} ${s.accountName} ${s.upstreamModel}`.toLowerCase().includes(q)
        );
      });

      const playgroundModelOptions = computed(() => {
        // 按模型名去重合并多渠道；标注可用账号数，0 账号明确标不可用；可用在前
        const byId = new Map();
        for (const r of routes.value) {
          byId.set(r.unifiedModel, {
            id: r.unifiedModel, isRoute: true, accounts: null, channels: ['全局路由'],
            label: `${r.unifiedModel}（全局路由 · ${r.displayName || ''} · ${(r.targets || []).length} 个候选）`,
          });
        }
        for (const ch of sortedChannels.value) {
          const cid = ch.meta?.id;
          const accCnt = enabledAccountsForChannel(cid);
          for (const m of modelsForChannel(cid)) {
            if (m.enabled === false || !m.modelId) continue;
            const caps = m.capabilities || {};
            const isVideo = Boolean(caps.video || caps.videoGeneration);
            const isImageEdit = Boolean(caps.imageEditing);
            const isImage = !isVideo && Boolean(caps.image || caps.imageGeneration || caps.imageEditing);
            const cur = byId.get(m.modelId);
            if (cur && cur.isRoute) {
              cur.isVideo = cur.isVideo || isVideo;
              cur.isImage = cur.isImage || isImage;
              cur.isImageEdit = cur.isImageEdit || isImageEdit;
              continue;
            }
            if (cur) {
              cur.accounts += accCnt;
              cur.isVideo = cur.isVideo || isVideo;
              cur.isImage = cur.isImage || isImage;
              cur.isImageEdit = cur.isImageEdit || isImageEdit;
              if (!cur.channels.includes(ch.meta.name)) cur.channels.push(ch.meta.name);
            }
            else byId.set(m.modelId, { id: m.modelId, isRoute: false, accounts: accCnt, channels: [ch.meta.name], label: '', isVideo, isImage, isImageEdit });
          }
        }
        const opts = Array.from(byId.values());
        for (const o of opts) {
          if (!o.isRoute) o.label = o.accounts > 0
            ? `${o.id}（${o.channels.join(' / ')} · ${o.accounts} 个账号可用）`
            : `${o.id}（${o.channels.join(' / ')} · 0 个账号 · 不可用）`;
          o.usable = o.isRoute || o.accounts > 0;
        }
        return opts.sort((a, b) =>
          (Number(b.isRoute) - Number(a.isRoute)) ||
          (Number(b.usable) - Number(a.usable)) ||
          ((b.accounts || 0) - (a.accounts || 0)) ||
          a.id.localeCompare(b.id));
      });

      const filteredPlaygroundOptions = computed(() => {
        const q = playgroundSearch.value.trim().toLowerCase();
        const all = playgroundModelOptions.value;
        const hit = q ? all.filter((o) => `${o.id} ${o.label} ${o.channels.join(' ')}`.toLowerCase().includes(q)) : all;
        const capped = hit.slice(0, 50);
        const cur = all.find((o) => o.id === playgroundModel.value);
        if (cur && !capped.some((o) => o.id === cur.id)) capped.unshift(cur);
        return { list: capped, total: hit.length, allTotal: all.length };
      });

      const selectedPlaygroundModel = computed(() => {
        const cur = playgroundModel.value;
        if (!cur) return null;
        for (const ch of sortedChannels.value) {
          const cid = ch.meta?.id;
          const found = modelsForChannel(cid).find((m) => m.modelId === cur);
          if (found) return found;
        }
        return null;
      });

      watch(playgroundModelOptions, (opts) => {
        if (!playgroundModel.value && opts.length > 0) {
          playgroundModel.value = opts[0].id;
        }
      }, { immediate: true });

      let loadSeq = 0;
      async function loadData(silent = false) {
        const seq = ++loadSeq;
        if (!silent) loading.value = true;
        try {
          const res = await R.apiFetch('/api/global-router/routes');
          if (seq !== loadSeq) return;
          routes.value = res.routes || [];
          runtime.value = res.runtime || { inFlightByAccount: {}, activeStickySessions: 0, queuedRequests: 0 };
          channelPools.value = res.channelPools || [];
          channelModels.value = res.channelModels || {};
          blockedModelsByChannel.value = res.blockedModelsByChannel || {};
          customApiEndpoints.value = res.customApiEndpoints || [];
          targetTelemetry.value = res.targetTelemetry || {};
          routeStats24h.value = res.routeStats24h || {};
          stickySessions.value = res.stickySessions || [];
          learnedCtx.value = res.learnedContextLimits || [];
          autoCrossChannelFallback.value = res.autoCrossChannelFallback !== false;
          if (!playgroundModel.value) {
            playgroundModel.value = routes.value[0]?.unifiedModel || playgroundModelOptions.value[0]?.id || '';
          }
          if (routes.value.length > 0 && (!simRouteId.value || !routes.value.some((r) => r.id === simRouteId.value))) {
            simRouteId.value = routes.value[0].id;
          }
        } catch (err) {
          if (!silent) emit('notify', err?.message || '加载全局路由数据失败', 'error');
        } finally {
          if (seq === loadSeq) { loading.value = false; loadedOnce.value = true; }
        }
      }

      async function syncAllChannelModels() {
        syncingAllModels.value = true;
        try {
          const res = await R.apiFetch('/api/models/sync-all', { method: 'POST', body: '{}' });
          const okChannels = (res.results || []).filter((r) => r.ok && !r.skipped).length;
          emit('notify', `全站模型同步完成：成功 ${okChannels} 个专区，获取 ${res.totalFetched} 个模型`);
          await loadData(true);
        } catch (err) {
          emit('notify', `同步模型失败：${err?.message}`, 'error');
        } finally {
          syncingAllModels.value = false;
        }
      }

      async function copyGateway() {
        const ok = await R.copyToClipboard(gatewayBaseUrl);
        emit('notify', ok ? `已复制全局网关入口 ${gatewayBaseUrl}` : '复制失败');
        if (ok) {
          copiedGateway.value = true;
          setTimeout(() => { copiedGateway.value = false; }, 1600);
        }
      }

      async function copyModelName(name, ev) {
        ev?.stopPropagation?.();
        const ok = await R.copyToClipboard(name);
        emit('notify', ok ? `已复制模型名 ${name}` : '复制失败');
        if (ok) {
          copiedModelId.value = name;
          setTimeout(() => { if (copiedModelId.value === name) copiedModelId.value = ''; }, 1400);
        }
      }

      let initialRoute = '';
      function closeRouteEditor() {
        if (savingRoute.value) return;
        if (JSON.stringify(form.value) !== initialRoute && !window.confirm('路由修改尚未保存，确定放弃？')) return;
        showModal.value = false;
      }
      function openCreate(presetGroupKey = '') {
        resetPicker(routeSearch.value);
        form.value = {
          id: '',
          unifiedModel: '',
          displayName: '',
          aliasesText: '',
          strategy: 'channel-then-expiry',
          stickyTtlSec: 1800,
          queueTimeoutMs: 15000,
          maxRetries: '',
          enabled: true,
          targets: [],
        };
        if (presetGroupKey) {
          applyModelGroupToForm(presetGroupKey);
        }
        initialRoute = JSON.stringify(form.value);
        showModal.value = true;
      }

      function openEdit(r) {
        resetPicker(r.unifiedModel);
        form.value = {
          id: r.id,
          expectedUpdatedAt: r.updatedAt,
          unifiedModel: r.unifiedModel,
          displayName: r.displayName || r.unifiedModel,
          aliasesText: (r.aliases || []).join(', '),
          strategy: r.strategy || 'channel-then-expiry',
          stickyTtlSec: Number(r.stickyTtlSec ?? 1800),
          queueTimeoutMs: Number(r.queueTimeoutMs ?? 15000),
          maxRetries: r.maxRetries != null ? String(r.maxRetries) : '',
          enabled: r.enabled !== false,
          targets: (r.targets || []).map((t, idx) => ({
            _rid: nextRid++,
            channelId: t.channelId,
            accountId: t.accountId || '',
            upstreamModel: t.upstreamModel,
            priority: Number(t.priority ?? idx + 1),
            weight: Math.max(1, Number(t.weight ?? 1)),
            maxContextTokens: t.maxContextTokens ? String(t.maxContextTokens) : '',
            enabled: t.enabled !== false,
            customMode: t.channelId === 'custom-api' || !isModelInChannelCatalog(t.channelId, t.upstreamModel),
          })),
        };
        initialRoute = JSON.stringify(form.value);
        showModal.value = true;
      }

      function applyModelGroupToForm(groupKey) {
        const grp = discoveredModelGroups.value.find((g) => g.key === groupKey);
        if (!grp) return;
        form.value.unifiedModel = grp.unifiedModel;
        if (!form.value.displayName || !form.value.id) form.value.displayName = grp.displayName || grp.unifiedModel;
        const preferred = grp.entries.filter((e) => e.enabledAccounts > 0);
        const chosen = preferred.length > 0 ? preferred : grp.entries;
        form.value.targets = chosen.map((e, idx) => ({
          _rid: nextRid++,
          channelId: e.channelId,
          accountId: '',
          upstreamModel: e.upstreamModel,
          priority: idx + 1,
          weight: 1,
          maxContextTokens: '',
          enabled: true,
          customMode: !isModelInChannelCatalog(e.channelId, e.upstreamModel),
        }));
      }

      function autoMatchTargets() {
        const raw = form.value.unifiedModel.trim();
        if (!raw) {
          emit('notify', '请先输入对外统一模型名', 'warn');
          return;
        }
        const existingCh = new Set(form.value.targets.map((t) => t.channelId));
        let added = 0;
        for (const ch of sortedChannels.value) {
          const cid = ch.meta?.id;
          if (!cid || cid === 'custom-api' || existingCh.has(cid)) continue;
          const hit = findMatchingModelInChannel(cid, raw);
          if (!hit) continue;
          if (enabledAccountsForChannel(cid) === 0 && form.value.targets.some((t) => enabledAccountsForChannel(t.channelId) > 0)) continue;
          form.value.targets.push({
            _rid: nextRid++,
            channelId: cid,
            accountId: '',
            upstreamModel: hit.upstreamId || hit.modelId,
            priority: form.value.targets.length + 1,
            weight: 1,
            maxContextTokens: '',
            enabled: true,
            customMode: false,
          });
          existingCh.add(cid);
          added++;
        }
        emit('notify', added > 0 ? `已自动匹配并追加 ${added} 个渠道顺位` : '未发现可新增的匹配渠道');
      }

      function addTargetRow() {
        const used = new Set(form.value.targets.map((t) => t.channelId));
        const nextCh = sortedChannels.value.find((c) => !used.has(c.meta?.id))?.meta?.id || sortedChannels.value[0]?.meta?.id || 'workbuddy-cn';
        const hit = findMatchingModelInChannel(nextCh, form.value.unifiedModel);
        form.value.targets.push({
          _rid: nextRid++,
          channelId: nextCh,
          accountId: '',
          upstreamModel: hit ? (hit.upstreamId || hit.modelId) : form.value.unifiedModel,
          priority: form.value.targets.length + 1,
          weight: 1,
          maxContextTokens: '',
          enabled: true,
          customMode: nextCh === 'custom-api' || !hit,
        });
      }

      function moveTarget(idx, dir) {
        const nextIdx = idx + dir;
        if (nextIdx < 0 || nextIdx >= form.value.targets.length) return;
        const arr = form.value.targets.slice();
        const [item] = arr.splice(idx, 1);
        arr.splice(nextIdx, 0, item);
        arr.forEach((t, i) => { t.priority = i + 1; });
        form.value.targets = arr;
      }

      function removeTargetRow(idx) {
        form.value.targets.splice(idx, 1);
        form.value.targets.forEach((t, i) => { t.priority = i + 1; });
      }

      function onTargetChannelChange(t, newCid) {
        t.channelId = newCid;
        t.accountId = '';
        if (newCid === 'custom-api') {
          t.customMode = true;
          if (!t.upstreamModel) t.upstreamModel = form.value.unifiedModel;
          return;
        }
        const hit = findMatchingModelInChannel(newCid, form.value.unifiedModel);
        t.upstreamModel = hit ? (hit.upstreamId || hit.modelId) : form.value.unifiedModel;
        t.customMode = !hit;
      }

      async function saveRoute() {
        if (savingRoute.value) return;
        const unifiedModel = form.value.unifiedModel.trim();
        if (!unifiedModel) {
          emit('notify', '对外统一模型名不能为空', 'warn');
          return;
        }
        const incomplete = form.value.targets.findIndex(t => !t.channelId || (t.upstreamModel && !t.upstreamModel.trim()));
        if (incomplete >= 0) return emit('notify', `请补全或删除目标 P${incomplete + 1}，避免保存时丢失该行`, 'warn');
        const cleanedTargets = form.value.targets
          .map((t, idx) => ({
            channelId: t.channelId,
            ...(t.accountId ? { accountId: t.accountId } : {}),
            upstreamModel: String(t.upstreamModel || unifiedModel).trim(),
            priority: idx + 1,
            weight: Math.max(1, Math.min(20, Math.round(Number(t.weight || 1)))),
            ...(String(t.maxContextTokens || '').trim() ? { maxContextTokens: Math.max(0, Number(t.maxContextTokens)) } : {}),
            enabled: t.enabled !== false,
          }))
          .filter((t) => t.channelId && t.upstreamModel);

        if (cleanedTargets.length === 0) {
          emit('notify', '请至少配置 1 个上游目标顺位', 'warn');
          return;
        }
        if (form.value.enabled && !cleanedTargets.some((t) => t.enabled)) {
          emit('notify', '启用的全局路由至少需保留 1 个启用的目标顺位', 'warn');
          return;
        }

        const rawRetries = String(form.value.maxRetries ?? '').trim();
        const parsedRetries = rawRetries === '' ? null : Math.max(0, Math.min(15, Math.round(Number(rawRetries) || 0)));

        savingRoute.value = true;
        try {
          const aliases = Array.from(new Set(form.value.aliasesText.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean)));
          const payload = {
            id: form.value.id || undefined,
            expectedUpdatedAt: form.value.expectedUpdatedAt,
            unifiedModel,
            displayName: form.value.displayName.trim() || unifiedModel,
            aliases,
            strategy: form.value.strategy,
            stickyTtlSec: Math.max(0, Math.min(86400, Number(form.value.stickyTtlSec || 0))),
            queueTimeoutMs: Math.max(0, Math.min(60000, Number(form.value.queueTimeoutMs || 0))),
            maxRetries: parsedRetries,
            enabled: Boolean(form.value.enabled),
            targets: cleanedTargets,
          };
          const url = form.value.id ? `/api/global-router/routes/${encodeURIComponent(form.value.id)}` : '/api/global-router/routes';
          const saved = await R.apiFetch(url, { method: form.value.id ? 'PUT' : 'POST', body: JSON.stringify(payload) });
          showModal.value = false;
          emit('notify', `全局路由 [${unifiedModel}] 已保存`);
          routeSearch.value = ''; routeStrategyFilter.value = ''; routeStatusFilter.value = 'all';
          await loadData(true);
          if (saved?.route?.id) selectedRouteId.value = saved.route.id;
          else {
            const match = routes.value.find((x) => x.unifiedModel === unifiedModel);
            if (match) selectedRouteId.value = match.id;
          }
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', err?.message || '保存全局路由失败', 'error');
        } finally {
          savingRoute.value = false;
        }
      }

      async function toggleRouteEnabled(r) {
        try {
          await R.apiFetch(`/api/global-router/routes/${encodeURIComponent(r.id)}`, {
            method: 'PUT',
            body: JSON.stringify({ enabled: !r.enabled, expectedUpdatedAt: r.updatedAt }),
          });
          emit('notify', `路由 [${r.unifiedModel}] 已${r.enabled ? '停用' : '启用'}`);
          await loadData(true);
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', err?.message || '切换状态失败', 'error');
        }
      }

      async function deleteRoute(r) {
        if (typeof window !== 'undefined' && !window.confirm(`确认删除全局路由「${r.unifiedModel}」？`)) return;
        try {
          await R.apiFetch(`/api/global-router/routes/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
          emit('notify', `已删除全局路由 [${r.unifiedModel}]`);
          await loadData(true);
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', err?.message || '删除失败', 'error');
        }
      }

      async function probeRoute(r) {
        if (probingRouteId.value) return;
        probingRouteId.value = r.id;
        try {
          const res = await R.apiFetch(`/api/global-router/routes/${encodeURIComponent(r.id)}/probe`, { method: 'POST', body: '{}', timeoutMs: 60000 });
          probeResults.value = { ...probeResults.value, [r.id]: res.results || [] };
          emit('notify', `[${r.unifiedModel}] 全顺位探针完成：可用 ${res.okCount}/${res.total}`);
        } catch (err) {
          emit('notify', `探针失败：${err?.message}`, 'error');
        } finally {
          probingRouteId.value = '';
        }
      }

      async function previewOptimize(r) {
        if (loadingOptId.value) return;
        loadingOptId.value = r.id;
        try {
          const res = await R.apiFetch(`/api/global-router/routes/${encodeURIComponent(r.id)}/optimize`, {
            method: 'POST',
            body: JSON.stringify({ apply: false }),
          });
          optModal.value = { route: r, ...res, applying: false };
        } catch (err) {
          emit('notify', `生成优化建议失败：${err?.message}`, 'error');
        } finally {
          loadingOptId.value = '';
        }
      }

      async function applyOptimize() {
        if (!optModal.value || optModal.value.applying) return;
        optModal.value = { ...optModal.value, applying: true };
        try {
          const r = optModal.value.route;
          await R.apiFetch(`/api/global-router/routes/${encodeURIComponent(r.id)}/optimize`, {
            method: 'POST',
            body: JSON.stringify({ apply: true, expectedUpdatedAt: r.updatedAt }),
          });
          optModal.value = null;
          emit('notify', `已应用 [${r.unifiedModel}] 智能顺位与队列优化`);
          await loadData(true);
        } catch (err) {
          emit('notify', `应用优化失败：${err?.message}`, 'error');
          if (optModal.value) optModal.value = { ...optModal.value, applying: false };
        }
      }

      let simulationSeq = 0;
      watch([simRouteId, simInputTokens, simSessionKey], () => {
        simulationSeq++;
        simResult.value = null;
        simBusy.value = false;
      }, { flush: 'sync' });
      async function runSimulation(targetRouteId = null) {
        const rid = targetRouteId || simRouteId.value;
        if (!rid) return;
        simRouteId.value = rid;
        const seq = ++simulationSeq;
        simBusy.value = true;
        try {
          const result = await R.apiFetch(`/api/global-router/routes/${encodeURIComponent(rid)}/simulate`, {
            method: 'POST',
            body: JSON.stringify({
              estimatedInputTokens: Math.max(0, Number(simInputTokens.value || 0)),
              sessionKey: simSessionKey.value.trim(),
            }),
          });
          if (seq === simulationSeq) simResult.value = result;
        } catch (err) {
          if (seq !== simulationSeq) return;
          emit('notify', `仿真推演失败：${err?.message}`, 'error');
        } finally {
          if (seq === simulationSeq) simBusy.value = false;
        }
      }

      function jumpToSimulate(r) {
        // 只带入路由，不自动推演：用户确认参数后点「开始推演」
        if (simRouteId.value !== r.id) simResult.value = null;
        simRouteId.value = r.id;
        switchTab('simulate');
      }

      function jumpToPlayground(r) {
        playgroundModel.value = r.unifiedModel;
        switchTab('playground');
      }

      async function deleteStickyOne(key) {
        try {
          await R.apiFetch(`/api/global-router/sticky/${encodeURIComponent(key)}`, { method: 'DELETE' });
          emit('notify', '已解绑该会话保持');
          await loadData(true);
        } catch (err) {
          emit('notify', err?.message || '解绑失败', 'error');
        }
      }

      async function clearAllSticky() {
        try {
          const res = await R.apiFetch('/api/global-router/sticky', { method: 'DELETE' });
          emit('notify', `已清空 ${res.cleared ?? 0} 条活跃会话保持`);
          await loadData(true);
        } catch (err) {
          emit('notify', err?.message || '清空失败', 'error');
        }
      }

      async function toggleAutoCrossChannelFallback() {
        if (togglingAutoFallback.value) return;
        const nextVal = !autoCrossChannelFallback.value;
        togglingAutoFallback.value = true;
        try {
          const res = await R.apiFetch('/api/settings', {
            method: 'PATCH',
            body: JSON.stringify({ autoCrossChannelFallback: nextVal }),
          });
          autoCrossChannelFallback.value = res?.settings?.autoCrossChannelFallback !== false;
          emit('notify', autoCrossChannelFallback.value
            ? '已开启全局跨渠道自动兜底：路由渠道耗尽时将自动切换同模型健康渠道'
            : '已关闭全局跨渠道自动兜底：仅按当前路由已配置顺位调度');
        } catch (err) {
          emit('notify', `切换自动切渠道开关失败：${err?.message}`, 'error');
        } finally {
          togglingAutoFallback.value = false;
        }
      }

      async function syncCrossChannelRoutes() {
        if (syncingCrossChannel.value) return;
        if (!window.confirm('将自动扫描全部启用路由：修正失效模型 ID、移除已下架目标，并将站内有可用健康账号的同模型渠道补全进各路由备选顺位，确认执行？')) return;
        syncingCrossChannel.value = true;
        try {
          const res = await R.apiFetch('/api/global-router/sync-cross-channel', {
            method: 'POST',
            body: JSON.stringify({ apply: true }),
          });
          const addedTotal = (res?.items || []).reduce((s, x) => s + (x.addedChannels?.length || 0), 0);
          const fixedTotal = (res?.items || []).reduce((s, x) => s + (x.fixedModels?.length || 0), 0);
          emit('notify', res?.appliedCount > 0
            ? `已补全 ${res.appliedCount} 条路由：新增 ${addedTotal} 个跨渠道顺位，修正 ${fixedTotal} 个模型 ID`
            : `已检查 ${res?.totalChecked ?? 0} 条启用路由，跨渠道顺位均已完整`);
          await loadData(true);
        } catch (err) {
          emit('notify', `补全跨渠道失败：${err?.message}`, 'error');
        } finally {
          syncingCrossChannel.value = false;
        }
      }

      async function optimizeAllRoutes() {
        if (optimizingAll.value) return;
        if (!window.confirm('将根据近 24 小时成功率、TTFT、429 频次与实时健康度自动重排所有启用的多顺位全局路由，确认执行？')) return;
        optimizingAll.value = true;
        try {
          const res = await R.apiFetch('/api/global-router/optimize-all', {
            method: 'POST',
            body: JSON.stringify({ apply: true }),
          });
          emit('notify', res?.appliedCount > 0
            ? `已优化 ${res.appliedCount} / ${res.totalChecked} 条多顺位路由`
            : `已检查 ${res?.totalChecked ?? 0} 条多顺位路由，当前顺位均已最优`);
          await loadData(true);
        } catch (err) {
          emit('notify', `批量优化失败：${err?.message}`, 'error');
        } finally {
          optimizingAll.value = false;
        }
      }

      async function reorderTarget(r, payload, toastMsg = '') {
        const key = `${r.id}:${payload.fromIndex ?? payload.toggleIndex ?? payload.weightIndex ?? payload.strategy ?? 'op'}`;
        if (reorderingKey.value) return;
        reorderingKey.value = key;
        if (payload.weightIndex != null) weightSaveState.value = '权重保存中…';
        try {
          await R.apiFetch(`/api/global-router/routes/${encodeURIComponent(r.id)}/reorder-targets`, {
            method: 'POST',
            body: JSON.stringify({ ...payload, expectedUpdatedAt: r.updatedAt }),
          });
          if (toastMsg) emit('notify', toastMsg);
          await loadData(true);
          if (payload.weightIndex != null) {
            weightSaveState.value = '权重已保存 ✓';
            setTimeout(() => { if (weightSaveState.value === '权重已保存 ✓') weightSaveState.value = ''; }, 2500);
          }
        } catch (err) {
          if (payload.weightIndex != null) weightSaveState.value = '权重保存失败，请重试';
          emit('notify', err?.message || '调整路由配置失败', 'error');
        } finally {
          reorderingKey.value = '';
        }
      }

      async function clearLearnedCtxLimits() {
        try {
          const res = await R.apiFetch('/api/global-router/context-limits', { method: 'DELETE' });
          emit('notify', `已重置 ${res?.cleared ?? 0} 条动态学习上下文上限`);
          await loadData(true);
        } catch (err) {
          emit('notify', err?.message || '重置失败', 'error');
        }
      }

      function switchTab(id) {
        if (!VALID_TABS.includes(id)) return;
        activeTab.value = id;
        emit('tab-change', id);
        // 进入仿真页不自动推演，等用户填好参数点「开始推演」
      }

      const curlSnippet = computed(() => {
        const sampleModel = selectedRoute.value?.unifiedModel || routes.value[0]?.unifiedModel || 'glm-5.4';
        return `curl -X POST "${gatewayBaseUrl}/chat/completions" \\\n  -H "Content-Type: application/json" \\\n  -H "Authorization: Bearer YOUR_API_KEY" \\\n  -d '{"model":"${sampleModel}","messages":[{"role":"user","content":"Hello"}]}'`;
      });

      const onKeyDown = (ev) => {
        if (ev.key === 'Escape') {
          if (showModal.value) closeRouteEditor();
          else if (optModal.value) optModal.value = null;
          else if (showSnippet.value) showSnippet.value = false;
        }
      };

      onMounted(() => {
        loadData(false);
        if (typeof window !== 'undefined') window.addEventListener('keydown', onKeyDown);
        pollTimer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          if (showModal.value || optModal.value) return;
          if (activeTab.value === 'routes' || activeTab.value === 'runtime') loadData(true);
        }, 15000);
      });
      onUnmounted(() => {
        if (pollTimer) clearInterval(pollTimer);
        if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeyDown);
      });

      return () => {
        const km = kpiMetrics.value;
        const activeStrat = stratMeta(form.value.strategy);
        const targetWeightSum = form.value.targets.filter((t) => t.enabled !== false).reduce((s, t) => s + Math.max(1, Number(t.weight || 1)), 0) || 1;
        const curRoute = selectedRoute.value;
        const curSm = curRoute ? stratMeta(curRoute.strategy) : null;
        const curSt = curRoute ? getRouteStat(curRoute) : null;
        const curWarn = curRoute ? routeHasWarning(curRoute) : false;
        const curProbeList = curRoute ? (probeResults.value[curRoute.id] || null) : null;
        const curTargets = curRoute ? (curRoute.targets || []) : [];
        const curEnabledTargets = curTargets.filter((t) => t.enabled);
        const curWeightSum = curEnabledTargets.reduce((s, t) => s + Math.max(1, Number(t.weight || 1)), 0) || 1;
        const previewPcts = largestRemainderPcts(curEnabledTargets.map((t) => Math.max(1, Number(t.weight || 1))));
        let previewPctIdx = 0;
        const previewRows = curTargets.map((t, i) => {
          const pool = getPool(t.channelId);
          const acc = pool ? (pool.enabledAccounts ?? pool.accounts ?? null) : null;
          const excluded = !curRoute?.enabled ? '路由已停用' : !t.enabled ? '候选已停用' : acc === 0 ? '没有可用账号' : null;
          return { t, i, name: pool?.channelName || t.channelId, acc, excluded,
            pct: t.enabled ? previewPcts[previewPctIdx++] : 0 };
        });
        const previewHit = previewRows.find((r) => !r.excluded) || null;

        return h('div', null, [
          h('header', { class: 'page-header' }, [
            h('div', { class: 'page-header-inner' }, [
              h('div', { class: 'page-header-top' }, [
                h('div', { class: 'page-identity' }, [
                  h('div', { class: 'ch-badge lg', style: { background: '#E0F2FE', color: '#0284C7', borderColor: '#BAE6FD' } }, [
                    h(R.Icon, { name: 'route', size: 18 }),
                  ]),
                  h('div', { style: { 'min-width': '0', flex: '1' } }, [
                    h('div', { class: 'page-title-row' }, [
                      h('h1', { class: 'page-title' }, '全局智能路由'),
                      loadedOnce.value ? h('span', { class: 'pill blue' }, `${km.enabledRoutes}/${km.totalRoutes} 条路由已启用`) : h('span', { class: 'pill slate' }, '加载中…'),
                      totalInFlight.value > 0 ? h('span', { class: 'pill green' }, `并发中 ${totalInFlight.value}`) : null,
                      km.cooledChannels > 0 ? h('span', { class: 'pill amber' }, `${km.cooledChannels} 舱冷却`) : null,
                    ]),
                    h('p', { class: 'page-desc' }, '一个对外模型名，背后排好几个渠道候选：请求进来按你选的策略挑一个能用的，坏了自动换下一个。'),
                  ]),
                ]),
                h('div', { class: 'header-actions' }, [
                  h('button', { type: 'button', class: 'btn sm', onClick: copyGateway }, [
                    h(R.Icon, { name: 'copy', size: 13 }),
                    copiedGateway.value ? ' 已复制 /v1' : ' 复制 /v1',
                  ]),
                  h('button', { type: 'button', class: 'btn sm', onClick: () => { showSnippet.value = true; } }, '接入示例'),
                  h('button', { type: 'button', class: 'btn sm', disabled: syncingAllModels.value, onClick: syncAllChannelModels }, [
                    h(R.Icon, { name: 'refresh', size: 13 }),
                    syncingAllModels.value ? ' 同步中...' : ' 同步模型',
                  ]),
                  h('button', {
                    type: 'button',
                    class: wt(['btn sm', { primary: false }]),
                    disabled: togglingAutoFallback.value,
                    title: '当某路由所有已配置顺位均冷却/耗尽/失败时，自动切换全站其他有同名模型的健康渠道兜底',
                    onClick: toggleAutoCrossChannelFallback,
                  }, autoCrossChannelFallback.value ? '自动切渠道：开' : '自动切渠道：关'),
                  h('button', { type: 'button', class: 'btn sm', disabled: syncingCrossChannel.value || routes.value.length === 0, onClick: syncCrossChannelRoutes }, syncingCrossChannel.value ? '补全中...' : '补全跨渠道'),
                  h('button', { type: 'button', class: 'btn sm', disabled: optimizingAll.value || routes.value.length === 0, onClick: optimizeAllRoutes }, optimizingAll.value ? '优化中...' : '一键优化全部'),
                  h('button', { type: 'button', class: 'btn primary sm', onClick: () => openCreate('') }, [
                    h(R.Icon, { name: 'plus', size: 13 }),
                    ' 搜模型 / 新建路由',
                  ]),
                ]),
              ]),
              h('nav', { class: 'tabs-bar' }, [
                h('button', { type: 'button', class: wt(['tab-btn', { active: activeTab.value === 'routes' }]), onClick: () => switchTab('routes') }, [
                  h(R.Icon, { name: 'route', size: 14 }),
                  h('span', null, '路由工作台'),
                  h('span', { class: 'tab-count', title: '全局路由条数' }, loadedOnce.value ? `${routes.value.length} 条` : '…'),
                ]),
                h('button', { type: 'button', class: wt(['tab-btn', { active: activeTab.value === 'simulate' }]), onClick: () => switchTab('simulate') }, [
                  h(R.Icon, { name: 'cpu', size: 14 }),
                  h('span', null, '决策仿真（不发请求）'),
                ]),
                h('button', { type: 'button', class: wt(['tab-btn', { active: activeTab.value === 'runtime' }]), onClick: () => switchTab('runtime') }, [
                  h(R.Icon, { name: 'zap', size: 14 }),
                  h('span', null, '会话保持 & 通道权重'),
                  h('span', { class: 'tab-count', title: '当前活跃的会话保持数（不是粘性开关）' }, loadedOnce.value ? `${stickySessions.value.length} 个会话` : '…'),
                ]),
                h('button', { type: 'button', class: wt(['tab-btn', { active: activeTab.value === 'playground' }]), onClick: () => switchTab('playground') }, [
                  h(R.Icon, { name: 'play', size: 14 }),
                  h('span', null, '模型测试场（真实调用）'),
                ]),
                h('button', { type: 'button', class: wt(['tab-btn', { active: activeTab.value === 'media' }]), onClick: () => switchTab('media') }, [
                  h(R.Icon, { name: 'spark', size: 14 }),
                  h('span', null, '生图 / 生视频工坊'),
                ]),
              ]),
            ]),
          ]),

          h('div', { class: 'workspace-body' }, [
            h('section', { class: 'cph-rt-intro', 'aria-label': '本页说明与当前生效策略' }, [
              h('div', { class: 'cph-rt-intro-main' }, [
                h('strong', null, '这页是干什么的：'),
                '给每个对外模型名排一队候选渠道。左边选一条路由，右边看它现在按什么策略、什么顺序挑渠道；改顺位/权重会直接影响真实请求。',
              ]),
              !loadedOnce.value
                ? h('div', { class: 'cph-rt-intro-cur' }, '正在加载路由与渠道状态…')
                : curRoute
                  ? h('div', { class: 'cph-rt-intro-cur' }, [
                      h('span', { class: wt(['pill', curSm.pill]) }, `当前选中「${curRoute.unifiedModel}」· 策略：${curSm.short}`),
                      h('span', null, curSm.plain || curSm.desc),
                      h('span', { class: 'cph-rt-intro-order' },
                        curEnabledTargets.length
                          ? `候选顺序：${curEnabledTargets.map((t, i) => `P${i + 1} ${getPool(t.channelId)?.channelName || t.channelId}`).join(' → ')}`
                          : '候选顺序：没有启用的候选，这条路由现在选不中任何渠道'),
                      curRoute.enabled ? null : h('span', { class: 'pill slate' }, '这条路由已停用，不会生效'),
                    ])
                  : h('div', { class: 'cph-rt-intro-cur' }, '还没有选中的路由：在下方列表点一条，或新建一条。'),
            ]),
            loadedOnce.value && curRoute ? h('section', { class: 'panel', 'aria-label': '决策预览', style: { padding: '12px 14px', 'margin-bottom': '12px' } }, [
              h('div', { class: 'panel-title' }, '决策预览（示例请求会怎么走）'),
              h('div', { style: { 'font-size': '13px', 'line-height': '1.8' } }, [
                h('div', null, `示例请求模型「${curRoute.unifiedModel}」→ 命中策略「${curSm.short}」`),
                previewHit
                  ? h('div', null, `预计先选：P${previewHit.i + 1} ${previewHit.name}${previewHit.acc != null ? `（${previewHit.acc} 个账号可用）` : ''} · 权重约占 ${previewHit.pct}%`)
                  : h('div', { style: { color: '#b91c1c', 'font-weight': '700' } }, '预计结果：没有可用候选，请求会失败——请启用候选或给渠道加账号。'),
                ...previewRows.filter((r) => r !== previewHit).map((r) => h('div', { class: 'text-muted' },
                  `P${r.i + 1} ${r.name}：${r.excluded ? `被排除（${r.excluded}）` : `排队兜底 · 权重约占 ${r.pct}%`}`)),
                h('div', { style: { display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'margin-top': '8px' } }, [
                  h('button', { type: 'button', class: 'btn sm', onClick: () => { try { localStorage.setItem('cph_router_draft_' + curRoute.id, JSON.stringify(curRoute)); emit('notify', '已存为本地草稿（未发布，不影响真实请求）'); } catch (e) { emit('notify', '草稿保存失败', 'error'); } } }, '存本地草稿'),
                  h('button', { type: 'button', class: 'btn sm', onClick: () => { const d = localStorage.getItem('cph_router_draft_' + curRoute.id); if (!d) { emit('notify', '没有本地草稿', 'warn'); return; } const draft = JSON.parse(d); const diff = JSON.stringify(draft.targets) === JSON.stringify(curRoute.targets) && draft.strategy === curRoute.strategy ? '草稿与当前生效配置一致，无差异。' : '草稿与当前生效配置有差异（策略或候选/权重不同）。发布前请先到「决策仿真（不发请求）」验证，再在编辑里保存发布。'; window.alert(diff); } }, '对比草稿与生效配置'),
                  h('button', { type: 'button', class: 'btn sm', onClick: () => { localStorage.removeItem('cph_router_draft_' + curRoute.id); emit('notify', '本地草稿已放弃'); } }, '放弃草稿'),
                ]),
                h('div', { class: 'text-muted' }, '说明：决策仿真不发真实请求、不耗积分；模型测试场是真实调用、会耗积分。权重是相对值，占比按启用候选自动换算。'),
              ]),
            ]) : null,
            !loadedOnce.value
              ? h('div', { class: 'cph-rt-skel', 'aria-busy': 'true', 'aria-label': '加载中' }, [
                  h('div', { class: 'cph-rt-skel-bar', style: { height: '64px' } }),
                  h('div', { class: 'cph-rt-skel-bar', style: { height: '180px' } }),
                  h('div', { class: 'text-muted', style: { 'text-align': 'center', 'font-size': '12.5px' } }, '加载中…数据回来前不显示条数，避免把「还没加载」看成「没有数据」。'),
                ])
              : (
            // ─── TAB 1: MASTER-DETAIL ROUTES WORKBENCH ───
            activeTab.value === 'routes'
              ? h('div', { key: 'tab-routes', style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
                  h('div', { class: 'cph-rt-kpi-strip' }, [
                    h('div', { class: 'cph-rt-kpi-mini clickable', style: { '--rt-accent': '#0284C7' }, onClick: () => { routeStatusFilter.value = 'all'; } }, [
                      h('div', { class: 'cph-rt-kpi-mini-l' }, [
                        h('span', { class: 'cph-rt-kpi-mini-lbl' }, '全局路由 / 活跃顺位'),
                        h('span', { class: 'cph-rt-kpi-mini-val tabular' }, `${km.enabledRoutes}/${km.totalRoutes} · ${km.totalTargets} 顺位`),
                      ]),
                      h('div', { class: 'cph-rt-kpi-mini-r' }, [
                        h('span', { class: 'pill blue', style: { 'font-size': '10px' } }, `${km.weightedChannels} 加权舱`),
                      ]),
                    ]),
                    h('div', { class: 'cph-rt-kpi-mini', style: { '--rt-accent': '#059669' } }, [
                      h('div', { class: 'cph-rt-kpi-mini-l' }, [
                        h('span', { class: 'cph-rt-kpi-mini-lbl' }, '24h 路由请求 / 切换率'),
                        h('span', { class: 'cph-rt-kpi-mini-val tabular text-emerald' }, `${fmtNum(km.req24h)} 次`),
                      ]),
                      h('div', { class: 'cph-rt-kpi-mini-r' }, [
                        km.req24h > 0 ? h('span', { class: wt(['pill', km.okRate24h >= 0.97 ? 'green' : km.okRate24h >= 0.9 ? 'amber' : 'red']), style: { 'font-size': '10px' } }, fmtPct(km.okRate24h)) : h('span', { class: 'pill slate', style: { 'font-size': '10px' } }, '待调用'),
                        h('span', { class: 'text-muted tabular', style: { 'font-size': '10px' } }, `切换 ${fmtPct(km.failoverRate24h)}`),
                      ]),
                    ]),
                    h('div', { class: 'cph-rt-kpi-mini clickable', style: { '--rt-accent': '#4F46E5' }, onClick: () => switchTab('runtime') }, [
                      h('div', { class: 'cph-rt-kpi-mini-l' }, [
                        h('span', { class: 'cph-rt-kpi-mini-lbl' }, '正在跑的请求 / 会话保持数'),
                        h('span', { class: 'cph-rt-kpi-mini-val tabular text-accent' }, `${totalInFlight.value} 个请求 · ${stickySessions.value.length} 个会话`),
                      ]),
                      h('div', { class: 'cph-rt-kpi-mini-r' }, [
                        runtime.value.queuedRequests > 0 ? h('span', { class: 'pill amber', style: { 'font-size': '10px' } }, `排队 ${runtime.value.queuedRequests}`) : null,
                        h('span', { class: 'cph-kpi-inline-link', style: { 'font-size': '11px' } }, '管理 →'),
                      ]),
                    ]),
                    h('div', {
                      class: 'cph-rt-kpi-mini clickable',
                      style: { '--rt-accent': (km.warnRoutes > 0 || km.cooledChannels > 0) ? '#D97706' : '#10B981' },
                      onClick: () => { if (km.warnRoutes > 0) routeStatusFilter.value = 'warn'; else switchTab('simulate'); },
                    }, [
                      h('div', { class: 'cph-rt-kpi-mini-l' }, [
                        h('span', { class: 'cph-rt-kpi-mini-lbl' }, '路由告警 / 通道冷却'),
                        h('span', { class: wt(['cph-rt-kpi-mini-val tabular', (km.warnRoutes > 0 || km.cooledChannels > 0) ? 'text-amber' : 'text-emerald']) },
                          km.warnRoutes > 0 ? `${km.warnRoutes} 条告警` : km.cooledChannels > 0 ? `${km.cooledChannels} 舱冷却` : '全部健康'
                        ),
                      ]),
                      h('div', { class: 'cph-rt-kpi-mini-r' }, [
                        learnedCtx.value.length > 0 ? h('span', { class: 'pill purple', style: { 'font-size': '10px' } }, `${learnedCtx.value.length} 上限`) : null,
                        h('span', { class: 'cph-kpi-inline-link', style: { 'font-size': '11px' } }, km.warnRoutes > 0 ? '筛告警 →' : '去仿真 →'),
                      ]),
                    ]),
                  ]),

                  suggestedCrossChannelGroups.value.length > 0
                    ? h('div', { class: 'cph-rt-discover-bar' }, [
                        h('span', { class: 'pill blue', style: { 'font-size': '10.5px' } }, '可聚合发现'),
                        showSuggestions.value
                          ? [
                              ...suggestedCrossChannelGroups.value.map((g) =>
                                h('button', {
                                  key: g.key,
                                  type: 'button',
                                  class: 'cph-capi-route-pill',
                                  style: { padding: '2px 8px', 'font-size': '11.5px' },
                                  onClick: () => openCreate(g.key),
                                }, [
                                  h('span', { class: 'mono', style: { 'font-weight': '600' } }, g.unifiedModel),
                                  h('span', { class: 'pill green', style: { 'font-size': '10px', padding: '0 4px' } }, `${g.enabledChannelCount}舱`),
                                  h('span', { style: { color: 'var(--accent)', 'font-weight': '700' } }, '+'),
                                ])
                              ),
                              h('button', { type: 'button', class: 'btn ghost sm', style: { 'margin-left': 'auto', padding: '2px 7px', 'font-size': '11px' }, onClick: () => { showSuggestions.value = false; } }, '收起'),
                            ]
                          : [
                              h('span', { class: 'text-muted', style: { 'font-size': '12px' } }, `发现 ${suggestedCrossChannelGroups.value.length} 个跨渠道未聚合模型`),
                              h('button', { type: 'button', class: 'btn ghost sm', style: { 'margin-left': 'auto', padding: '2px 7px', 'font-size': '11px' }, onClick: () => { showSuggestions.value = true; } }, '展开'),
                            ],
                      ])
                    : null,

                  routes.value.length === 0
                    ? h('section', { class: 'panel' }, [
                        h('div', { class: 'panel-body', style: { 'text-align': 'center', padding: '40px 16px' } }, [
                          h('div', { class: 'text-muted', style: { 'margin-bottom': '12px' } }, '暂无全局路由规则，点击下方按钮聚合多渠道同模型'),
                          h('button', { type: 'button', class: 'btn primary sm', onClick: () => openCreate('') }, '+ 创建首条全局路由'),
                        ]),
                      ])
                    : h('div', { class: 'cph-rt-workbench' }, [
                        h('aside', { class: 'cph-rt-rail' }, [
                          h('div', { class: 'cph-rt-rail-head' }, [
                            h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'nowrap' } }, [
                              h('input', {
                                type: 'text',
                                class: 'input',
                                style: { flex: '1', height: '30px', 'font-size': '12px', padding: '0 9px' },
                                placeholder: '模型 / 别名 / 渠道 / 端点', 'aria-label': '搜索路由，空格分隔多个关键词',
                                value: routeSearch.value,
                                onInput: (ev) => { routeSearch.value = ev.target.value; },
                              }),
                              h('button', {
                                type: 'button',
                                class: 'btn sm',
                                style: { height: '30px', padding: '0 8px' },
                                title: '刷新数据',
                                disabled: loading.value,
                                onClick: () => loadData(false),
                              }, [h(R.Icon, { name: 'refresh', size: 13 })]),
                            ]),
                            h('div', { class: 'row', style: { gap: '6px', 'justify-content': 'space-between', 'flex-wrap': 'nowrap' } }, [
                              h('div', { class: 'cph-seg-sm', style: { flex: '1' } }, [
                                ['all', `全部 ${routes.value.length}`],
                                ['enabled', `启用 ${km.enabledRoutes}`],
                                ['disabled', `停用 ${routes.value.length - km.enabledRoutes}`],
                                ['warn', `告警 ${km.warnRoutes}`],
                              ].map(([id, lbl]) => h('button', {
                                key: id,
                                type: 'button',
                                class: wt(['cph-seg-sm-btn', { active: routeStatusFilter.value === id }]),
                                style: { flex: '1', padding: '3px 5px', 'font-size': '11px' },
                                onClick: () => { routeStatusFilter.value = id; },
                              }, lbl))),
                            ]),
                            h('select', {
                              class: 'select',
                              style: { width: '100%', height: '28px', padding: '0 24px 0 8px', 'font-size': '11.5px' },
                              value: routeStrategyFilter.value,
                              onChange: (ev) => { routeStrategyFilter.value = ev.target.value; },
                            }, [
                              h('option', { value: '' }, '全部路由策略'),
                              ...ROUTE_STRATEGIES.map((s) => h('option', { key: s.value, value: s.value }, s.short)),
                            ]),
                          ]),

                          routeSearch.value || routeStrategyFilter.value || routeStatusFilter.value !== 'all'
                            ? h('div', { class: 'row', style: { justifyContent: 'space-between', padding: '4px 10px' } }, [
                                h('span', { class: 'text-muted' }, `匹配 ${filteredRoutes.value.length} / ${routes.value.length}`),
                                h('button', { type: 'button', class: 'btn ghost sm', onClick: () => { routeSearch.value = ''; routeStrategyFilter.value = ''; routeStatusFilter.value = 'all'; } }, '清除筛选'),
                              ]) : null,
                          h('div', { class: 'cph-rt-rail-list' },
                            filteredRoutes.value.length === 0
                              ? [h('div', { key: 'no-match', class: 'text-muted', style: { 'text-align': 'center', padding: '24px 10px', 'font-size': '12px' } }, ['无匹配路由规则', h('button', { type: 'button', class: 'btn sm', onClick: () => openCreate() }, '在全部模型中查找')])]
                              : filteredRoutes.value.map((r) => {
                                  const sm = stratMeta(r.strategy);
                                  const st = getRouteStat(r);
                                  const warn = routeHasWarning(r);
                                  const active = curRoute && curRoute.id === r.id;
                                  const enCnt = (r.targets || []).filter((t) => t.enabled).length;
                                  const totCnt = (r.targets || []).length;
                                  return h('div', {
                                    key: r.id,
                                    class: wt(['cph-rt-rail-item', { active, 'is-disabled': !r.enabled }]),
                                  }, [
                                    h('button', {
                                      type: 'button',
                                      class: 'cph-rt-rail-main',
                                      'aria-label': `选择路由 ${r.unifiedModel}，策略 ${sm.short}，${enCnt}/${totCnt} 个候选已启用${r.enabled ? '' : '，路由已停用'}`,
                                      'aria-current': active ? 'true' : undefined,
                                      onClick: () => { selectedRouteId.value = r.id; },
                                    }, [
                                    h('div', { class: 'cph-rt-rail-row1' }, [
                                      h('div', { class: 'cph-rt-rail-name' }, [
                                        h('span', { class: wt(['cph-capi-dot', !r.enabled ? 'off' : warn ? 'warn' : 'ok']) }),
                                        h('span', { class: 'cph-rt-rail-model mono', title: r.unifiedModel }, r.unifiedModel),
                                      ]),
                                    ]),
                                    h('div', { class: 'cph-rt-rail-row2 tabular' }, [
                                      h('span', { class: wt(['pill', sm.pill]), style: { 'font-size': '10px', padding: '0 5px' } }, sm.short),
                                      h('span', null, `${enCnt}/${totCnt} 个候选启用`),
                                      st.requests24h > 0
                                        ? h('span', {
                                            style: {
                                              'margin-left': 'auto',
                                              'font-weight': '600',
                                              color: st.successRate24h >= 0.95 ? '#059669' : st.successRate24h >= 0.85 ? '#D97706' : '#DC2626',
                                            },
                                          }, `${st.requests24h}次 · ${fmtPct(st.successRate24h)}`)
                                        : (warn ? h('span', { class: 'pill amber', style: { 'margin-left': 'auto', 'font-size': '9.5px', padding: '0 4px' } }, '告警') : null),
                                    ]),
                                    ]),
                                    h('button', {
                                      type: 'button',
                                      class: 'cph-rt-copy-mini',
                                      title: `复制模型名 ${r.unifiedModel}`,
                                      'aria-label': `复制模型名 ${r.unifiedModel}`,
                                      onClick: (ev) => copyModelName(r.unifiedModel, ev),
                                    }, copiedModelId.value === r.unifiedModel ? '✓ 已复制' : '复制'),
                                  ]);
                                })
                          ),
                        ]),

                        curRoute
                          ? h('section', { key: curRoute.id, class: 'cph-rt-detail' }, [
                              h('div', { class: 'cph-rt-detail-head' }, [
                                h('div', { class: 'cph-rt-detail-top' }, [
                                  h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '6px', 'min-width': '0', flex: '1' } }, [
                                    h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                                      h('span', { class: wt(['cph-capi-dot', !curRoute.enabled ? 'off' : curWarn ? 'warn' : 'ok']) }),
                                      h('h2', { class: 'mono', style: { margin: '0', 'font-size': '17px', 'font-weight': '800', color: 'var(--ink)' } }, curRoute.unifiedModel),
                                      h('button', {
                                        type: 'button',
                                        class: 'cph-rt-act-btn',
                                        onClick: (ev) => copyModelName(curRoute.unifiedModel, ev),
                                      }, copiedModelId.value === curRoute.unifiedModel ? '✓ 已复制' : '复制模型名'),
                                      curRoute.displayName && curRoute.displayName !== curRoute.unifiedModel
                                        ? h('span', { class: 'text-muted', style: { 'font-size': '12.5px' } }, curRoute.displayName)
                                        : null,
                                      !curRoute.enabled ? h('span', { class: 'pill slate' }, '已停用') : null,
                                    ]),
                                    h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                                      ...(curRoute.aliases || []).map((al) =>
                                        h('span', { key: al, class: 'pill slate mono', style: { 'font-size': '10.5px' } }, `别名: ${al}`)
                                      ),
                                      h('span', { class: 'text-muted tabular', style: { 'font-size': '11.5px' } },
                                        `同一会话粘住同一账号 ${curRoute.stickyTtlSec} 秒 · 排队最多等 ${Math.round((curRoute.queueTimeoutMs || 0) / 1000)} 秒 · 失败重试 ${curRoute.maxRetries != null ? curRoute.maxRetries + ' 次' : '继承全局'}`
                                      ),
                                      curSt && curSt.requests24h > 0
                                        ? h('span', {
                                            class: wt(['pill', curSt.successRate24h >= 0.96 ? 'green' : curSt.successRate24h >= 0.88 ? 'amber' : 'red']),
                                            style: { 'font-size': '11px' },
                                          },
                                            `24h ${curSt.requests24h}次 · 成功 ${fmtPct(curSt.successRate24h)}` +
                                            (curSt.failovers24h > 0 ? ` · 切换 ${curSt.failovers24h}` : '') +
                                            (curSt.avgTtftMs ? ` · 首字 ${fmtMs(curSt.avgTtftMs)}` : '')
                                          )
                                        : null,
                                    ]),
                                  ]),
                                  h('div', { class: 'row', style: { gap: '6px', 'flex-shrink': '0', 'flex-wrap': 'wrap' } }, [
                                    h('button', { type: 'button', class: 'btn primary sm', onClick: () => openEdit(curRoute) }, '编辑配置'),
                                    h('button', { type: 'button', class: 'btn sm', onClick: () => toggleRouteEnabled(curRoute) }, curRoute.enabled ? '停用' : '启用'),
                                    h('button', { type: 'button', class: 'btn danger sm', onClick: () => deleteRoute(curRoute) }, '删除'),
                                  ]),
                                ]),

                                h('div', { class: 'cph-rt-detail-controls' }, [
                                  h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' } }, [
                                    h('span', { style: { 'font-size': '12px', 'font-weight': '600', color: 'var(--ink-secondary)' } }, '调度策略:'),
                                    h('select', {
                                      class: 'select',
                                      style: { height: '30px', 'font-size': '12px', padding: '0 26px 0 9px', 'min-width': '195px' },
                                      disabled: !!reorderingKey.value,
                                      value: curRoute.strategy,
                                      onChange: (ev) => reorderTarget(curRoute, { strategy: ev.target.value }, `已切换 [${curRoute.unifiedModel}] 策略为 ${stratMeta(ev.target.value).short}`),
                                    }, ROUTE_STRATEGIES.map((s) => h('option', { key: s.value, value: s.value }, s.short))),
                                  ]),
                                  h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                                    h('button', { type: 'button', class: 'btn sm', disabled: probingRouteId.value === curRoute.id, onClick: () => probeRoute(curRoute) }, probingRouteId.value === curRoute.id ? '探测中...' : '全顺位探针'),
                                    h('button', { type: 'button', class: 'btn sm', onClick: () => jumpToSimulate(curRoute) }, '决策仿真'),
                                    h('button', { type: 'button', class: 'btn sm', disabled: loadingOptId.value === curRoute.id, onClick: () => previewOptimize(curRoute) }, loadingOptId.value === curRoute.id ? '分析中...' : '智能优化'),
                                    h('button', { type: 'button', class: 'btn sm', onClick: () => jumpToPlayground(curRoute) }, '测试场实测'),
                                  ]),
                                ]),
                                curSm ? h('div', { style: { 'font-size': '12px', color: 'var(--ink-secondary)', 'line-height': '1.5' } }, [h('strong', null, '现在怎么挑：'), `${curSm.plain || ''} `, h('span', { class: 'text-muted' }, curSm.desc)]) : null,
                              ]),

                              h('div', { class: 'cph-rt-pipe-head' }, [
                                h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                                  h('strong', { style: { 'font-size': '13px' } }, `候选渠道（按顺序排队，${curEnabledTargets.length}/${curTargets.length} 个已启用）`),
                                  weightSaveState.value ? h('span', { class: 'cph-rt-save-state', role: 'status' }, weightSaveState.value) : null,
                                  curTargets.length > 1
                                    ? h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '支持拖动左侧 ⋮⋮ 直接排顺位，或点击「顶」一键置顶 P1')
                                    : null,
                                ]),
                                h('button', { type: 'button', class: 'btn sm', onClick: () => openEdit(curRoute) }, '+ 添加/管理顺位'),
                              ]),

                              h('div', { class: 'cph-rt-pipe-list' },
                                curTargets.length === 0
                                  ? [h('div', { key: 'empty-t', class: 'text-muted', style: { 'text-align': 'center', padding: '24px' } }, '该路由暂无上游目标，请点击右上角「+ 添加/管理顺位」')]
                                  : curTargets.map((t, tIdx) => {
                                      const br = brand(t.channelId);
                                      const pool = getPool(t.channelId);
                                      const tele = getTargetTele(t.channelId, t.upstreamModel);
                                      const blocked = !!invalidPin(t) || isTargetBlocked(t.channelId, t.upstreamModel);
                                      const pHit = curProbeList
                                        ? curProbeList.find((x) => x.channelId === t.channelId && x.upstreamModel === t.upstreamModel && (x.accountId || '') === (t.accountId || ''))
                                          || (!t.accountId && curProbeList.find((x) => x.channelId === t.channelId && x.upstreamModel === t.upstreamModel))
                                        : null;
                                      const innerLbl = INNER_STRAT_LABELS[pool?.loadBalanceStrategy] || pool?.loadBalanceStrategy || 'FEFO';
                                      const wVal = Math.max(1, Number(t.weight || 1));
                                      const wPct = Math.round((wVal / curWeightSum) * 100);
                                      const isWeighted = curRoute.strategy === 'weighted-rr';
                                      const isDraggable = curTargets.length > 1 && !reorderingKey.value;
                                      return h('div', {
                                        key: `${t.channelId}:${t.accountId || ''}:${t.upstreamModel}:${tIdx}`,
                                        draggable: isDraggable,
                                        class: wt([
                                          'cph-rt-pipe-row',
                                          {
                                            'is-off': !t.enabled,
                                            'is-blocked': blocked || (pool && pool.enabledAccounts === 0),
                                            'is-dragging': dragFromIdx.value === tIdx,
                                            'is-drag-over': dragOverIdx.value === tIdx && dragFromIdx.value !== tIdx && dragFromIdx.value >= 0,
                                          },
                                        ]),
                                        onDragstart: (ev) => {
                                          if (!isDraggable) return;
                                          dragFromIdx.value = tIdx;
                                          try { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', String(tIdx)); } catch {}
                                        },
                                        onDragover: (ev) => {
                                          if (dragFromIdx.value < 0 || dragFromIdx.value === tIdx) return;
                                          ev.preventDefault();
                                          dragOverIdx.value = tIdx;
                                        },
                                        onDragleave: () => {
                                          if (dragOverIdx.value === tIdx) dragOverIdx.value = -1;
                                        },
                                        onDrop: (ev) => {
                                          ev.preventDefault();
                                          const from = dragFromIdx.value;
                                          dragFromIdx.value = -1;
                                          dragOverIdx.value = -1;
                                          if (from >= 0 && from !== tIdx) {
                                            void reorderTarget(curRoute, { fromIndex: from, toIndex: tIdx }, `已将 P${from + 1} 移动至 P${tIdx + 1}`);
                                          }
                                        },
                                        onDragend: () => {
                                          dragFromIdx.value = -1;
                                          dragOverIdx.value = -1;
                                        },
                                      }, [
                                        h('div', { class: 'cph-rt-drag-handle', title: isDraggable ? '拖拽排序' : '' }, isDraggable ? '⋮⋮' : '•'),

                                        h('div', { class: 'cph-rt-pipe-prio' }, [
                                          h('span', { class: wt(['cph-rt-prio mono', { 'cph-rt-prio-p1': tIdx === 0 && t.enabled }]), title: `第 ${tIdx + 1} 顺位` }, `P${tIdx + 1}`),
                                          isWeighted
                                            ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '3px' } }, [
                                                h('div', { class: 'cph-rt-weight-stepper' }, [
                                                  h('button', { type: 'button', title: '减小权重（分到更少请求）', 'aria-label': `减小 ${pool?.channelName || t.channelId} 的权重`, disabled: wVal <= 1 || !!reorderingKey.value, onClick: () => reorderTarget(curRoute, { weightIndex: tIdx, weight: wVal - 1 }) }, '−'),
                                                  h('span', { class: 'mono', style: { 'font-size': '10.5px', padding: '0 2px' } }, `权 ${wVal}`),
                                                  h('button', { type: 'button', title: '增大权重（分到更多请求）', 'aria-label': `增大 ${pool?.channelName || t.channelId} 的权重`, disabled: wVal >= 20 || !!reorderingKey.value, onClick: () => reorderTarget(curRoute, { weightIndex: tIdx, weight: wVal + 1 }) }, '+'),
                                                ]),
                                                h('div', { class: 'cph-rt-wbar', role: 'img', 'aria-label': `约占启用候选流量的 ${wPct}%`, title: `约占启用候选流量的 ${wPct}%` }, [h('div', { style: { width: `${t.enabled ? wPct : 0}%` } })]),
                                                h('span', { class: 'text-muted tabular', style: { 'font-size': '10.5px' } }, t.enabled ? `约 ${wPct}% 流量` : '停用中，不分流量'),
                                              ])
                                            : null,
                                        ]),

                                        h('div', { class: 'cph-rt-pipe-ch' }, [
                                          h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'nowrap', 'min-width': '0' } }, [
                                            h('span', { class: 'ch-badge', style: { width: '20px', height: '20px', 'font-size': '9px', background: br.bg, color: br.color, borderColor: br.border, 'flex-shrink': '0' } }, br.icon || t.channelId.slice(0, 2)),
                                            h('button', {
                                              type: 'button',
                                              class: 'cph-link-btn',
                                              style: { 'font-weight': '700', 'font-size': '13px', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' },
                                              onClick: () => emit('open-channel', t.channelId, 'accounts'),
                                            }, pool?.channelName || t.channelId),
                                            t.maxContextTokens ? h('span', { class: 'cph-ctx-badge is-long' }, fmtCtx(t.maxContextTokens)) : null,
                                            (() => { const stt = t.enabled && invalidPin(t) ? { label: pinnedEndpoint(t) ? '端点已停用' : '端点不存在', pill: 'red' } : candidateStatus(t, pool, blocked); return h('span', { class: wt(['pill', stt.pill]), style: { 'font-size': '10px', padding: '0 5px' } }, stt.label); })(),
                                          ]),
                                          h('div', { class: 'mono', style: { 'font-size': '11.5px', color: 'var(--ink-secondary)', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }, title: t.upstreamModel }, t.upstreamModel),
                                          t.channelId === 'custom-api' ? h('div', { class: 'text-muted', style: { overflowWrap: 'anywhere' } }, endpointLabel(t)) : null,
                                          h('div', { class: 'cph-rt-reason' }, t.enabled && invalidPin(t) ? '请编辑配置，重新选择可用端点或停用此目标。' : candidateReason(curRoute, t, tIdx, pool, blocked, wPct)),
                                        ]),

                                        h('div', { class: 'cph-rt-pipe-stats' }, [
                                          h('div', { class: 'cph-rt-target-meta tabular' }, [
                                            h('span', { class: wt(['pill', (pool?.enabledAccounts || 0) > 0 ? 'slate' : 'red']), style: { 'font-size': '10px', padding: '0 5px' } }, `${pool?.enabledAccounts ?? 0} 个账号可用${t.accountId ? "（全渠道）" : ""}`),
                                            pool && pool.maxCapTotal > 0
                                              ? h('span', { class: wt(['pill', pool.inFlightTotal >= pool.maxCapTotal ? 'amber' : 'slate']), style: { 'font-size': '10px', padding: '0 5px' } }, `并发 ${pool.inFlightTotal}/${pool.maxCapTotal}`)
                                              : null,
                                            h('span', { class: wt(['pill', pool?.loadBalanceStrategy === 'weighted-rr' ? 'purple' : 'slate']), style: { 'font-size': '10px', padding: '0 5px' } }, `进渠道后选号:${innerLbl}`),
                                            pool && pool.sunk429Count > 0
                                              ? h('span', { class: 'pill amber', style: { 'font-size': '10px', padding: '0 5px' } }, `429沉降:${pool.sunk429Count}`)
                                              : null,
                                            tele && tele.requests24h > 0
                                              ? h('span', { class: wt(['pill', tele.successRate24h >= 0.95 ? 'green' : tele.successRate24h >= 0.85 ? 'amber' : 'red']), style: { 'font-size': '10px', padding: '0 5px' } },
                                                  `${fmtPct(tele.successRate24h)}` + (tele.r429 > 0 ? ` · 429×${tele.r429}` : '') + (tele.avgTtftMs ? ` · ${fmtMs(tele.avgTtftMs)}` : '') + (tele.avgOutputTps ? ` · ${tele.avgOutputTps}t/s` : '')
                                                )
                                              : null,
                                          ]),
                                          pHit
                                            ? h('div', { class: wt(['cph-rt-probe-bar', pHit.ok ? 'ok' : 'fail']) },
                                                pHit.ok ? `✓ HTTP ${pHit.statusCode} · ${pHit.latencyMs}ms${pHit.accountName ? ` · ${pHit.accountName}` : ''}` : `✕ HTTP ${pHit.statusCode} · ${pHit.error || '不可用'}`
                                              )
                                            : null,
                                        ]),

                                        h('div', { class: 'cph-rt-pipe-actions' }, [
                                          curTargets.length > 1 && tIdx > 0
                                            ? h('button', { type: 'button', class: 'cph-rt-act-btn pin', title: '一键置顶为 P1（首选）', 'aria-label': `把 ${pool?.channelName || t.channelId} 置顶为首选 P1`, disabled: !!reorderingKey.value, onClick: () => reorderTarget(curRoute, { fromIndex: tIdx, toIndex: 0 }, `已将 ${pool?.channelName || t.channelId} 置顶为 P1`) }, '顶')
                                            : null,
                                          curTargets.length > 1
                                            ? h('button', { type: 'button', class: 'cph-rt-act-btn', title: '上移一位（更靠前）', 'aria-label': `把 ${pool?.channelName || t.channelId} 上移一位`, disabled: tIdx === 0 || !!reorderingKey.value, onClick: () => reorderTarget(curRoute, { fromIndex: tIdx, toIndex: tIdx - 1 }) }, '↑')
                                            : null,
                                          curTargets.length > 1
                                            ? h('button', { type: 'button', class: 'cph-rt-act-btn', title: '下移一位（更靠后）', 'aria-label': `把 ${pool?.channelName || t.channelId} 下移一位`, disabled: tIdx === curTargets.length - 1 || !!reorderingKey.value, onClick: () => reorderTarget(curRoute, { fromIndex: tIdx, toIndex: tIdx + 1 }) }, '↓')
                                            : null,
                                          h('button', {
                                            type: 'button',
                                            class: wt(['cph-rt-act-btn', t.enabled ? 'on' : 'off']),
                                            title: t.enabled ? '点击停用这个候选' : '点击启用这个候选', 'aria-label': `${t.enabled ? '停用' : '启用'}候选 ${pool?.channelName || t.channelId}`,
                                            disabled: !!reorderingKey.value,
                                            onClick: () => reorderTarget(curRoute, { toggleIndex: tIdx }),
                                          }, t.enabled ? '已启用' : '已停用'),
                                        ]),
                                      ]);
                                    })
                              ),
                            ])
                          : h('section', { class: 'cph-rt-detail', style: { padding: '40px 16px', 'text-align': 'center' } }, [
                              h('div', { class: 'text-muted' }, '请在左侧选择一条全局路由规则查看与编排顺位'),
                            ]),
                      ]),
                ])

            // ─── TAB 2: DRY-RUN ROUTE SIMULATOR ───
            : activeTab.value === 'simulate'
              ? h('div', { key: 'tab-sim', style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
                  h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                    h('div', { class: 'panel-header' }, [
                      h('div', null, [
                        h('div', { class: 'panel-title' }, '路由决策仿真器（零副作用推演）'),
                        h('div', { class: 'panel-subtitle' }, '先选路由、填上下文大小，再点「开始推演」。只是预演一遍会落到哪个渠道/账号，不会真的发请求，也不会扣积分。'),
                      ]),
                    ]),
                    h('div', { class: 'panel-body', style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
                      h('div', { class: 'cph-ratio-field-3' }, [
                        h('div', { class: 'cph-ratio-field' }, [
                          h('label', { class: 'cph-ratio-lbl' }, '选择要仿真的全局路由'),
                          h('select', {
                            class: 'select',
                            value: simRouteId.value,
                            onChange: (ev) => { simRouteId.value = ev.target.value; simResult.value = null; },
                          }, routes.value.map((r) => h('option', { key: r.id, value: r.id }, `${r.unifiedModel} (${stratMeta(r.strategy).short})`))),
                        ]),
                        h('div', { class: 'cph-ratio-field' }, [
                          h('label', { class: 'cph-ratio-lbl' }, '模拟输入上下文 (Tokens)'),
                          h('input', {
                            type: 'number',
                            min: '0',
                            step: '1000',
                            class: 'input mono',
                            value: simInputTokens.value,
                            onInput: (ev) => { simInputTokens.value = Number(ev.target.value); },
                          }),
                        ]),
                        h('div', { class: 'cph-ratio-field' }, [
                          h('label', { class: 'cph-ratio-lbl' }, '可选 Session Key（验证会话保持命中）'),
                          h('input', {
                            type: 'text',
                            class: 'input mono',
                            placeholder: '留空=模拟全新请求',
                            value: simSessionKey.value,
                            onInput: (ev) => { simSessionKey.value = ev.target.value; },
                          }),
                        ]),
                      ]),
                      h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap' } }, [
                        h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'wrap' } },
                          CTX_SIM_PRESETS.map((p) =>
                            h('button', {
                              key: p.tokens,
                              type: 'button',
                              class: wt(['cph-ratio-chip', { active: Number(simInputTokens.value) === p.tokens }]),
                              onClick: () => { simInputTokens.value = p.tokens; simResult.value = null; },
                            }, p.label)
                          )
                        ),
                        h('button', { type: 'button', class: 'btn primary sm', disabled: simBusy.value || !simRouteId.value, onClick: () => runSimulation() }, simBusy.value ? '推演中…' : '开始推演'),
                      ]),
                    ]),
                  ]),

                  simBusy.value
                    ? h('div', { class: 'cph-rt-skel', 'aria-busy': 'true', 'aria-label': '推演中' }, [
                        h('div', { class: 'cph-rt-skel-bar', style: { height: '92px' } }),
                        h('div', { class: 'cph-rt-skel-bar', style: { height: '160px' } }),
                        h('div', { class: 'text-muted', style: { 'text-align': 'center', 'font-size': '12.5px' } }, '推演中…正在按当前策略排候选顺序。'),
                      ])
                    : simResult.value
                    ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
                        h('div', { class: 'cph-ratio-hero-box' }, [
                          h('div', { class: 'cph-ratio-hero-head' }, [
                            h('span', { class: wt(['pill', simResult.value.selected ? 'green' : 'red']) }, simResult.value.selected ? '推演命中首落点' : '无可用落点'),
                            h('span', { class: 'pill blue' }, `策略: ${stratMeta(simResult.value.strategy).short}`),
                            h('span', { class: wt(['pill', simResult.value.contextDecision?.mode === 'overflow-long' ? 'purple' : 'slate']) },
                              ({'overflow-long':'跳过短窗口', 'best-fit-short':'优先短窗口', 'largest-fallback':'均超预算，尝试最大窗口'})[simResult.value.contextDecision?.mode] || '常规窗口'
                            ),
                            simResult.value.stickyMatch?.eligible ? h('span', { class: 'pill green' }, `命中会话保持 (剩余 ${simResult.value.stickyMatch.remainingSec}s)`) : null,
                          ]),
                          simResult.value.selected
                            ? h('div', null, [
                                h('div', { class: 'cph-ratio-hero-num' }, `${simResult.value.selected.channelName} → ${simResult.value.selected.accountName}`),
                                h('div', { class: 'cph-ratio-hero-sub mono' }, `上游模型: ${simResult.value.selected.mappedModel || simResult.value.selected.upstreamModel} · 舱内策略: ${INNER_STRAT_LABELS[simResult.value.selected.channelStrategy] || simResult.value.selected.channelStrategy} · 账号权重: ${simResult.value.selected.accountWeight} (占 ${simResult.value.selected.accountWeightSharePct}%)`),
                                simResult.value.selected.maxContextTokens ? h('div', { class: 'text-muted' }, `有效上下文 ${fmtCtx(simResult.value.selected.maxContextTokens)} · 安全输入预算 ${fmtCtx(simResult.value.selected.safeInputBudget)}`) : null,
                                h('div', { class: 'cph-ratio-hero-meta tabular' }, `健康分 ${simResult.value.selected.healthScore} · 实时并发 ${simResult.value.selected.inFlight}/${simResult.value.selected.effectiveMaxConcurrency} · 预估成本 ${simResult.value.selected.costLabel}`),
                              ])
                            : h('div', { class: 'text-rose', style: { 'font-size': '13px', 'margin-top': '4px' } }, '所有顺位均被过滤或不可用，请查看下方跳过原因明细'),
                        ]),

                        h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                          h('div', { class: 'panel-header' }, [
                            h('div', null, [
                              h('div', { class: 'panel-title' }, `候选账号顺位阶梯 (${simResult.value.rankedCandidates?.length || 0})`),
                              h('div', { class: 'panel-subtitle' }, '按真实调度顺序展示前 16 个即时可用候选节点（若 #1 失败将按此阶梯自动切换）'),
                            ]),
                          ]),
                          h('div', { class: 'table-wrap' }, [
                            h('table', null, [
                              h('thead', null, [h('tr', null, [
                                h('th', { style: { width: '64px' } }, '顺位'),
                                h('th', null, '渠道 / 上游模型'),
                                h('th', { title: '进渠道后按账号权重选号；占比 = 该账号权重 ÷ 该渠道总权重' }, '账号 / 选号权重（占比）'),
                                h('th', { title: '健康分越高越稳；延迟为首字时间，越小越快' }, '健康分 / 首字延迟'),
                                h('th', null, '成本预估'),
                                h('th', { title: '剩余积分（个）；并发 = 正在跑的请求数 / 上限' }, '剩余积分 / 并发（个）'),
                              ])]),
                              h('tbody', null,
                                !(simResult.value.rankedCandidates || []).length
                                  ? [h('tr', { key: 'empty-sim' }, [h('td', { colspan: '6', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '暂无可用候选账号')])]
                                  : simResult.value.rankedCandidates.map((c, idx) => h('tr', { key: `${c.channelId}:${c.accountId}:${idx}` }, [
                                      h('td', null, [h('span', { class: wt(['cph-ratio-rank-badge', { top1: idx === 0 }]) }, idx === 0 ? '首落点' : `#${idx + 1}`)]),
                                      h('td', null, [
                                        h('div', { style: { 'font-weight': '600' } }, c.channelName),
                                        h('div', { class: 'text-muted mono', style: { 'font-size': '11px' } }, `${c.upstreamModel}${c.mappedModel && c.mappedModel !== c.upstreamModel ? ' → ' + c.mappedModel : ''} · P${c.targetPriority}`),
                                      ]),
                                      h('td', null, [
                                        h('div', { style: { 'font-weight': '600' } }, c.accountName),
                                        h('div', { class: 'row', style: { gap: '4px', 'margin-top': '2px' } }, [
                                          h('span', { class: 'pill purple mono', style: { 'font-size': '10px', padding: '0 5px' } }, `权 ${c.accountWeight} (${c.accountWeightSharePct}%)`),
                                          h('span', { class: 'text-muted', style: { 'font-size': '10.5px' } }, INNER_STRAT_LABELS[c.channelStrategy] || c.channelStrategy),
                                        ]),
                                      ]),
                                      h('td', { class: 'tabular mono' }, [
                                        h('div', { class: 'row', style: { gap: '4px' } }, [
                                          h('strong', { class: c.sunk429 ? 'text-amber' : 'text-emerald' }, String(c.healthScore)),
                                          c.sunk429 ? h('span', { class: 'pill amber', style: { 'font-size': '9.5px', padding: '0 4px' } }, '429沉降') : null,
                                        ]),
                                        h('div', { class: 'text-muted', style: { 'font-size': '10.5px' } }, `${c.ewmaLatencyMs ? fmtMs(c.ewmaLatencyMs) : '待测'} · ${fmtPct(c.recentSuccessRate)}`),
                                      ]),
                                      h('td', { class: 'mono' }, [h('span', { class: wt(['pill', c.costTier === 0 ? 'green' : 'slate']) }, c.costLabel)]),
                                      h('td', { class: 'tabular mono' }, [
                                        h('div', null, c.remainCredits != null ? `${fmtNum(Math.round(c.remainCredits))} 积分` : '积分未知'),
                                        h('div', { class: 'text-muted', style: { 'font-size': '10.5px' } }, `并发 ${c.inFlight}/${c.effectiveMaxConcurrency} 个请求`),
                                      ]),
                                    ]))
                              ),
                            ]),
                          ]),
                        ]),

                        (simResult.value.skippedTargets || []).length > 0
                          ? h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                              h('div', { class: 'panel-header' }, [
                                h('div', { class: 'panel-title' }, `被跳过 / 过滤的目标顺位 (${simResult.value.skippedTargets.length})`),
                              ]),
                              h('div', { class: 'panel-body', style: { display: 'flex', 'flex-direction': 'column', gap: '6px' } },
                                simResult.value.skippedTargets.map((s, idx) =>
                                  h('div', { key: idx, class: 'cph-ctx-learned-chip', style: { 'justify-content': 'space-between', width: '100%' } }, [
                                    h('span', { class: 'mono' }, `P${s.priority} · ${s.channelName} (${s.upstreamModel})`),
                                    h('span', { class: 'text-rose' }, s.reason),
                                  ])
                                )
                              ),
                            ])
                          : null,
                      ])
                    : h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                        h('div', { class: 'cph-rt-empty-note' }, [
                          h('div', { style: { 'font-weight': '700', color: 'var(--ink)', 'margin-bottom': '4px' } }, '还没推演'),
                          '在上面选好路由和上下文大小，点「开始推演」后，这里会显示请求会先落到哪个渠道、哪个账号，以及后面排队的候选顺序。改了参数后旧结果会清空，需要重新点一次。',
                        ]),
                      ]),
                ])

            // ─── TAB 3: RUNTIME STICKY + LEARNED CONTEXT + CHANNEL WEIGHT POOLS ───
            : activeTab.value === 'runtime'
              ? h('div', { key: 'tab-runtime', style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
                  runtime.value.queueStats && h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                    h('div', { class: 'panel-header', style: { padding: '10px 14px' } }, [
                      h('div', { class: 'panel-title' }, '排队与限速'),
                    ]),
                    h('div', { class: 'panel-body', style: { padding: '10px 14px', display: 'flex', 'flex-direction': 'column', gap: '4px' } }, [
                      h('p', { class: 'panel-subtitle', style: { margin: '0' } }, `当前排队 ${runtime.value.queuedRequests} / ${runtime.value.maxWaiters} · 最久等待 ${runtime.value.queueStats.oldestMs} ms · 峰值 ${runtime.value.queueStats.peak}`),
                      h('p', { class: 'panel-subtitle', style: { margin: '0' } }, `本次进程启动后：排队后获准 ${runtime.value.queueStats.admitted} 次，平均等待 ${runtime.value.queueStats.admitted ? Math.round(runtime.value.queueStats.waitedMs / runtime.value.queueStats.admitted) + ' ms' : '—'} · 超时 ${runtime.value.queueStats.timedOut} · 队满 ${runtime.value.queueStats.full} · 取消 ${runtime.value.queueStats.cancelled}`),
                    ]),
                  ]),
                  h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                    h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
                      h('div', null, [
                        h('div', { class: 'panel-title' }, `各客户端舱内选号策略 & 账号权重池 (${channelPools.value.filter((p) => p.totalAccounts > 0).length} 个活跃舱)`),
                        h('div', { class: 'panel-subtitle' }, '全局路由进入分舱时自动尊重分舱的选号策略与每个账号的权重配置；点击右侧直达对应分舱调整权重'),
                      ]),
                    ]),
                    h('div', { class: 'table-wrap' }, [
                      h('table', null, [
                        h('thead', null, [h('tr', null, [
                          h('th', null, '渠道'),
                          h('th', { title: '请求进了这个渠道后，用什么规则挑具体账号' }, '进渠道后怎么选账号'),
                          h('th', { title: '总权重是各账号权重之和；某账号占比 = 它的权重 ÷ 总权重' }, '可用账号（个）/ 权重合计'),
                          h('th', { title: '该渠道权重合计占全部活跃渠道权重合计的比例，各行合计 100%' }, '权重占比'),
                          h('th', { title: '正在跑的请求数 / 最多同时跑几个' }, '并发（个请求）/ 上限'),
                          h('th', { title: '该渠道所有账号剩余积分合计；冷却 = 暂时不能用的账号个数' }, '剩余积分合计 / 冷却中账号（个）'),
                          h('th', null, '操作'),
                        ])]),
                        h('tbody', null,
                          channelPools.value
                            .filter((p) => p.totalAccounts > 0)
                            .sort((a, b) => b.enabledAccounts - a.enabledAccounts)
                            .map((p) => {
                              const br = brand(p.channelId);
                              return h('tr', { key: p.channelId }, [
                                h('td', null, [
                                  h('div', { class: 'row', style: { gap: '7px', 'flex-wrap': 'nowrap' } }, [
                                    h('span', { class: 'ch-badge', style: { width: '22px', height: '22px', 'font-size': '9px', background: br.bg, color: br.color, borderColor: br.border } }, br.icon || p.channelId.slice(0, 2)),
                                    h('strong', null, p.channelName),
                                  ]),
                                ]),
                                h('td', null, [
                                  h('span', { class: wt(['pill', p.loadBalanceStrategy === 'weighted-rr' ? 'purple' : 'blue']) }, INNER_STRAT_LABELS[p.loadBalanceStrategy] || p.loadBalanceStrategy),
                                  p.hasCustomWeights ? h('span', { class: 'pill green', style: { 'margin-left': '4px', 'font-size': '10px' } }, '已设自定义权重') : null,
                                ]),
                                h('td', { class: 'tabular mono' }, `${p.enabledAccounts}/${p.totalAccounts} 个账号 · 权重合计 ${p.totalWeight}`),
                                h('td', { class: 'tabular mono', title: '占全部活跃渠道权重合计的比例' }, (() => { const pools = channelPools.value.filter((x) => x.totalAccounts > 0); const pcts = largestRemainderPcts(pools.map((x) => Math.max(0, Number(x.totalWeight || 0)))); const ix = pools.findIndex((x) => x.channelId === p.channelId); return (ix >= 0 ? pcts[ix] : 0) + '%'; })()),
                                h('td', { class: 'tabular mono' }, `${p.inFlightTotal} / ${p.maxCapTotal} 个请求`),
                                h('td', { class: 'tabular' }, [
                                  h('span', { class: 'mono' }, p.totalRemainCredits != null ? `${fmtNum(Math.round(p.totalRemainCredits))} 积分` : '积分未知'),
                                  p.activeCooldownCount > 0 ? h('span', { class: 'pill red', style: { 'margin-left': '6px', 'font-size': '10px' } }, `${p.activeCooldownCount} 个账号冷却中`) : h('span', { class: 'text-muted', style: { 'margin-left': '6px', 'font-size': '11px' } }, '无冷却'),
                                  p.sunk429Count > 0 ? h('span', { class: 'pill amber', style: { 'margin-left': '4px', 'font-size': '10px' } }, `${p.sunk429Count} 个账号因 429 降权`) : null,
                                ]),
                                h('td', null, [
                                  h('button', { type: 'button', class: 'cph-ratio-chip accent', onClick: () => emit('open-channel', p.channelId, 'accounts') }, '去配权重 →'),
                                ]),
                              ]);
                            })
                        ),
                      ]),
                    ]),
                  ]),

                  h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                    h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
                      h('div', null, [
                        h('div', { class: 'panel-title' }, `活跃会话保持（${filteredSticky.value.length} 个会话）`),
                        h('div', { class: 'panel-subtitle' }, '这些会话被粘在同一个账号上（为了命中缓存）；数字是会话个数。解绑后下一次请求会重新挑账号。'),
                      ]),
                      h('div', { class: 'row', style: { gap: '8px' } }, [
                        h('input', {
                          type: 'text',
                          class: 'input cph-cr-search',
                          placeholder: '搜会话 Key / 账号 / 模型...',
                          value: stickySearch.value,
                          onInput: (ev) => { stickySearch.value = ev.target.value; },
                        }),
                        stickySessions.value.length > 0
                          ? h('button', { type: 'button', class: 'btn danger sm', onClick: clearAllSticky }, '清空全部')
                          : null,
                      ]),
                    ]),
                    h('div', { class: 'table-wrap' }, [
                      h('table', null, [
                        h('thead', null, [h('tr', null, [
                          h('th', null, '会话保持 Key'),
                          h('th', null, '绑定渠道 / 账号'),
                          h('th', null, '上游模型'),
                          h('th', { title: '会话保持还剩多久到期' }, '状态 / 还能粘多久'),
                          h('th', null, '操作'),
                        ])]),
                        h('tbody', null,
                          filteredSticky.value.length === 0
                            ? [h('tr', { key: 'no-st' }, [h('td', { colspan: '5', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '当前无活跃会话保持')])]
                            : filteredSticky.value.slice(0, 40).map((s) => h('tr', { key: s.stickyKey }, [
                                h('td', { class: 'mono', style: { 'font-size': '11.5px', 'max-width': '260px', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }, title: s.stickyKey }, s.stickyKey),
                                h('td', null, `${s.channelName} · ${s.accountName}`),
                                h('td', { class: 'mono', style: { 'font-size': '12px' } }, s.upstreamModel),
                                h('td', { class: 'tabular' }, [
                                  s.inCooldown ? h('span', { class: 'pill red', style: { 'margin-right': '4px' } }, '冷却') : null,
                                  h('span', { class: 'text-muted' }, fmtExp(s.expiresAt).text),
                                ]),
                                h('td', null, [
                                  h('button', { type: 'button', class: 'cph-ratio-chip', onClick: () => deleteStickyOne(s.stickyKey) }, '解绑'),
                                ]),
                              ]))
                        ),
                      ]),
                    ]),
                  ]),

                  learnedCtx.value.length > 0
                    ? h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                        h('div', { class: 'panel-header', style: { 'justify-content': 'space-between', gap: '8px' } }, [
                          h('div', { class: 'panel-title' }, `动态学习上下文上限 (${learnedCtx.value.length})`),
                          h('button', { type: 'button', class: 'btn sm danger', onClick: clearLearnedCtxLimits }, '重置已学习上限'),
                        ]),
                        h('div', { class: 'panel-body', style: { display: 'flex', 'flex-wrap': 'wrap', gap: '8px' } },
                          learnedCtx.value.map((lc, i) =>
                            h('div', { key: i, class: 'cph-ctx-learned-chip' }, [
                              h('span', { class: 'mono' }, `${lc.channelId} · ${lc.upstreamModel}`),
                              h('span', { class: 'cph-ctx-badge is-short' }, fmtCtx(lc.maxInputTokens)),
                            ])
                          )
                        ),
                      ])
                    : null,
                ])

            // ─── TAB 4: PLAYGROUND ───
            : activeTab.value === 'playground'
              ? h('div', { key: 'tab-pg' }, [
                h('section', { class: 'panel cph-rt-model-search', 'aria-label': '搜索并选择要测试的模型' }, [
                  h('label', { class: 'cph-ratio-lbl', for: 'cph-rt-pg-search' }, '先搜模型，再点选（不用在长下拉里翻）'),
                  h('input', {
                    id: 'cph-rt-pg-search',
                    type: 'search',
                    class: 'input mono',
                    style: { 'min-height': '40px' },
                    placeholder: '输入模型名或渠道名过滤，如 glm / claude…',
                    value: playgroundSearch.value,
                    onInput: (ev) => { playgroundSearch.value = ev.target.value; },
                  }),
                  h('div', { class: 'text-muted', style: { 'font-size': '12px' }, role: 'status' },
                    `共 ${filteredPlaygroundOptions.value.allTotal} 个模型（已按模型名去重合并渠道），当前匹配 ${filteredPlaygroundOptions.value.total} 个${filteredPlaygroundOptions.value.total > filteredPlaygroundOptions.value.list.length ? `，先显示前 ${filteredPlaygroundOptions.value.list.length} 个，继续输入可缩小范围` : ''}。当前已选：${playgroundModel.value || '无'}`),
                  h('div', { class: 'cph-rt-model-list', role: 'listbox', 'aria-label': '模型列表' },
                    filteredPlaygroundOptions.value.list.length === 0
                      ? [h('div', { key: 'pg-none', class: 'cph-rt-empty-note' }, '没有匹配的模型，换个关键词试试。')]
                      : filteredPlaygroundOptions.value.list.map((o) => h('button', {
                          key: o.id,
                          type: 'button',
                          role: 'option',
                          'aria-selected': playgroundModel.value === o.id ? 'true' : 'false',
                          'aria-label': `选择模型 ${o.label}`,
                          disabled: !o.usable,
                          title: o.usable ? o.label : `${o.label}——没有可用账号，选了也测不了`,
                          class: wt(['cph-rt-model-opt', { active: playgroundModel.value === o.id }]),
                          onClick: () => { playgroundModel.value = o.id; },
                        }, [
                          h('span', { class: 'cph-rt-model-opt-name' }, o.id),
                          o.isVideo ? h('span', { class: 'pill slate', style: { 'font-size': '10px' } }, '生视频')
                            : o.isImageEdit ? h('span', { class: 'pill slate', style: { 'font-size': '10px' } }, '改图')
                              : o.isImage ? h('span', { class: 'pill slate', style: { 'font-size': '10px' } }, '生图') : null,
                          o.isRoute
                            ? h('span', { class: 'pill blue', style: { 'font-size': '10px' } }, '全局路由')
                            : o.accounts > 0
                              ? h('span', { class: 'pill green', style: { 'font-size': '10px' } }, `${o.accounts} 个账号可用`)
                              : h('span', { class: 'pill red', style: { 'font-size': '10px' } }, '0 个账号 · 不可用'),
                          h('span', { class: 'text-muted', style: { 'font-size': '11.5px', 'word-break': 'break-all' } }, o.channels.join(' / ')),
                        ]))
                  ),
                ]),
                R.components?.ModelPlayground
                  ? h(R.components.ModelPlayground, {
                      modelId: playgroundModel.value,
                      selectedModel: selectedPlaygroundModel.value,
                      // 只传过滤后的前 50 个，测试场内部下拉不再是 270 项长列表
                      modelOptions: filteredPlaygroundOptions.value.list,
                      'onUpdate:modelId': (v) => { playgroundModel.value = v; },
                    })
                  : h('div', { class: 'text-muted', style: { padding: '24px', 'text-align': 'center' } }, '测试场组件未加载'),
              ])
            // ─── TAB 5: MEDIA STUDIO (IMAGE / EDIT / VIDEO) ───
            : h('div', { key: 'tab-media' }, [
                globalThis.__CPH_PRO__?.MediaStudioView
                  ? h(globalThis.__CPH_PRO__.MediaStudioView, {
                      routes: routes.value,
                      channelPools: channelPools.value,
                      channelModels: channelModels.value,
                      customApiEndpoints: customApiEndpoints.value,
                      onOpenChannel: (cid) => emit('open-channel', cid),
                      onNotify: (msg, lv) => emit('notify', msg, lv),
                    })
                  : h('div', { class: 'text-muted', style: { padding: '24px', 'text-align': 'center' } }, '生图 / 生视频工坊组件未加载'),
              ])),
          ]),

          // ─── ROUTE CREATE / EDIT MODAL ───
          showModal.value
            ? h('div', { class: 'modal-mask', onClick: (ev) => { if (ev.target === ev.currentTarget) closeRouteEditor(); } }, [
                h('div', { class: 'modal-box', style: { 'max-width': '880px' } }, [
                  h('div', { class: 'modal-header' }, [
                    h('div', { class: 'modal-title' }, form.value.id ? `编辑全局路由 · ${form.value.unifiedModel}` : '新建全局智能路由'),
                    h('button', { type: 'button', class: 'btn ghost sm', onClick: closeRouteEditor }, '关闭'),
                  ]),
                  renderModelPicker(),
                  !form.value.id && !form.value.targets.length && !form.value.unifiedModel && discoveredModelGroups.value.length
                    ? h('select', { class: 'select', style: { marginBottom: '12px' }, 'aria-label': '内置渠道快捷模板', value: '',
                        onChange: ev => applyModelGroupToForm(ev.target.value) }, [
                        h('option', { value: '' }, '或用内置渠道模板，一次填入多个顺位'),
                        ...discoveredModelGroups.value.map(g => h('option', { key: g.key, value: g.key },
                          `${g.unifiedModel} · ${g.enabledChannelCount} 个有账号的渠道${g.routed ? '（已建）' : ''}`)),
                      ]) : null,
                  h('div', { class: 'cph-ratio-field-grid', style: { 'margin-bottom': '10px' } }, [
                    h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                      h('label', null, '对外统一模型名 (unifiedModel) *'),
                      h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'nowrap' } }, [
                        h('input', { type: 'text', class: 'input mono', style: { flex: '1' }, placeholder: '如 glm-5.4 / claude-sonnet-4-5', value: form.value.unifiedModel, onInput: (ev) => { form.value.unifiedModel = ev.target.value; } }),
                        h('button', { type: 'button', class: 'btn sm', onClick: autoMatchTargets }, '匹配内置渠道'),
                      ]),
                    ]),
                    h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                      h('label', null, '显示名称'),
                      h('input', { type: 'text', class: 'input', placeholder: '便于识别的名称', value: form.value.displayName, onInput: (ev) => { form.value.displayName = ev.target.value; } }),
                    ]),
                  ]),
                  h('div', { class: 'cph-ratio-field-grid', style: { 'margin-bottom': '10px' } }, [
                    h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                      h('label', null, '模型别名 (逗号分隔)'),
                      h('input', { type: 'text', class: 'input mono', placeholder: '如 glm5, zai-glm-5.4', value: form.value.aliasesText, onInput: (ev) => { form.value.aliasesText = ev.target.value; } }),
                    ]),
                    h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                      h('label', null, '全局路由策略'),
                      h('select', { class: 'select', value: form.value.strategy, onChange: (ev) => { form.value.strategy = ev.target.value; } },
                        ROUTE_STRATEGIES.map((s) => h('option', { key: s.value, value: s.value }, s.label))
                      ),
                    ]),
                  ]),
                  h('div', { class: 'cph-ctx-learned-bar', style: { 'margin-bottom': '12px', 'font-size': '12px', color: 'var(--ink-secondary)' } }, activeStrat.desc),
                  h('div', { class: 'cph-ratio-field-3', style: { 'margin-bottom': '14px' } }, [
                    h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                      h('label', null, '会话保持 TTL (秒, 0=关)'),
                      h('input', { type: 'number', min: '0', max: '86400', class: 'input tabular', value: form.value.stickyTtlSec, onInput: (ev) => { form.value.stickyTtlSec = Number(ev.target.value); } }),
                    ]),
                    h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                      h('label', null, '排队等待超时 (ms, 建议 15000)'),
                      h('input', { type: 'number', min: '0', max: '60000', step: '500', class: 'input tabular', value: form.value.queueTimeoutMs, onInput: (ev) => { form.value.queueTimeoutMs = Number(ev.target.value); } }),
                    ]),
                    h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                      h('label', null, '最大重试次数 (留空继承)'),
                      h('input', { type: 'number', min: '0', max: '15', class: 'input tabular', placeholder: '继承全局', value: form.value.maxRetries, onInput: (ev) => { form.value.maxRetries = ev.target.value; } }),
                    ]),
                  ]),

                  h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '6px' } }, [
                    h('strong', { style: { 'font-size': '13px' } }, `上游目标顺位 (${form.value.targets.length})`),
                    h('button', { type: 'button', class: 'btn sm', onClick: addTargetRow }, '+ 手动添加目标渠道'),
                  ]),
                  form.value.targets.length > 0
                    ? h('div', { class: 'cph-rt-edit-cols' }, [
                        h('span', { title: 'P1 先用，失败才轮到后面的' }, '顺位'),
                        h('span', null, '目标渠道'),
                        h('span', null, '上游模型'),
                        h('span', { title: '只在「目标加权轮询」策略下按权重分流量；占比 = 本行权重 ÷ 启用行权重合计。改完点保存才生效' }, '权重（约占流量）'),
                        h('span', { title: '超过这个 Token 数的请求不会落到这一行，留空不限' }, '上下文上限（Token）'),
                        h('span', null, '排序 / 删'),
                      ])
                    : null,
                  h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '8px', 'max-height': '300px', 'overflow-y': 'auto', 'margin-bottom': '14px' } },
                    (() => { const editPcts = largestRemainderPcts(form.value.targets.filter((x) => x.enabled !== false).map((x) => Math.max(1, Number(x.weight || 1)))); let editPctIdx = 0;
                    return form.value.targets.map((t, idx) => {
                      const chModels = enabledModelsForChannel(t.channelId);
                      const suggestions = t.channelId === 'custom-api' && endpointModels.value.get(t.accountId);
                      const listId = `cph-ep-models-${t._rid}`;
                      const wPct = t.enabled === false ? 0 : editPcts[editPctIdx++];
                      return h('div', { key: t._rid, class: 'cph-rt-edit-row' }, [
                        h('label', { class: 'row', title: '启用或暂停此目标，保存后生效' }, [
                          h('input', { type: 'checkbox', 'aria-label': `启用目标 P${idx + 1}`, checked: t.enabled !== false, onChange: ev => { t.enabled = ev.target.checked; } }),
                          h('span', { class: 'cph-rt-prio mono' }, `P${idx + 1}`),
                        ]),
                        h('select', {
                          class: 'select',
                          style: { width: '155px', height: '30px', 'font-size': '12px' },
                          value: t.channelId,
                          onChange: (ev) => onTargetChannelChange(t, ev.target.value),
                        }, sortedChannels.value.map((c) => h('option', { key: c.meta.id, value: c.meta.id }, `${c.meta.name}（${enabledAccountsForChannel(c.meta.id) > 0 ? `${enabledAccountsForChannel(c.meta.id)} 个账号可用` : '0 个账号 · 不可用'}）`))),
                        t.channelId === 'custom-api'
                          ? h('select', {
                              key: 'ep-sel',
                              class: 'select',
                              style: { width: '130px', height: '30px', 'font-size': '12px' },
                              value: t.accountId,
                              onChange: (ev) => { t.accountId = ev.target.value; },
                            }, [
                              h('option', { value: '' }, '全部匹配端点'),
                              t.accountId && !pinnedEndpoint(t) ? h('option', { value: t.accountId }, '绑定端点不存在') : null,
                              ...customApiEndpoints.value.map((ep) => h('option', { key: ep.id, value: ep.id }, ep.enabled ? ep.name : `${ep.name}（已停用）`)),
                            ])
                          : null,
                        !t.customMode && chModels.length > 0
                          ? h('select', {
                              class: 'select mono',
                              style: { flex: '1', 'min-width': '140px', height: '30px', 'font-size': '12px' },
                              value: t.upstreamModel,
                              onChange: (ev) => { t.upstreamModel = ev.target.value; },
                            }, chModels.map((m) => h('option', { key: m.upstreamId || m.modelId, value: m.upstreamId || m.modelId }, modelOptionLabel(m))))
                          : h('input', {
                              type: 'text',
                              class: 'input mono',
                              style: { flex: '1', 'min-width': '140px', height: '30px', 'font-size': '12px' },
                              list: suggestions?.length ? listId : undefined,
                              placeholder: suggestions?.length ? '输入或选择端点模型' : '上游模型名',
                              value: t.upstreamModel,
                              onInput: (ev) => { t.upstreamModel = ev.target.value; },
                            }),
                        suggestions?.length ? h('datalist', { id: listId }, suggestions.map(m => h('option', { key: m, value: m }))) : null,
                        h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '3px', width: '76px' } }, [
                          h('input', {
                            type: 'number',
                            min: '1',
                            max: '20',
                            class: 'input mono',
                            style: { width: '58px', height: '30px', 'font-size': '12px', padding: '0 6px' },
                            title: `权重 1–20，越大分到的请求越多（当前约占 ${wPct}%）`,
                            'aria-label': `第 ${idx + 1} 个候选的权重，当前约占 ${wPct}%`,
                            value: t.weight,
                            onInput: (ev) => { t.weight = Math.max(1, Math.min(20, Number(ev.target.value) || 1)); },
                          }),
                          form.value.strategy === 'weighted-rr' ? h('div', { class: 'cph-rt-wbar', role: 'img', 'aria-label': `约占 ${wPct}% 流量` }, [h('div', { style: { width: `${wPct}%` } })]) : null,
                          h('span', { class: 'text-muted tabular', style: { 'font-size': '10.5px' } }, !t.enabled ? '已停用' : form.value.strategy === 'weighted-rr' ? `约 ${wPct}%` : '仅加权生效'),
                        ]),
                        h('input', {
                          type: 'number',
                          min: '0',
                          step: '10000',
                          class: 'input mono',
                          style: { width: '88px', height: '30px', 'font-size': '11.5px', padding: '0 6px' },
                          placeholder: '如 300000',
                          title: '可选：最大上下文 Token 数（如 300000 / 1000000）',
                          value: t.maxContextTokens,
                          onInput: (ev) => { t.maxContextTokens = ev.target.value; },
                        }),
                        h('div', { class: 'row', style: { gap: '3px', 'flex-wrap': 'nowrap' } }, [
                          h('button', { type: 'button', class: 'cph-ratio-chip', disabled: idx === 0, onClick: () => moveTarget(idx, -1) }, '↑'),
                          h('button', { type: 'button', class: 'cph-ratio-chip', disabled: idx === form.value.targets.length - 1, onClick: () => moveTarget(idx, 1) }, '↓'),
                          h('button', { type: 'button', class: 'cph-ratio-chip', style: { color: '#DC2626' }, onClick: () => removeTargetRow(idx) }, '✕'),
                        ]),
                      ]);
                    }); })()
                  ),
                  h('div', { class: 'row', style: { 'justify-content': 'space-between' } }, [
                    h('label', { class: 'row', style: { gap: '6px', 'font-size': '13px', cursor: 'pointer' } }, [
                      h('input', { type: 'checkbox', checked: form.value.enabled, onChange: (ev) => { form.value.enabled = Boolean(ev.target.checked); } }),
                      '启用该全局路由规则',
                    ]),
                    h('div', { class: 'row', style: { gap: '8px' } }, [
                      h('button', { type: 'button', class: 'btn sm', onClick: closeRouteEditor }, '取消'),
                      h('button', { type: 'button', class: 'btn primary sm', disabled: savingRoute.value, onClick: saveRoute }, savingRoute.value ? '保存中...' : '保存路由'),
                    ]),
                  ]),
                ]),
              ])
            : null,

          // ─── OPTIMIZE PREVIEW MODAL ───
          optModal.value
            ? h('div', { class: 'modal-mask', onClick: (ev) => { if (ev.target === ev.currentTarget) optModal.value = null; } }, [
                h('div', { class: 'modal-box', style: { 'max-width': '660px' } }, [
                  h('div', { class: 'modal-header' }, [
                    h('div', { class: 'modal-title' }, `智能顺位优化建议 · ${optModal.value.route.unifiedModel}`),
                    h('button', { type: 'button', class: 'btn ghost sm', onClick: () => { optModal.value = null; } }, '关闭'),
                  ]),
                  h('p', { class: 'text-muted', style: { 'font-size': '12.5px', 'margin-bottom': '12px' } },
                    optModal.value.changed
                      ? `基于近 24h 成功率、TTFT 首字速度、故障切换率、实时可用号与免费通道综合打分，推荐调整顺位（排队超时建议 ${optModal.value.recommendedQueueTimeoutMs}ms）：`
                      : '当前路由顺位与排队超时已处于最佳状态，无需调整。'
                  ),
                  h('div', { class: 'table-wrap', style: { 'margin-bottom': '14px' } }, [
                    h('table', null, [
                      h('thead', null, [h('tr', null, [
                        h('th', null, '建议顺位'),
                        h('th', null, '渠道 / 模型'),
                        h('th', null, '综合分'),
                        h('th', null, '评估依据'),
                      ])]),
                      h('tbody', null,
                        (optModal.value.plan || []).map((p) => h('tr', { key: `${p.channelId}:${p.upstreamModel}` }, [
                          h('td', { class: 'mono' }, p.oldPriority === p.newPriority ? `P${p.newPriority}` : `P${p.oldPriority} → P${p.newPriority}`),
                          h('td', null, [
                            h('div', { style: { 'font-weight': '600' } }, p.channelName),
                            h('div', { class: 'text-muted mono', style: { 'font-size': '11px' } }, p.upstreamModel),
                          ]),
                          h('td', { class: 'mono tabular' }, [h('strong', null, String(p.score))]),
                          h('td', { style: { 'font-size': '12px', color: 'var(--ink-secondary)' } }, (p.reasons || []).join(' · ')),
                        ]))
                      ),
                    ]),
                  ]),
                  h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '8px' } }, [
                    h('button', { type: 'button', class: 'btn sm', onClick: () => { optModal.value = null; } }, '关闭'),
                    optModal.value.changed
                      ? h('button', { type: 'button', class: 'btn primary sm', disabled: optModal.value.applying, onClick: applyOptimize }, optModal.value.applying ? '应用中...' : '一键应用推荐顺位')
                      : null,
                  ]),
                ]),
              ])
            : null,

          // ─── SNIPPET MODAL ───
          showSnippet.value
            ? h('div', { class: 'modal-mask', onClick: (ev) => { if (ev.target === ev.currentTarget) showSnippet.value = false; } }, [
                h('div', { class: 'modal-box', style: { 'max-width': '620px' } }, [
                  h('div', { class: 'modal-header' }, [
                    h('div', { class: 'modal-title' }, '全局统一网关接入示例'),
                    h('button', { type: 'button', class: 'btn ghost sm', onClick: () => { showSnippet.value = false; } }, '关闭'),
                  ]),
                  h('pre', { class: 'code-block' }, curlSnippet.value),
                  h('div', { class: 'row', style: { 'justify-content': 'flex-end', gap: '8px', 'margin-top': '12px' } }, [
                    h('button', { type: 'button', class: 'btn primary sm', onClick: async () => { await R.copyToClipboard(curlSnippet.value); emit('notify', '已复制 cURL 示例'); } }, '复制命令'),
                  ]),
                ]),
              ])
            : null,
        ]);
      };
    },
  });
}
