/* ZYAPI Credit-to-Token Ratio Calculator, Same-Model Cost Radar & Cross-Client Benchmark View (v2) */

function getRuntime() {
  const R = globalThis.__CPH_RUNTIME__;
  if (!R || !R.vue) throw new Error('CPH_RUNTIME not initialized');
  return R;
}

const STORAGE_KEY = 'cph_ratio_overrides_v1';

const SCENE_PRESETS = [
  { id: 'agent-hi', label: 'Agent 长上下文 (95%缓存/2%输出)', cachePct: 95, outPct: 2, reqTokens: 150000 },
  { id: 'coding', label: '代码开发 (80%缓存/6%输出)', cachePct: 80, outPct: 6, reqTokens: 45000 },
  { id: 'chat', label: '日常对话 (30%缓存/20%输出)', cachePct: 30, outPct: 20, reqTokens: 8000 },
  { id: 'cold', label: '纯新输入无缓存 (0%缓存/10%输出)', cachePct: 0, outPct: 10, reqTokens: 16000 },
];

const MODEL_FAMILIES = [
  { id: 'all', label: '全部模型', match: null },
  { id: 'claude', label: 'Claude', match: /claude|sonnet|opus|haiku/i },
  { id: 'glm', label: 'GLM', match: /glm[-_.\s]?\d|chatglm/i },
  { id: 'deepseek', label: 'DeepSeek', match: /deepseek|ds[-_]?v|ds[-_]?r/i },
  { id: 'kimi', label: 'Kimi', match: /kimi|moonshot/i },
  { id: 'minimax', label: 'MiniMax', match: /minimax|abab/i },
  { id: 'qwen', label: 'Qwen', match: /qwen|qwq/i },
  { id: 'gpt', label: 'GPT / o系列', match: /gpt[-_]?|o1|o3|o4|codex/i },
  { id: 'gemini', label: 'Gemini', match: /gemini/i },
];

function loadLocalOverrides() {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function saveLocalOverrides(map) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

function fmtCompactTok(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v === 0) return '0';
  const abs = Math.abs(v);
  const trim = (x, d) => x.toFixed(d).replace(/\.?0+$/, '');
  if (abs >= 1e8) return trim(v / 1e8, abs >= 1e10 ? 1 : 2) + '亿';
  if (abs >= 1e4) return trim(v / 1e4, abs >= 1e7 ? 0 : abs >= 1e6 ? 1 : 2) + '万';
  if (abs >= 1e3) return trim(v / 1e3, 1) + 'K';
  if (abs >= 1) return trim(v, abs >= 100 ? 0 : 1);
  return trim(v, 3);
}
function cphConfirmDanger(msg) {
  if (typeof window === 'undefined') return false;
  const tail = /不可撤销|立即失效/.test(msg) ? '' : '\n\n此操作不可撤销。';
  return window.confirm(`⚠️ 危险操作，请确认\n\n${msg}${tail}`);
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
function cphSkeleton(h, label, rows = 5) {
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

function fmtExactNum(n, maxDec = 2) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  if (Math.abs(v) >= 1000) {
    return Math.round(v).toLocaleString('zh-CN');
  }
  if (Math.abs(v) >= 10) {
    return v.toLocaleString('zh-CN', { maximumFractionDigits: Math.min(2, maxDec) });
  }
  if (Math.abs(v) >= 0.01) {
    return v.toLocaleString('zh-CN', { maximumFractionDigits: Math.min(4, maxDec + 1) });
  }
  if (v === 0) return '0';
  return v.toExponential(2);
}

function fmtRmb(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  if (n === 0) return '¥0';
  if (n >= 100) return `¥${n.toFixed(1)}`;
  if (n >= 1) return `¥${n.toFixed(2)}`;
  if (n >= 0.01) return `¥${n.toFixed(3)}`;
  return `¥${n.toFixed(4)}`;
}

function fmtDateTime(ms) {
  if (!ms) return '—';
  const d = new Date(Number(ms));
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function sourceLabel(src) {
  if (src === 'used_delta') return '官方已用差值';
  if (src === 'remain_delta_clean') return '纯净余额扣减';
  if (src === 'remain_delta_reward_adj') return '余额扣减(已扣回血)';
  return src || '快照区间';
}

function statusMeta(row, ov) {
  if (row.isFree) return { text: '免费额度', cls: 'green', rank: 4, confText: '免费' };
  const hasRatioOv = Boolean(ov && Number(ov.tokensPerCredit) > 0);
  if (hasRatioOv) return { text: '手动校准', cls: 'purple', rank: 5, confText: '云端校准' };
  if (row.ratioStatus === 'rule_exact') return { text: '1:1 规则', cls: 'blue', rank: 5, confText: '协议精确' };
  if (row.ratioStatus === 'verified') {
    const conf = row.confidence === 'high' ? '高置信' : row.confidence === 'medium' ? '中置信' : '单样本';
    const cls = row.confidence === 'low' ? 'amber' : 'green';
    return { text: `实测 (${row.sampleCount}样本)`, cls, rank: row.confidence === 'low' ? 3 : 5, confText: conf };
  }
  if (row.ratioStatus === 'low_sample') return { text: `微样本 (${row.sampleCount})`, cls: 'amber', rank: 3, confText: '低样本' };
  return { text: '待校准', cls: 'slate', rank: 1, confText: '未采样' };
}

export function create_CreditTokenRatioTab() {
  const R = getRuntime();
  const { defineComponent, ref, computed, watch, onMounted, createVNode: h, normalizeClass: wt } = R.vue;
  const api = R.apiFetch;
  const Icon = R.Icon;
  const brand = R.getChannelBrand || (() => ({ icon: 'API', color: '#4F46E5', bg: '#EEF2FF', border: '#C7D2FE' }));

  return defineComponent({
    name: 'CreditTokenRatioTab',
    props: {
      overviewData: { type: Object, default: () => ({}) },
    },
    emits: ['notify', 'open-channel', 'refresh'],
    setup(props, { emit }) {
      const standaloneData = ref(null);
      const loadingRatios = ref(!props.overviewData?.creditTokenRatios); // skeleton until first data, never 0/0
      const savingOverride = ref(false);

      // Server-backed overrides (hydrated from overviewData + localStorage fallback)
      const initialServerOverrides = props.overviewData?.creditTokenRatios?.overrides || {};
      const overrides = ref({ ...loadLocalOverrides(), ...initialServerOverrides });

      // Calculator state
      const calcMode = ref('credits-to-tokens'); // 'credits-to-tokens' | 'tokens-to-credits' | 'calibrate'
      const pricingBasis = ref('weighted'); // 'weighted' | 'flat' | 'gateway'
      const selectedChannelId = ref('workbuddy-cn');
      const selectedModelId = ref('');

      // Mode 1: Credits -> Tokens
      const creditsInput = ref(1000);
      const cachePct = ref(90);
      const outPct = ref(3);
      const reqTokensSize = ref(150000);

      // Mode 2: Tokens -> Credits
      const inputAmount = ref(10);
      const inputUnit = ref(1_000_000); // 1 | 1000 | 1000000
      const outputAmount = ref(200);
      const outputUnit = ref(1000);
      const mode2CachePct = ref(90);

      // Mode 3: Calibrator & Price Config
      const calTargetChannelId = ref('codearts');
      const calInputMode = ref('diff'); // 'diff' | 'direct' | 'price-only'
      const calBeforeCredits = ref(1000);
      const calAfterCredits = ref(995);
      const calRewardCredits = ref(0);
      const calDirectCredits = ref(5);
      const calInTokens = ref(1000000);
      const calCachePct = ref(80);
      const calOutTokens = ref(30000);
      const calPricePer1K = ref('');
      const calNote = ref('');

      // Same-Model Cross-Channel Cost Radar state
      const radarFamily = ref('all');
      const radarSearch = ref('');
      const radarOnlyEnabled = ref(true);
      const radarSort = ref('best'); // 'best' | 'credits' | 'pool'

      // Matrix table filters
      const matrixFilter = ref('all'); // 'all' | 'known' | 'active' | 'priced'
      const matrixSearch = ref('');
      const matrixSort = ref('tpc-desc'); // 'tpc-desc' | 'rmb-asc' | 'tokens-desc' | 'pool-desc' | 'remain-desc'

      // Audit panel state
      const modelSearch = ref('');
      const sampleScope = ref('selected'); // 'selected' | 'all'
      const radarPage = ref(1);
      const matrixPage = ref(1);
      const modelLimit = ref(30);
      const auditLimit = ref(20);
      watch([radarFamily, radarSearch, radarOnlyEnabled, radarSort], () => { radarPage.value = 1; });
      watch([matrixFilter, matrixSearch, matrixSort], () => { matrixPage.value = 1; });

      // Sync server overrides whenever overviewData or standaloneData refreshes
      watch(
        () => [props.overviewData?.creditTokenRatios?.overrides, standaloneData.value?.overrides],
        ([ovServer, stServer]) => {
          const mergedServer = { ...(ovServer || {}), ...(stServer || {}) };
          if (Object.keys(mergedServer).length > 0) {
            overrides.value = { ...loadLocalOverrides(), ...mergedServer };
            saveLocalOverrides(overrides.value);
          }
        },
        { immediate: true }
      );

      // Hydrate calibrator price & note when target channel changes
      watch(calTargetChannelId, (cid) => {
        const existing = overrides.value[cid];
        calPricePer1K.value = existing?.pricePer1KCredits != null ? String(existing.pricePer1KCredits) : '';
        calNote.value = existing?.note || '';
      }, { immediate: true });

      async function migrateLegacyLocalOverrides(serverMap) {
        const localMap = loadLocalOverrides();
        const serverKeys = new Set(Object.keys(serverMap || {}));
        const toMigrate = Object.entries(localMap).filter(([cid, v]) => !serverKeys.has(cid) && v && (Number(v.tokensPerCredit) > 0 || v.pricePer1KCredits != null));
        if (!toMigrate.length || typeof api !== 'function') return;
        for (const [cid, entry] of toMigrate) {
          try {
            const res = await api(`/api/global/credit-token-ratios/overrides/${encodeURIComponent(cid)}`, {
              method: 'PUT',
              body: JSON.stringify(entry),
            });
            if (res?.overrides) {
              overrides.value = { ...overrides.value, ...res.overrides };
            }
          } catch {
            // ignore migration failures silently
          }
        }
      }

      async function refreshRatios(silent = false) {
        loadingRatios.value = true;
        try {
          const res = await api('/api/global/credit-token-ratios');
          standaloneData.value = res;
          if (res?.overrides) {
            overrides.value = { ...res.overrides };
            saveLocalOverrides(overrides.value);
          }
          if (!silent) emit('notify', '各客户端积分/Token 实测比例已刷新');
        } catch (err) {
          if (!silent) emit('notify', err?.message || '刷新比例数据失败', 'error');
        } finally {
          loadingRatios.value = false;
        }
      }

      onMounted(() => {
        const srvOv = props.overviewData?.creditTokenRatios?.overrides;
        if (!props.overviewData?.creditTokenRatios) {
          refreshRatios(true);
        } else {
          migrateLegacyLocalOverrides(srvOv || {});
        }
      });

      const mergedChannels = computed(() => {
        if (standaloneData.value?.channels?.length) {
          return standaloneData.value.channels;
        }
        const ovChannels = props.overviewData?.channels || [];
        const ratioMap = props.overviewData?.creditTokenRatios?.perChannel || {};
        const seen = new Set();
        const list = [];
        for (const ch of ovChannels) {
          seen.add(ch.channelId);
          const r = ratioMap[ch.channelId] || {};
          list.push({
            ...r,
            channelId: ch.channelId,
            name: ch.name || ch.channelId,
            badge: ch.badge || ch.channelId,
            accountCount: ch.accountCount ?? 0,
            enabledAccountCount: ch.enabledAccountCount ?? 0,
            remainCredits: ch.remainCredits ?? null,
            usedCredits: ch.usedCredits ?? null,
          });
        }
        for (const [cid, r] of Object.entries(ratioMap)) {
          if (!seen.has(cid)) {
            list.push({
              channelId: cid,
              name: cid,
              badge: cid,
              accountCount: 0,
              enabledAccountCount: 0,
              remainCredits: null,
              usedCredits: null,
              ...r,
            });
          }
        }
        return list;
      });

      // Ensure default selected channel has real ratio data if available
      watch(mergedChannels, (list) => {
        if (!list.length) return;
        const cur = list.find((c) => c.channelId === selectedChannelId.value);
        if (!cur) {
          const best = list.find((c) => c.ratioStatus === 'verified' && c.confidence !== 'low')
            || list.find((c) => c.ratioStatus === 'verified')
            || list[0];
          if (best) selectedChannelId.value = best.channelId;
        }
      }, { immediate: true });

      function getChannelOverride(channelId) {
        return overrides.value[channelId] || null;
      }

      function getChannelPricePer1K(ch) {
        if (!ch) return null;
        if (ch.isFree) return 0;
        const ov = getChannelOverride(ch.channelId);
        if (ov && ov.pricePer1KCredits != null && Number.isFinite(Number(ov.pricePer1KCredits))) {
          return Number(ov.pricePer1KCredits);
        }
        if (ch.override?.pricePer1KCredits != null && Number.isFinite(Number(ch.override.pricePer1KCredits))) {
          return Number(ch.override.pricePer1KCredits);
        }
        return null;
      }

      function getEffectiveBaseline(ch) {
        if (!ch) return null;
        if (ch.isFree) {
          return {
            isFree: true,
            tokensPerCredit: Infinity,
            weightedTokensPerCredit: Infinity,
            creditsPer1MTokens: 0,
            pricePer1KCredits: 0,
            rmbPer1MTokens: 0,
            sourceKind: 'free',
          };
        }
        const ov = getChannelOverride(ch.channelId) || ch.override;
        const price1K = getChannelPricePer1K(ch);
        if (ov && Number(ov.tokensPerCredit) > 0) {
          const tpc = Number(ov.tokensPerCredit);
          const cp1m = 1_000_000 / tpc;
          return {
            isFree: false,
            tokensPerCredit: tpc,
            weightedTokensPerCredit: Number(ov.weightedTokensPerCredit || tpc),
            creditsPer1MTokens: cp1m,
            pricePer1KCredits: price1K,
            rmbPer1MTokens: price1K != null ? (cp1m / 1000) * price1K : null,
            sourceKind: 'override',
            note: ov.note || '',
          };
        }
        if (ch.tokensPerCredit != null && Number(ch.tokensPerCredit) > 0) {
          const tpc = Number(ch.tokensPerCredit);
          const cp1m = Number(ch.creditsPer1MTokens || (1_000_000 / tpc));
          return {
            isFree: false,
            tokensPerCredit: tpc,
            weightedTokensPerCredit: Number(ch.weightedTokensPerCredit || tpc),
            creditsPer1MTokens: cp1m,
            pricePer1KCredits: price1K,
            rmbPer1MTokens: price1K != null ? (cp1m / 1000) * price1K : null,
            sourceKind: ch.ratioStatus || 'measured',
          };
        }
        return null;
      }

      const selectedChannel = computed(() =>
        mergedChannels.value.find((c) => c.channelId === selectedChannelId.value) || mergedChannels.value[0] || null
      );

      const selectedChannelModels = computed(() => {
        const ch = selectedChannel.value;
        if (!ch || !Array.isArray(ch.models)) return [];
        return [...ch.models].sort((a, b) => {
          if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
          const ma = a.creditMultiplier ?? 999;
          const mb = b.creditMultiplier ?? 999;
          return ma - mb;
        });
      });

      const filteredSelectedModels = computed(() => {
        const q = modelSearch.value.trim().toLowerCase();
        if (!q) return selectedChannelModels.value;
        return selectedChannelModels.value.filter((m) =>
          String(m.modelId || '').toLowerCase().includes(q) || String(m.displayName || '').toLowerCase().includes(q)
        );
      });

      watch(selectedChannelId, () => {
        const models = selectedChannelModels.value;
        const dom = selectedChannel.value?.dominantModelId;
        if (selectedModelId.value && models.some((m) => m.modelId === selectedModelId.value)) return;
        if (dom && models.some((m) => m.modelId === dom)) {
          selectedModelId.value = dom;
        } else {
          selectedModelId.value = '';
        }
      });

      const selectedModelObj = computed(() =>
        selectedChannelModels.value.find((m) => m.modelId === selectedModelId.value) || null
      );

      function getModelScaleForChannel(ch, modelObj) {
        if (!ch || !modelObj) return 1;
        const mMult = modelObj.creditMultiplier;
        if (mMult == null || !Number.isFinite(mMult) || mMult <= 0) return 1;
        const baseMult = ch.dominantModelMultiplier != null && ch.dominantModelMultiplier > 0
          ? Number(ch.dominantModelMultiplier)
          : 1;
        return mMult / baseMult;
      }

      function computeChannelMetricsForWorkload(ch, { cacheFrac, outFrac, basis, modelScale = 1, modelMult = null }) {
        const base = getEffectiveBaseline(ch);
        const price1K = getChannelPricePer1K(ch);
        const wC = Number(ch.cacheWeight ?? 0.1);
        const wO = Number(ch.outputWeight ?? 4);
        const inFrac = Math.max(0, 1 - outFrac);
        const weightPerToken = inFrac * ((1 - cacheFrac) + wC * cacheFrac) + wO * outFrac;

        if (ch.isFree || modelMult === 0) {
          return {
            available: true,
            isFree: true,
            tokensPerCredit: Infinity,
            creditsPer1MTokens: 0,
            creditsPer1KTokens: 0,
            pricePer1KCredits: 0,
            rmbPer1MTokens: 0,
            basisLabel: modelMult === 0 ? '免费模型 (0x)' : '免费通道',
          };
        }

        if (basis === 'gateway') {
          const mult = modelMult != null && modelMult > 0 ? modelMult : (ch.dominantModelMultiplier ?? 1);
          const gatewayTpc = 1000 / Math.max(1e-6, weightPerToken * mult);
          const cp1m = 1_000_000 / gatewayTpc;
          return {
            available: true,
            isFree: false,
            tokensPerCredit: gatewayTpc,
            creditsPer1MTokens: cp1m,
            creditsPer1KTokens: 1_000 / gatewayTpc,
            pricePer1KCredits: price1K,
            rmbPer1MTokens: price1K != null ? (cp1m / 1000) * price1K : null,
            basisLabel: '网关理论倍率',
          };
        }

        if (!base) {
          return { available: false, isFree: false, tokensPerCredit: null, creditsPer1MTokens: null, pricePer1KCredits: price1K, rmbPer1MTokens: null };
        }

        let tpc = base.tokensPerCredit;
        if (basis === 'weighted' && base.weightedTokensPerCredit > 0 && ch.billingKind !== 'token_1to1') {
          tpc = base.weightedTokensPerCredit / Math.max(1e-6, weightPerToken);
        }
        tpc = tpc / Math.max(1e-6, modelScale);
        const cp1m = 1_000_000 / tpc;

        return {
          available: true,
          isFree: false,
          tokensPerCredit: tpc,
          creditsPer1MTokens: cp1m,
          creditsPer1KTokens: 1_000 / tpc,
          pricePer1KCredits: price1K,
          rmbPer1MTokens: price1K != null ? (cp1m / 1000) * price1K : null,
          sourceKind: base.sourceKind,
          basisLabel: ch.billingKind === 'token_1to1' ? '1:1 协议直扣' : (basis === 'weighted' ? '实测+缓存加权' : '实测均比'),
        };
      }

      // Compute primary workload for Mode 1 & Mode 2
      const activeWorkload = computed(() => {
        if (calcMode.value === 'tokens-to-credits') {
          const inp = Math.max(0, Number(inputAmount.value || 0)) * Number(inputUnit.value || 1);
          const outp = Math.max(0, Number(outputAmount.value || 0)) * Number(outputUnit.value || 1);
          const tot = inp + outp;
          const cacheFrac = Math.min(0.999, Math.max(0, Number(mode2CachePct.value || 0) / 100));
          const outFrac = tot > 0 ? outp / tot : 0;
          return { totalTokens: tot, inputTokens: inp, cachedTokens: inp * cacheFrac, uncachedTokens: inp * (1 - cacheFrac), outputTokens: outp, cacheFrac, outFrac };
        }
        const cacheFrac = Math.min(0.999, Math.max(0, Number(cachePct.value || 0) / 100));
        const outFrac = Math.min(0.9, Math.max(0.005, Number(outPct.value || 0) / 100));
        return { totalTokens: 0, cacheFrac, outFrac };
      });

      const selectedCalculation = computed(() => {
        const ch = selectedChannel.value;
        if (!ch) return null;
        const mScale = getModelScaleForChannel(ch, selectedModelObj.value);
        const mMult = selectedModelObj.value?.creditMultiplier ?? null;
        const wk = activeWorkload.value;
        const m = computeChannelMetricsForWorkload(ch, {
          cacheFrac: wk.cacheFrac,
          outFrac: wk.outFrac,
          basis: pricingBasis.value,
          modelScale: mScale,
          modelMult: mMult,
        });
        if (!m.available) {
          return { channel: ch, available: false, mScale };
        }
        if (calcMode.value === 'credits-to-tokens') {
          const cr = Math.max(0, Number(creditsInput.value || 0));
          const estTokens = m.isFree ? Infinity : cr * m.tokensPerCredit;
          const outTok = Number.isFinite(estTokens) ? estTokens * wk.outFrac : Infinity;
          const inTok = Number.isFinite(estTokens) ? estTokens - outTok : Infinity;
          const cachedTok = Number.isFinite(inTok) ? inTok * wk.cacheFrac : Infinity;
          const uncachedTok = Number.isFinite(inTok) ? inTok - cachedTok : Infinity;
          const estRounds = Number.isFinite(estTokens) && reqTokensSize.value > 0 ? estTokens / reqTokensSize.value : null;
          const estRmbCost = m.isFree ? 0 : (m.pricePer1KCredits != null ? (cr / 1000) * m.pricePer1KCredits : null);
          return {
            channel: ch,
            available: true,
            isFree: m.isFree,
            tokensPerCredit: m.tokensPerCredit,
            creditsPer1MTokens: m.creditsPer1MTokens,
            creditsPer1KTokens: m.creditsPer1KTokens,
            pricePer1KCredits: m.pricePer1KCredits,
            rmbPer1MTokens: m.rmbPer1MTokens,
            estRmbCost,
            estTokens,
            uncachedTok,
            cachedTok,
            outTok,
            estRounds,
            mScale,
            basisLabel: m.basisLabel,
          };
        }
        // Mode 2: tokens -> credits
        const tot = wk.totalTokens;
        let neededCredits = 0;
        if (!m.isFree && tot > 0) {
          if (pricingBasis.value === 'weighted' && ch.billingKind !== 'token_1to1') {
            const base = getEffectiveBaseline(ch);
            const wC = Number(ch.cacheWeight ?? 0.1);
            const wO = Number(ch.outputWeight ?? 4);
            const weightedTok = wk.uncachedTokens + wC * wk.cachedTokens + wO * wk.outputTokens;
            if (base && base.weightedTokensPerCredit > 0) {
              neededCredits = (weightedTok / base.weightedTokensPerCredit) * mScale;
            }
          } else if (pricingBasis.value === 'gateway') {
            const weightedTok = wk.uncachedTokens + 0.1 * wk.cachedTokens + 4 * wk.outputTokens;
            const mult = selectedModelObj.value?.creditMultiplier ?? (ch.dominantModelMultiplier ?? 1);
            neededCredits = (weightedTok / 1000) * Math.max(0, mult);
          } else {
            neededCredits = tot / m.tokensPerCredit;
          }
        }
        const affordableCalls = (!m.isFree && neededCredits > 0 && ch.remainCredits != null)
          ? Math.floor(Number(ch.remainCredits) / neededCredits)
          : null;
        const estRmbCost = m.isFree ? 0 : (m.pricePer1KCredits != null ? (neededCredits / 1000) * m.pricePer1KCredits : null);
        return {
          channel: ch,
          available: true,
          isFree: m.isFree,
          tokensPerCredit: m.tokensPerCredit,
          creditsPer1MTokens: m.creditsPer1MTokens,
          creditsPer1KTokens: m.creditsPer1KTokens,
          pricePer1KCredits: m.pricePer1KCredits,
          rmbPer1MTokens: m.rmbPer1MTokens,
          estRmbCost,
          neededCredits,
          affordableCalls,
          mScale,
          basisLabel: m.basisLabel,
        };
      });

      // Cross-client live comparison list
      const crossClientComparison = computed(() => {
        const wk = activeWorkload.value;
        const rows = [];
        for (const ch of mergedChannels.value) {
          const m = computeChannelMetricsForWorkload(ch, {
            cacheFrac: wk.cacheFrac,
            outFrac: wk.outFrac,
            basis: pricingBasis.value,
            modelScale: 1,
          });
          if (!m.available) continue;
          const cr = Math.max(0, Number(creditsInput.value || 0));
          const estTokens = m.isFree ? Infinity : cr * m.tokensPerCredit;
          const neededCredits = m.isFree ? 0 : (wk.totalTokens / Math.max(1e-9, m.tokensPerCredit));
          rows.push({
            channel: ch,
            ...m,
            estTokens,
            neededCredits,
          });
        }
        rows.sort((a, b) => {
          if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
          return (b.tokensPerCredit || 0) - (a.tokensPerCredit || 0);
        });
        const maxFiniteTpc = Math.max(1, ...rows.filter((r) => !r.isFree && Number.isFinite(r.tokensPerCredit)).map((r) => r.tokensPerCredit));
        const maxFiniteCost = Math.max(0.0001, ...rows.filter((r) => !r.isFree && Number.isFinite(r.neededCredits)).map((r) => r.neededCredits));
        return rows.map((r) => ({ ...r, maxFiniteTpc, maxFiniteCost }));
      });

      // NEW ZONE: Same-Model Cross-Channel Cost Radar
      const radarMatches = computed(() => {
        const wk = activeWorkload.value;
        const fam = MODEL_FAMILIES.find((f) => f.id === radarFamily.value);
        const q = radarSearch.value.trim().toLowerCase();
        const rows = [];

        for (const ch of mergedChannels.value) {
          if (radarOnlyEnabled.value && Number(ch.enabledAccountCount || 0) <= 0 && ch.channelId !== 'opencode') continue;
          const models = Array.isArray(ch.models) ? ch.models : [];
          for (const m of models) {
            if (m.enabled === false) continue;
            const hay = `${m.modelId || ''} ${m.displayName || ''} ${ch.name || ''} ${ch.channelId || ''}`;
            if (fam?.match && !fam.match.test(hay)) continue;
            if (q && !hay.toLowerCase().includes(q)) continue;
            const scale = getModelScaleForChannel(ch, m);
            const metrics = computeChannelMetricsForWorkload(ch, {
              cacheFrac: wk.cacheFrac,
              outFrac: wk.outFrac,
              basis: pricingBasis.value,
              modelScale: scale,
              modelMult: m.creditMultiplier ?? null,
            });
            const estPoolTokens = metrics.isFree
              ? Infinity
              : (metrics.available && metrics.tokensPerCredit != null && ch.remainCredits != null && Number(ch.remainCredits) > 0)
                ? Number(ch.remainCredits) * metrics.tokensPerCredit
                : null;
            rows.push({
              key: `${ch.channelId}::${m.modelId}`,
              channel: ch,
              model: m,
              ...metrics,
              estPoolTokens,
              enabledAccounts: Number(ch.enabledAccountCount || 0),
            });
          }
        }

        if (radarSort.value === 'pool') {
          rows.sort((a, b) => {
            if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
            const pa = a.estPoolTokens != null && Number.isFinite(a.estPoolTokens) ? a.estPoolTokens : -1;
            const pb = b.estPoolTokens != null && Number.isFinite(b.estPoolTokens) ? b.estPoolTokens : -1;
            if (pb !== pa) return pb - pa;
            return (b.enabledAccounts || 0) - (a.enabledAccounts || 0);
          });
        } else if (radarSort.value === 'credits') {
          rows.sort((a, b) => {
            if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
            const ca = a.available && a.creditsPer1MTokens != null ? a.creditsPer1MTokens : 1e15;
            const cb = b.available && b.creditsPer1MTokens != null ? b.creditsPer1MTokens : 1e15;
            if (ca !== cb) return ca - cb;
            return (b.enabledAccounts || 0) - (a.enabledAccounts || 0);
          });
        } else {
          // 'best': free first, then priced ¥/1M asc, then available creditsPer1MTokens asc
          rows.sort((a, b) => {
            if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
            const ra = a.rmbPer1MTokens != null ? a.rmbPer1MTokens : 1e12;
            const rb = b.rmbPer1MTokens != null ? b.rmbPer1MTokens : 1e12;
            if (ra !== rb) return ra - rb;
            const ca = a.available && a.creditsPer1MTokens != null ? a.creditsPer1MTokens : 1e15;
            const cb = b.available && b.creditsPer1MTokens != null ? b.creditsPer1MTokens : 1e15;
            if (ca !== cb) return ca - cb;
            return (b.enabledAccounts || 0) - (a.enabledAccounts || 0);
          });
        }

        return rows;
      });

      // Calibrator live math
      const calComputed = computed(() => {
        const targetCh = mergedChannels.value.find((c) => c.channelId === calTargetChannelId.value);
        const priceVal = calPricePer1K.value !== '' && Number.isFinite(Number(calPricePer1K.value)) && Number(calPricePer1K.value) >= 0
          ? Number(calPricePer1K.value)
          : null;
        if (calInputMode.value === 'price-only') {
          const existingBase = getEffectiveBaseline(targetCh);
          const cp1m = existingBase?.creditsPer1MTokens ?? null;
          return {
            valid: priceVal != null,
            priceOnly: true,
            pricePer1KCredits: priceVal,
            rmbPer1MTokens: priceVal != null && cp1m != null ? (cp1m / 1000) * priceVal : null,
            tokensPerCredit: existingBase?.tokensPerCredit ?? null,
            creditsPer1MTokens: cp1m,
          };
        }
        const deducted = calInputMode.value === 'diff'
          ? (Number(calBeforeCredits.value || 0) - Number(calAfterCredits.value || 0)) + Number(calRewardCredits.value || 0)
          : Number(calDirectCredits.value || 0);
        const inp = Math.max(0, Number(calInTokens.value || 0));
        const cFrac = Math.min(0.999, Math.max(0, Number(calCachePct.value || 0) / 100));
        const cached = inp * cFrac;
        const uncached = inp - cached;
        const outp = Math.max(0, Number(calOutTokens.value || 0));
        const tot = inp + outp;
        const wC = Number(targetCh?.cacheWeight ?? 0.1);
        const wO = Number(targetCh?.outputWeight ?? 4);
        const weightedTok = uncached + wC * cached + wO * outp;

        if (!(deducted > 0) || !(tot > 0)) {
          return { valid: false, deducted, totalTokens: tot, pricePer1KCredits: priceVal };
        }
        const cp1m = (deducted / tot) * 1_000_000;
        return {
          valid: true,
          priceOnly: false,
          deducted,
          totalTokens: tot,
          weightedTokens: weightedTok,
          tokensPerCredit: tot / deducted,
          weightedTokensPerCredit: weightedTok / deducted,
          creditsPer1MTokens: cp1m,
          creditsPer1KTokens: (deducted / tot) * 1_000,
          pricePer1KCredits: priceVal,
          rmbPer1MTokens: priceVal != null ? (cp1m / 1000) * priceVal : null,
        };
      });

      async function saveCalibration() {
        const res = calComputed.value;
        if (!res.valid) {
          emit('notify', calInputMode.value === 'price-only' ? '请输入有效的单价（¥ / 1,000 积分，可为 0）' : '请填写有效的实扣积分与 Token 数量（需大于 0）', 'warn');
          return;
        }
        const cid = calTargetChannelId.value;
        const payload = res.priceOnly
          ? {
              pricePer1KCredits: res.pricePer1KCredits,
              note: calNote.value.trim(),
            }
          : {
              tokensPerCredit: Math.round(res.tokensPerCredit * 10) / 10,
              weightedTokensPerCredit: Math.round(res.weightedTokensPerCredit * 10) / 10,
              pricePer1KCredits: res.pricePer1KCredits,
              note: calNote.value.trim() || `手动校准 ${fmtCompactTok(res.totalTokens)} Tok / ${fmtExactNum(res.deducted)} 积分`,
            };
        savingOverride.value = true;
        try {
          const resp = await api(`/api/global/credit-token-ratios/overrides/${encodeURIComponent(cid)}`, {
            method: 'PUT',
            body: JSON.stringify(payload),
          });
          if (resp?.overrides) {
            overrides.value = { ...resp.overrides };
          } else {
            overrides.value = { ...overrides.value, [cid]: { ...overrides.value[cid], ...payload, updatedAt: Date.now() } };
          }
          saveLocalOverrides(overrides.value);
          selectedChannelId.value = cid;
          emit('notify', res.priceOnly
            ? `已保存 [${cid}] 单价：${fmtRmb(res.pricePer1KCredits)} / 千积分（云端持久化）`
            : `已保存 [${cid}] 校准比例：1 积分 ≈ ${fmtExactNum(res.tokensPerCredit, 1)} Tokens（云端持久化）`);
          emit('refresh');
        } catch (err) {
          // Graceful local fallback if server call fails
          overrides.value = { ...overrides.value, [cid]: { ...overrides.value[cid], ...payload, updatedAt: Date.now() } };
          saveLocalOverrides(overrides.value);
          emit('notify', `已本地保存校准（云端同步失败：${err?.message || '网络异常'}）`, 'warn');
        } finally {
          savingOverride.value = false;
        }
      }

      async function clearCalibration(cid) {
        if (!overrides.value[cid]) return;
        if (!cphConfirmDanger(`确定清除 [${cid}] 的手动校准比例与单价配置吗？清除后恢复系统默认/实测口径。`)) return;
        savingOverride.value = true;
        try {
          const resp = await api(`/api/global/credit-token-ratios/overrides/${encodeURIComponent(cid)}`, {
            method: 'DELETE',
          });
          if (resp?.overrides) {
            overrides.value = { ...resp.overrides };
          } else {
            const next = { ...overrides.value };
            delete next[cid];
            overrides.value = next;
          }
          saveLocalOverrides(overrides.value);
          if (calTargetChannelId.value === cid) {
            calPricePer1K.value = '';
            calNote.value = '';
          }
          emit('notify', `已清除 [${cid}] 的手动校准与单价配置，恢复系统默认/实测`);
          emit('refresh');
        } catch (err) {
          emit('notify', err?.message || '清除校准失败', 'error');
        } finally {
          savingOverride.value = false;
        }
      }

      function applySampleToCalibrator(sample, cid) {
        calcMode.value = 'calibrate';
        calTargetChannelId.value = cid || selectedChannelId.value;
        calInputMode.value = 'direct';
        calDirectCredits.value = sample.actualCredits;
        calInTokens.value = sample.inputTokens;
        calCachePct.value = Math.round((sample.cacheHitRate || 0) * 1000) / 10;
        calOutTokens.value = sample.outputTokens;
        calNote.value = `来自 ${sample.accountName} 区间样本`;
      }

      function openPriceEditor(cid) {
        calTargetChannelId.value = cid;
        calInputMode.value = 'price-only';
        calcMode.value = 'calibrate';
      }

      // Matrix table rows
      const matrixRows = computed(() => {
        const q = matrixSearch.value.trim().toLowerCase();
        let arr = mergedChannels.value.map((ch) => {
          const base = getEffectiveBaseline(ch);
          const ov = getChannelOverride(ch.channelId) || ch.override;
          const hasOverride = Boolean(ov && (Number(ov.tokensPerCredit) > 0 || ov.pricePer1KCredits != null));
          const st = statusMeta(ch, ov);
          const tpc = base ? base.tokensPerCredit : null;
          const cp1m = base ? base.creditsPer1MTokens : null;
          const price1K = getChannelPricePer1K(ch);
          const rmb1M = base ? base.rmbPer1MTokens : null;
          const poolTokens = (!ch.isFree && tpc != null && Number.isFinite(tpc) && ch.remainCredits != null)
            ? Number(ch.remainCredits) * tpc
            : null;
          const dailyRewardCredits = Number(ch.rewardStats?.dailyAvgActive || 0);
          const dailyRewardTokens = (!ch.isFree && tpc != null && Number.isFinite(tpc) && dailyRewardCredits > 0)
            ? dailyRewardCredits * tpc
            : null;
          const mults = (ch.models || [])
            .map((m) => m.creditMultiplier)
            .filter((v) => v != null && Number.isFinite(v) && v > 0);
          const multRange = mults.length
            ? (Math.min(...mults) === Math.max(...mults)
                ? `${Math.min(...mults)}x`
                : `${Math.min(...mults)}x ~ ${Math.max(...mults)}x`)
            : (ch.isFree ? '免费' : ch.billingKind === 'token_1to1' ? '1:1' : '—');
          return { ch, base, ov, hasOverride, st, tpc, cp1m, price1K, rmb1M, poolTokens, dailyRewardCredits, dailyRewardTokens, multRange };
        });

        if (q) {
          arr = arr.filter((r) => String(r.ch.name || '').toLowerCase().includes(q) || String(r.ch.channelId || '').toLowerCase().includes(q));
        }
        if (matrixFilter.value === 'known') {
          arr = arr.filter((r) => r.base != null);
        } else if (matrixFilter.value === 'active') {
          arr = arr.filter((r) => (r.ch.enabledAccountCount || 0) > 0 || (r.ch.logs?.requests || 0) > 0);
        } else if (matrixFilter.value === 'priced') {
          arr = arr.filter((r) => r.ch.isFree || r.price1K != null);
        }

        if (matrixSort.value === 'rmb-asc') {
          arr.sort((a, b) => {
            const ra = a.rmb1M != null ? a.rmb1M : 1e12;
            const rb = b.rmb1M != null ? b.rmb1M : 1e12;
            if (ra !== rb) return ra - rb;
            return (b.tpc ?? -1) - (a.tpc ?? -1);
          });
        } else if (matrixSort.value === 'tokens-desc') {
          arr.sort((a, b) => (b.ch.logs?.totalTokens || 0) - (a.ch.logs?.totalTokens || 0));
        } else if (matrixSort.value === 'pool-desc') {
          arr.sort((a, b) => Number(b.poolTokens ?? -1) - Number(a.poolTokens ?? -1));
        } else if (matrixSort.value === 'remain-desc') {
          arr.sort((a, b) => Number(b.ch.remainCredits ?? -1) - Number(a.ch.remainCredits ?? -1));
        } else {
          arr.sort((a, b) => {
            if (a.ch.isFree !== b.ch.isFree) return a.ch.isFree ? 1 : -1;
            const va = a.tpc ?? -1;
            const vb = b.tpc ?? -1;
            if (vb !== va) return vb - va;
            return (b.ch.enabledAccountCount || 0) - (a.ch.enabledAccountCount || 0);
          });
        }
        return arr;
      });

      // Summary KPIs
      const kpiSummary = computed(() => {
        const list = mergedChannels.value;
        const measured = list.filter((c) => c.ratioStatus === 'verified' || c.ratioStatus === 'rule_exact' || Boolean(overrides.value[c.channelId]?.tokensPerCredit) || Boolean(c.override?.tokensPerCredit));
        const highConfCount = list.filter((c) => c.confidence === 'high' || c.confidence === 'medium' || c.confidence === 'exact').length;
        const overrideCount = Object.values(overrides.value).filter((v) => v && (Number(v.tokensPerCredit) > 0 || v.pricePer1KCredits != null)).length;
        const paidWithTpc = list
          .map((c) => ({ ch: c, base: getEffectiveBaseline(c) }))
          .filter((x) => x.base && !x.base.isFree && Number.isFinite(x.base.tokensPerCredit));
        const reliablePaid = paidWithTpc.filter((x) => x.ch.confidence !== 'low' || x.base.sourceKind === 'override');
        const topYieldPool = (reliablePaid.length ? reliablePaid : paidWithTpc).sort((a, b) => b.base.tokensPerCredit - a.base.tokensPerCredit);
        const topYield = topYieldPool[0] || null;

        let totalPoolEstTokens = 0;
        let poolCoveredCount = 0;
        let dailyRewardTotalTokens = 0;
        let dailyRewardTotalCredits = 0;
        for (const x of paidWithTpc) {
          if (x.ch.remainCredits != null && Number(x.ch.remainCredits) > 0) {
            totalPoolEstTokens += Number(x.ch.remainCredits) * x.base.tokensPerCredit;
            poolCoveredCount++;
          }
          const drc = Number(x.ch.rewardStats?.dailyAvgActive || 0);
          if (drc > 0) {
            dailyRewardTotalCredits += drc;
            dailyRewardTotalTokens += drc * x.base.tokensPerCredit;
          }
        }
        const curCh = selectedChannel.value;
        const curBase = getEffectiveBaseline(curCh);
        return {
          totalCount: list.length,
          measuredCount: measured.length,
          highConfCount,
          overrideCount,
          topYield,
          totalPoolEstTokens,
          poolCoveredCount,
          dailyRewardTotalTokens,
          dailyRewardTotalCredits,
          curCh,
          curBase,
        };
      });

      // Audit samples (selected channel or all channels)
      const auditSamples = computed(() => {
        if (sampleScope.value === 'selected') {
          const cur = selectedChannel.value;
          if (cur && Array.isArray(cur.samples) && cur.samples.length) {
            return cur.samples.map((s) => ({ ...s, channelId: cur.channelId, channelName: cur.name }));
          }
        }
        const all = [];
        for (const ch of mergedChannels.value) {
          for (const s of (ch.samples || [])) {
            all.push({ ...s, channelId: ch.channelId, channelName: ch.name });
          }
        }
        return all.sort((a, b) => b.endAt - a.endAt).slice(0, 30);
      });

      function fillCurrentRemain() {
        const rem = selectedChannel.value?.remainCredits;
        if (rem != null && Number(rem) > 0) {
          creditsInput.value = Math.round(Number(rem) * 100) / 100;
        } else {
          emit('notify', '当前客户端暂无已同步的剩余积分', 'warn');
        }
      }

      function applyPreset(p) {
        cachePct.value = p.cachePct;
        outPct.value = p.outPct;
        reqTokensSize.value = p.reqTokens;
        mode2CachePct.value = p.cachePct;
      }

      function pickRadarToCalculator(row) {
        selectedChannelId.value = row.channel.channelId;
        selectedModelId.value = row.model.modelId;
        if (calcMode.value === 'calibrate') calcMode.value = 'credits-to-tokens';
        emit('notify', `已带入计算器：${row.channel.name} · ${row.model.modelId}`);
      }

      return () => {
        if (loadingRatios.value && mergedChannels.value.length === 0) {
          return cphSkeleton(h, '正在加载各客户端积分/Token 实测比例…', 6);
        }
        const kpi = kpiSummary.value;
        const sel = selectedChannel.value;
        const selCalc = selectedCalculation.value;
        const wk = activeWorkload.value;
        const cal = calComputed.value;

        return h('div', { class: 'cph-ratio-root' }, [
          // ─── ZONE 1: KPI STRIP ───
          h('div', { class: 'cph-cr-kpi-grid cph-ratio-kpis' }, [
            h('div', { class: 'cph-cr-kpi', style: { '--cr-accent': '#4F46E5' } }, [
              h('div', { class: 'cph-cr-kpi-head' }, [
                h('span', null, '已标定 / 实测客户端'),
                kpi.overrideCount > 0 ? h('span', { class: 'pill purple' }, `${kpi.overrideCount} 项云端校准`) : null,
              ]),
              h('div', { class: 'cph-cr-kpi-val tabular' }, `${kpi.measuredCount} / ${kpi.totalCount}`),
              h('div', { class: 'cph-cr-kpi-sub' }, `高/中置信及精确规则 ${kpi.highConfCount} 个 · 校准与单价云端持久化`),
            ]),
            h('div', { class: 'cph-cr-kpi', style: { '--cr-accent': '#059669' } }, [
              h('div', { class: 'cph-cr-kpi-head' }, [
                h('span', null, '最高 1 积分含金量'),
                kpi.topYield?.ch?.confidence ? h('span', { class: 'pill green' }, kpi.topYield.ch.confidence === 'high' ? '高置信' : kpi.topYield.ch.confidence === 'exact' ? '精确' : '实测') : null,
              ]),
              h('div', { class: 'cph-cr-kpi-val tabular text-emerald' },
                kpi.topYield ? `${fmtCompactTok(kpi.topYield.base.tokensPerCredit)} Tok/分` : '—'
              ),
              h('div', { class: 'cph-cr-kpi-sub tabular' },
                kpi.topYield
                  ? `${kpi.topYield.ch.name} · 1M ≈ ${fmtExactNum(kpi.topYield.base.creditsPer1MTokens)} 积分` +
                    (kpi.topYield.base.rmbPer1MTokens != null ? ` (${fmtRmb(kpi.topYield.base.rmbPer1MTokens)}/1M)` : '')
                  : '暂无实测样本'
              ),
            ]),
            h('div', { class: 'cph-cr-kpi', style: { '--cr-accent': '#2563EB' } }, [
              h('div', { class: 'cph-cr-kpi-head' }, [
                h('span', { style: { overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' } }, `测算：${kpi.curCh?.name || '—'}`),
                selCalc?.available && selCalc.basisLabel
                  ? h('span', { class: 'pill blue', style: { 'font-size': '10px', padding: '1px 6px' } }, selCalc.basisLabel)
                  : null,
              ]),
              h('div', { class: 'cph-cr-kpi-val tabular text-accent' },
                selCalc?.available
                  ? (selCalc.isFree ? '免费通道' : `1 分 ≈ ${fmtCompactTok(selCalc.tokensPerCredit)}`)
                  : (kpi.curBase
                    ? (kpi.curBase.isFree ? '免费通道' : `1 分 ≈ ${fmtCompactTok(kpi.curBase.tokensPerCredit)}`)
                    : '待校准')
              ),
              h('div', { class: 'cph-cr-kpi-sub tabular' },
                selCalc?.available && !selCalc.isFree
                  ? `1M ≈ ${fmtExactNum(selCalc.creditsPer1MTokens)} ${kpi.curCh?.billingUnit || '积分'}` +
                    (selCalc.rmbPer1MTokens != null ? ` · ${fmtRmb(selCalc.rmbPer1MTokens)}/1M` : '')
                  : (kpi.curCh?.note?.slice(0, 34) || '请在下方选择或校准')
              ),
            ]),
            h('div', { class: 'cph-cr-kpi', style: { '--cr-accent': '#D97706' } }, [
              h('div', { class: 'cph-cr-kpi-head' }, [
                h('span', null, '全站可跑总 Token & 回血'),
                kpi.dailyRewardTotalCredits > 0 ? h('span', { class: 'cph-ratio-checkin-pill' }, `日均签到 +${fmtExactNum(kpi.dailyRewardTotalCredits, 0)}分`) : null,
              ]),
              h('div', { class: 'cph-cr-kpi-val tabular' }, fmtCompactTok(kpi.totalPoolEstTokens)),
              h('div', { class: 'cph-cr-kpi-sub tabular' },
                kpi.dailyRewardTotalTokens > 0
                  ? `${kpi.poolCoveredCount} 个已知端余量 · 签到日均白嫖 ≈ +${fmtCompactTok(kpi.dailyRewardTotalTokens)} Tok`
                  : `汇总 ${kpi.poolCoveredCount} 个已知比例付费端当前余量`
              ),
            ]),
          ]),

          // ─── ZONE 2: INTERACTIVE CALCULATOR + LIVE MULTI-CLIENT COMPARISON ───
          h('section', { class: 'panel cph-ratio-calc-panel', style: { 'margin-bottom': '0' } }, [
            h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '10px' } }, [
              h('div', null, [
                h('div', { class: 'panel-title' }, '积分 ⇄ Token 双向换算器、单价成本与实测校准'),
                h('div', { class: 'panel-subtitle' }, '支持按缓存命中率/输出占比/模型倍率实时换算，并支持为渠道配置「¥ / 千积分」成本单价（云端保存）'),
              ]),
              h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                h('div', { class: 'segmented' }, [
                  h('button', {
                    type: 'button',
                    class: wt(['seg-btn', { active: calcMode.value === 'credits-to-tokens' }]),
                    onClick: () => { calcMode.value = 'credits-to-tokens'; },
                  }, '积分 → 可跑 Token'),
                  h('button', {
                    type: 'button',
                    class: wt(['seg-btn', { active: calcMode.value === 'tokens-to-credits' }]),
                    onClick: () => { calcMode.value = 'tokens-to-credits'; },
                  }, 'Token → 耗积分'),
                  h('button', {
                    type: 'button',
                    class: wt(['seg-btn', { active: calcMode.value === 'calibrate' }]),
                    onClick: () => { calcMode.value = 'calibrate'; },
                  }, '校准 & 设单价'),
                ]),
                h('button', {
                  type: 'button',
                  class: 'btn sm',
                  disabled: loadingRatios.value,
                  onClick: () => refreshRatios(false),
                }, [
                  h(Icon, { name: 'refresh', size: 13 }),
                  loadingRatios.value ? ' 刷新中...' : ' 重新采样',
                ]),
              ]),
            ]),

            h('div', { class: 'cph-ratio-split' }, [
              // LEFT: CONTROLS
              h('div', { class: 'cph-ratio-inputs' }, [
                calcMode.value !== 'calibrate'
                  ? h('div', { class: 'cph-ratio-form-stack' }, [
                      h('div', { class: 'cph-ratio-field-grid' }, [
                        h('div', { class: 'cph-ratio-field' }, [
                          h('label', { class: 'cph-ratio-lbl' }, '主测算客户端'),
                          h('select', {
                            class: 'select',
                            value: selectedChannelId.value,
                            onChange: (ev) => { selectedChannelId.value = ev.target.value; },
                          }, mergedChannels.value.map((ch) =>
                            h('option', { key: ch.channelId, value: ch.channelId },
                              `${ch.name}${ch.remainCredits != null ? ` (余 ${fmtExactNum(ch.remainCredits, 1)})` : ''}`
                            )
                          )),
                        ]),
                        h('div', { class: 'cph-ratio-field' }, [
                          h('label', { class: 'cph-ratio-lbl' }, '模型倍率档位 (按倍率缩放)'),
                          h('select', {
                            class: 'select',
                            value: selectedModelId.value,
                            onChange: (ev) => { selectedModelId.value = ev.target.value; },
                          }, [
                            h('option', { value: '' },
                              sel?.dominantModelId
                                ? `实测主跑基准 (${sel.dominantModelId} · ${sel.dominantModelMultiplier ?? 1}x)`
                                : '默认平均/实测基准 (1.0x)'
                            ),
                            ...selectedChannelModels.value.map((m) =>
                              h('option', { key: m.modelId, value: m.modelId },
                                `${m.displayName || m.modelId}${m.creditsTag ? ` [${m.creditsTag}]` : ''}`
                              )
                            ),
                          ]),
                        ]),
                      ]),

                      calcMode.value === 'credits-to-tokens'
                        ? h('div', { class: 'cph-ratio-field' }, [
                            h('div', { class: 'cph-ratio-lbl-row' }, [
                              h('label', { class: 'cph-ratio-lbl' }, `持有积分数量 (${sel?.billingUnit || '积分'})`),
                              h('div', { class: 'row', style: { gap: '4px', 'flex-wrap': 'wrap' } }, [
                                ...[100, 1000, 5000, 10000].map((v) =>
                                  h('button', {
                                    key: v,
                                    type: 'button',
                                    class: wt(['cph-ratio-chip', { active: Number(creditsInput.value) === v }]),
                                    onClick: () => { creditsInput.value = v; },
                                  }, fmtExactNum(v, 0))
                                ),
                                h('button', {
                                  type: 'button',
                                  class: 'cph-ratio-chip accent',
                                  onClick: fillCurrentRemain,
                                }, '填入当前余额'),
                              ]),
                            ]),
                            h('input', {
                              type: 'number',
                              min: '0',
                              step: 'any',
                              class: 'input mono',
                              value: creditsInput.value,
                              onInput: (ev) => { creditsInput.value = Number(ev.target.value); },
                            }),
                          ])
                        : h('div', { class: 'cph-ratio-field-grid' }, [
                            h('div', { class: 'cph-ratio-field' }, [
                              h('div', { class: 'cph-ratio-lbl-row' }, [
                                h('label', { class: 'cph-ratio-lbl' }, '输入 Input Tokens'),
                                h('div', { class: 'row', style: { gap: '4px' } }, [
                                  ...[
                                    { l: '100K', a: 100, u: 1000 },
                                    { l: '1M', a: 1, u: 1_000_000 },
                                    { l: '10M', a: 10, u: 1_000_000 },
                                    { l: '50M', a: 50, u: 1_000_000 },
                                  ].map((p) =>
                                    h('button', {
                                      key: p.l,
                                      type: 'button',
                                      class: wt(['cph-ratio-chip', { active: inputAmount.value === p.a && inputUnit.value === p.u }]),
                                      onClick: () => { inputAmount.value = p.a; inputUnit.value = p.u; },
                                    }, p.l)
                                  ),
                                ]),
                              ]),
                              h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'nowrap' } }, [
                                h('input', {
                                  type: 'number',
                                  min: '0',
                                  step: 'any',
                                  class: 'input mono',
                                  style: { flex: '1' },
                                  value: inputAmount.value,
                                  onInput: (ev) => { inputAmount.value = Number(ev.target.value); },
                                }),
                                h('select', {
                                  class: 'select',
                                  style: { width: '92px' },
                                  value: inputUnit.value,
                                  onChange: (ev) => { inputUnit.value = Number(ev.target.value); },
                                }, [
                                  h('option', { value: 1 }, 'Tokens'),
                                  h('option', { value: 1000 }, 'K (千)'),
                                  h('option', { value: 1_000_000 }, 'M (百万)'),
                                ]),
                              ]),
                            ]),
                            h('div', { class: 'cph-ratio-field' }, [
                              h('label', { class: 'cph-ratio-lbl' }, '输出 Output Tokens'),
                              h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'nowrap' } }, [
                                h('input', {
                                  type: 'number',
                                  min: '0',
                                  step: 'any',
                                  class: 'input mono',
                                  style: { flex: '1' },
                                  value: outputAmount.value,
                                  onInput: (ev) => { outputAmount.value = Number(ev.target.value); },
                                }),
                                h('select', {
                                  class: 'select',
                                  style: { width: '92px' },
                                  value: outputUnit.value,
                                  onChange: (ev) => { outputUnit.value = Number(ev.target.value); },
                                }, [
                                  h('option', { value: 1 }, 'Tokens'),
                                  h('option', { value: 1000 }, 'K (千)'),
                                  h('option', { value: 1_000_000 }, 'M (百万)'),
                                ]),
                              ]),
                            ]),
                          ]),

                      // Cache & Output sliders + Scene presets
                      h('div', { class: 'cph-ratio-sliders' }, [
                        h('div', { class: 'cph-ratio-lbl-row', style: { 'margin-bottom': '4px' } }, [
                          h('span', { class: 'cph-ratio-lbl' }, '快捷场景预设 (联动下方同模型比价)'),
                          h('div', { class: 'row', style: { gap: '4px', 'flex-wrap': 'wrap' } },
                            SCENE_PRESETS.map((p) =>
                              h('button', {
                                key: p.id,
                                type: 'button',
                                class: wt(['cph-ratio-chip', {
                                  active: (calcMode.value === 'credits-to-tokens' ? cachePct.value : mode2CachePct.value) === p.cachePct,
                                }]),
                                onClick: () => applyPreset(p),
                              }, p.label.split(' ')[0])
                            )
                          ),
                        ]),
                        h('div', { class: 'cph-ratio-field-grid' }, [
                          h('div', { class: 'cph-ratio-field' }, [
                            h('div', { class: 'cph-ratio-lbl-row' }, [
                              h('label', { class: 'cph-ratio-lbl' }, 'Prompt Cache 命中率'),
                              h('span', { class: 'mono', style: { 'font-weight': '700', color: 'var(--accent)' } },
                                `${calcMode.value === 'credits-to-tokens' ? cachePct.value : mode2CachePct.value}%`
                              ),
                            ]),
                            h('input', {
                              type: 'range',
                              min: '0',
                              max: '99',
                              step: '1',
                              style: { width: '100%' },
                              value: calcMode.value === 'credits-to-tokens' ? cachePct.value : mode2CachePct.value,
                              onInput: (ev) => {
                                const v = Number(ev.target.value);
                                if (calcMode.value === 'credits-to-tokens') cachePct.value = v;
                                else mode2CachePct.value = v;
                              },
                            }),
                          ]),
                          calcMode.value === 'credits-to-tokens'
                            ? h('div', { class: 'cph-ratio-field' }, [
                                h('div', { class: 'cph-ratio-lbl-row' }, [
                                  h('label', { class: 'cph-ratio-lbl' }, '输出 Output 占比'),
                                  h('span', { class: 'mono', style: { 'font-weight': '700' } }, `${outPct.value}%`),
                                ]),
                                h('input', {
                                  type: 'range',
                                  min: '1',
                                  max: '50',
                                  step: '1',
                                  style: { width: '100%' },
                                  value: outPct.value,
                                  onInput: (ev) => { outPct.value = Number(ev.target.value); },
                                }),
                              ])
                            : h('div', { class: 'cph-ratio-field' }, [
                                h('label', { class: 'cph-ratio-lbl' }, 'Token 构成拆分'),
                                h('div', { class: 'cph-ratio-static mono' },
                                  `新输入 ${fmtCompactTok(wk.uncachedTokens)} · 缓存 ${fmtCompactTok(wk.cachedTokens)} · 输出 ${fmtCompactTok(wk.outputTokens)}`
                                ),
                              ]),
                        ]),
                      ]),

                      // Pricing basis selector
                      h('div', { class: 'cph-ratio-basis-row' }, [
                        h('span', { class: 'cph-ratio-lbl' }, '换算口径：'),
                        h('div', { class: 'cph-seg-sm' }, [
                          h('button', {
                            type: 'button',
                            class: wt(['cph-seg-sm-btn', { active: pricingBasis.value === 'weighted' }]),
                            onClick: () => { pricingBasis.value = 'weighted'; },
                          }, '实测+缓存加权 (推荐)'),
                          h('button', {
                            type: 'button',
                            class: wt(['cph-seg-sm-btn', { active: pricingBasis.value === 'flat' }]),
                            onClick: () => { pricingBasis.value = 'flat'; },
                          }, '实测纯总均比'),
                          h('button', {
                            type: 'button',
                            class: wt(['cph-seg-sm-btn', { active: pricingBasis.value === 'gateway' }]),
                            onClick: () => { pricingBasis.value = 'gateway'; },
                          }, '网关理论倍率'),
                        ]),
                      ]),
                    ])
                  // MODE 3: CALIBRATOR & PRICE CONFIG FORM
                  : h('div', { class: 'cph-ratio-form-stack' }, [
                      h('div', { class: 'cph-ratio-field-grid' }, [
                        h('div', { class: 'cph-ratio-field' }, [
                          h('label', { class: 'cph-ratio-lbl' }, '目标渠道'),
                          h('select', {
                            class: 'select',
                            value: calTargetChannelId.value,
                            onChange: (ev) => { calTargetChannelId.value = ev.target.value; },
                          }, mergedChannels.value.filter((c) => !c.isFree).map((ch) =>
                            h('option', { key: ch.channelId, value: ch.channelId }, ch.name)
                          )),
                        ]),
                        h('div', { class: 'cph-ratio-field' }, [
                          h('label', { class: 'cph-ratio-lbl' }, '配置模式'),
                          h('div', { class: 'cph-seg-sm', style: { width: '100%' } }, [
                            h('button', {
                              type: 'button',
                              class: wt(['cph-seg-sm-btn', { active: calInputMode.value === 'diff' }]),
                              style: { flex: '1' },
                              onClick: () => { calInputMode.value = 'diff'; },
                            }, '余额差反推'),
                            h('button', {
                              type: 'button',
                              class: wt(['cph-seg-sm-btn', { active: calInputMode.value === 'direct' }]),
                              style: { flex: '1' },
                              onClick: () => { calInputMode.value = 'direct'; },
                            }, '填实扣积分'),
                            h('button', {
                              type: 'button',
                              class: wt(['cph-seg-sm-btn', { active: calInputMode.value === 'price-only' }]),
                              style: { flex: '1' },
                              onClick: () => { calInputMode.value = 'price-only'; },
                            }, '仅设 ¥ 单价'),
                          ]),
                        ]),
                      ]),
                      calInputMode.value === 'diff'
                        ? h('div', { class: 'cph-ratio-field-3' }, [
                            h('div', { class: 'cph-ratio-field' }, [
                              h('label', { class: 'cph-ratio-lbl' }, '消耗前余额'),
                              h('input', {
                                type: 'number', step: 'any', class: 'input mono',
                                value: calBeforeCredits.value,
                                onInput: (ev) => { calBeforeCredits.value = Number(ev.target.value); },
                              }),
                            ]),
                            h('div', { class: 'cph-ratio-field' }, [
                              h('label', { class: 'cph-ratio-lbl' }, '消耗后余额'),
                              h('input', {
                                type: 'number', step: 'any', class: 'input mono',
                                value: calAfterCredits.value,
                                onInput: (ev) => { calAfterCredits.value = Number(ev.target.value); },
                              }),
                            ]),
                            h('div', { class: 'cph-ratio-field' }, [
                              h('label', { class: 'cph-ratio-lbl' }, '期间签到入账(+)'),
                              h('input', {
                                type: 'number', step: 'any', class: 'input mono',
                                value: calRewardCredits.value,
                                onInput: (ev) => { calRewardCredits.value = Number(ev.target.value); },
                              }),
                            ]),
                          ])
                        : calInputMode.value === 'direct'
                          ? h('div', { class: 'cph-ratio-field' }, [
                              h('label', { class: 'cph-ratio-lbl' }, '期间实际扣除积分'),
                              h('input', {
                                type: 'number', min: '0', step: 'any', class: 'input mono',
                                value: calDirectCredits.value,
                                onInput: (ev) => { calDirectCredits.value = Number(ev.target.value); },
                              }),
                            ])
                          : null,
                      calInputMode.value !== 'price-only'
                        ? h('div', { class: 'cph-ratio-field-3' }, [
                            h('div', { class: 'cph-ratio-field' }, [
                              h('label', { class: 'cph-ratio-lbl' }, '输入 Input Tokens'),
                              h('input', {
                                type: 'number', min: '0', step: '1000', class: 'input mono',
                                value: calInTokens.value,
                                onInput: (ev) => { calInTokens.value = Number(ev.target.value); },
                              }),
                            ]),
                            h('div', { class: 'cph-ratio-field' }, [
                              h('label', { class: 'cph-ratio-lbl' }, '缓存命中率 (%)'),
                              h('input', {
                                type: 'number', min: '0', max: '99.9', step: '0.1', class: 'input mono',
                                value: calCachePct.value,
                                onInput: (ev) => { calCachePct.value = Number(ev.target.value); },
                              }),
                            ]),
                            h('div', { class: 'cph-ratio-field' }, [
                              h('label', { class: 'cph-ratio-lbl' }, '输出 Output Tokens'),
                              h('input', {
                                type: 'number', min: '0', step: '100', class: 'input mono',
                                value: calOutTokens.value,
                                onInput: (ev) => { calOutTokens.value = Number(ev.target.value); },
                              }),
                            ]),
                          ])
                        : null,
                      h('div', { class: 'cph-ratio-field-grid' }, [
                        h('div', { class: 'cph-ratio-field' }, [
                          h('div', { class: 'cph-ratio-lbl-row' }, [
                            h('label', { class: 'cph-ratio-lbl' }, '渠道单价 (¥ / 1,000 积分)'),
                            h('div', { class: 'row', style: { gap: '3px' } }, [
                              ...[0, 0.5, 1, 2, 5].map((p) =>
                                h('button', {
                                  key: p,
                                  type: 'button',
                                  class: wt(['cph-ratio-chip', { active: calPricePer1K.value === String(p) }]),
                                  onClick: () => { calPricePer1K.value = String(p); },
                                }, p === 0 ? '¥0白嫖' : `¥${p}`)
                              ),
                            ]),
                          ]),
                          h('input', {
                            type: 'number',
                            min: '0',
                            step: '0.01',
                            class: 'input mono',
                            placeholder: '留空=不计算人民币成本；0=免费号白嫖',
                            value: calPricePer1K.value,
                            onInput: (ev) => { calPricePer1K.value = ev.target.value; },
                          }),
                        ]),
                        h('div', { class: 'cph-ratio-field' }, [
                          h('label', { class: 'cph-ratio-lbl' }, '备注说明（可选）'),
                          h('input', {
                            type: 'text', class: 'input',
                            placeholder: '如：月卡折算 ¥1.2/千分 · GLM-5 实测',
                            value: calNote.value,
                            onInput: (ev) => { calNote.value = ev.target.value; },
                          }),
                        ]),
                      ]),
                      h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                        h('button', {
                          type: 'button',
                          class: 'btn primary sm',
                          disabled: !cal.valid || savingOverride.value,
                          onClick: saveCalibration,
                        }, [h(Icon, { name: 'check', size: 13 }), savingOverride.value ? ' 保存中...' : (calInputMode.value === 'price-only' ? ' 保存单价到服务器' : ' 保存校准到服务器')]),
                        overrides.value[calTargetChannelId.value]
                          ? h('button', {
                              type: 'button',
                              class: 'btn sm',
                              disabled: savingOverride.value,
                              onClick: () => clearCalibration(calTargetChannelId.value),
                            }, '清除校准 / 恢复系统默认')
                          : null,
                      ]),
                    ]),
              ]),

              // RIGHT: RESULT CARD + CROSS-CLIENT HORIZONTAL COMPARISON
              h('div', { class: 'cph-ratio-results' }, [
                calcMode.value === 'calibrate'
                  ? h('div', { class: 'cph-ratio-hero-box' }, [
                      h('div', { class: 'cph-ratio-hero-head' }, [
                        h('span', { class: 'pill purple' }, calInputMode.value === 'price-only' ? '¥ 成本单价预览' : '反推校准预览'),
                        h('span', { class: 'text-muted', style: { 'font-size': '12px' } },
                          `目标：${mergedChannels.value.find((c) => c.channelId === calTargetChannelId.value)?.name || calTargetChannelId.value}`
                        ),
                        h('span', { class: 'pill green' }, 'SQLite 云端持久化'),
                      ]),
                      cal.valid
                        ? cal.priceOnly
                          ? h('div', null, [
                              h('div', { class: 'cph-ratio-hero-num tabular' }, `${fmtRmb(cal.pricePer1KCredits)} / 1,000 积分`),
                              h('div', { class: 'cph-ratio-hero-sub tabular' },
                                cal.rmbPer1MTokens != null
                                  ? `按该端当前比例折合：${fmtRmb(cal.rmbPer1MTokens)} / 1M Tokens`
                                  : '保存后，结合实测或手动比例即可自动算出 ¥ / 1M Tokens 真实单价'
                              ),
                            ])
                          : h('div', null, [
                              h('div', { class: 'cph-ratio-hero-num tabular' }, `1 积分 ≈ ${fmtExactNum(cal.tokensPerCredit, 1)} Tokens`),
                              h('div', { class: 'cph-ratio-hero-sub tabular' },
                                `每 1M Tokens ≈ ${fmtExactNum(cal.creditsPer1MTokens, 2)} 积分` +
                                (cal.rmbPer1MTokens != null ? ` · 真实成本 ${fmtRmb(cal.rmbPer1MTokens)} / 1M` : '')
                              ),
                              h('div', { class: 'cph-ratio-hero-meta tabular' },
                                `实扣 ${fmtExactNum(cal.deducted, 2)} 积分 / 总计 ${fmtCompactTok(cal.totalTokens)} Tokens（加权比 ${fmtExactNum(cal.weightedTokensPerCredit, 1)}）`
                              ),
                            ])
                        : h('div', { class: 'text-muted', style: { padding: '14px 0', 'font-size': '13px' } },
                            calInputMode.value === 'price-only'
                              ? '请输入渠道采购单价（¥ / 1,000 积分，输入 0 代表免费/白嫖）'
                              : '请输入有效的余额差值或实扣积分与 Token 数'
                          ),
                    ])
                  : h('div', { class: 'cph-ratio-hero-box' }, [
                      h('div', { class: 'cph-ratio-hero-head' }, [
                        h('span', { class: 'pill blue' }, sel?.name || '—'),
                        selectedModelObj.value
                          ? h('span', { class: 'pill purple mono' }, `${selectedModelObj.value.displayName || selectedModelObj.value.modelId} (${selectedModelObj.value.creditsTag || '1x'})`)
                          : null,
                        selCalc?.basisLabel ? h('span', { class: 'pill slate' }, selCalc.basisLabel) : null,
                        selCalc?.rmbPer1MTokens != null
                          ? h('span', { class: 'cph-ratio-price-tag mono' }, `${fmtRmb(selCalc.rmbPer1MTokens)} / 1M`)
                          : null,
                      ]),
                      !selCalc?.available
                        ? h('div', { style: { padding: '12px 0' } }, [
                            h('div', { class: 'cph-ratio-hero-num', style: { 'font-size': '18px', color: 'var(--muted)' } }, '该客户端暂无实测比例数据'),
                            h('div', { class: 'text-muted', style: { 'font-size': '12px', 'margin-top': '6px' } },
                              '可切换至「网关理论倍率」估算，或点击「校准 & 设单价」录入一次实测样本。'
                            ),
                            h('button', {
                              type: 'button',
                              class: 'btn sm primary',
                              style: { 'margin-top': '10px' },
                              onClick: () => { calTargetChannelId.value = sel?.channelId || 'codearts'; calInputMode.value = 'diff'; calcMode.value = 'calibrate'; },
                            }, '立即去校准该端 →'),
                          ])
                        : calcMode.value === 'credits-to-tokens'
                          ? h('div', null, [
                              h('div', { class: 'cph-ratio-hero-num tabular' },
                                selCalc.isFree ? '∞ 免费额度（不扣积分）' : `≈ ${fmtCompactTok(selCalc.estTokens)} Tokens`
                              ),
                              h('div', { class: 'cph-ratio-hero-sub tabular' },
                                selCalc.isFree
                                  ? '当前通道属于每日免费/匿名免费模型，不消耗积分'
                                  : `${fmtExactNum(creditsInput.value)} ${sel?.billingUnit || '积分'} 可跑约 ${Math.round(selCalc.estTokens).toLocaleString('zh-CN')} Tokens` +
                                    (selCalc.estRmbCost != null ? ` · 折合 ${fmtRmb(selCalc.estRmbCost)}` : '')
                              ),
                              !selCalc.isFree
                                ? h('div', { class: 'cph-ratio-hero-meta tabular' },
                                    `1 积分 ≈ ${fmtExactNum(selCalc.tokensPerCredit, 1)} Tokens · 1M ≈ ${fmtExactNum(selCalc.creditsPer1MTokens, 2)} 积分` +
                                    (selCalc.estRounds != null ? ` · 约 ${fmtExactNum(selCalc.estRounds, 1)} 轮 (${fmtCompactTok(reqTokensSize.value)}/轮)` : '')
                                  )
                                : null,
                              !selCalc.isFree
                                ? h('div', { class: 'cph-ratio-breakdown tabular' }, [
                                    h('span', null, `新输入 ${fmtCompactTok(selCalc.uncachedTok)}`),
                                    h('span', null, `缓存 ${fmtCompactTok(selCalc.cachedTok)}`),
                                    h('span', null, `输出 ${fmtCompactTok(selCalc.outTok)}`),
                                  ])
                                : null,
                            ])
                          : h('div', null, [
                              h('div', { class: 'cph-ratio-hero-num tabular' },
                                selCalc.isFree
                                  ? '0 积分 (免费)'
                                  : `≈ ${fmtExactNum(selCalc.neededCredits, 2)} ${sel?.billingUnit || '积分'}` +
                                    (selCalc.estRmbCost != null ? ` (${fmtRmb(selCalc.estRmbCost)})` : '')
                              ),
                              h('div', { class: 'cph-ratio-hero-sub tabular' },
                                selCalc.isFree
                                  ? '该通道为免费通道，本次 Token 消耗 0 积分'
                                  : `共 ${fmtCompactTok(wk.totalTokens)} Tokens · 1 积分 ≈ ${fmtExactNum(selCalc.tokensPerCredit, 1)} Tok · 1M ≈ ${fmtExactNum(selCalc.creditsPer1MTokens, 2)} 分`
                              ),
                              selCalc.affordableCalls != null
                                ? h('div', { class: 'cph-ratio-hero-meta tabular' },
                                    `按该端当前剩余 ${fmtExactNum(sel?.remainCredits, 1)} ${sel?.billingUnit || '积分'} 计，可跑约 ${selCalc.affordableCalls.toLocaleString('zh-CN')} 次同等请求`
                                  )
                                : null,
                            ]),
                    ]),

                // Horizontal cross-client comparison bars
                h('div', { class: 'cph-ratio-bars-box' }, [
                  h('div', { class: 'cph-ratio-bars-head' }, [
                    h('strong', { style: { 'font-size': '12.5px' } },
                      calcMode.value === 'tokens-to-credits'
                        ? `同批 Token (${fmtCompactTok(wk.totalTokens)}) 各渠道耗积分对比`
                        : `同等 ${fmtExactNum(calcMode.value === 'calibrate' ? 1000 : creditsInput.value)} 积分各渠道可跑 Token`
                    ),
                    h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, `缓存 ${wk.cacheFrac ? Math.round(wk.cacheFrac * 100) : 0}%`),
                  ]),
                  h('div', { class: 'cph-ratio-bars-list' },
                    crossClientComparison.value.map((row) => {
                      const br = brand(row.channel.channelId);
                      const isSel = row.channel.channelId === selectedChannelId.value;
                      let pctWidth = 0;
                      let valText = '';
                      if (row.isFree) {
                        pctWidth = 100;
                        valText = calcMode.value === 'tokens-to-credits' ? '0 积分 (免费)' : '免费不扣积分';
                      } else if (calcMode.value === 'tokens-to-credits') {
                        pctWidth = Math.max(4, Math.min(100, (row.neededCredits / row.maxFiniteCost) * 100));
                        valText = `${fmtExactNum(row.neededCredits, 2)} 分` + (row.rmbPer1MTokens != null ? ` · ${fmtRmb(row.rmbPer1MTokens)}/M` : '');
                      } else {
                        const crVal = calcMode.value === 'calibrate' ? 1000 : Math.max(0, Number(creditsInput.value || 0));
                        const tokOut = crVal * row.tokensPerCredit;
                        pctWidth = Math.max(3, Math.min(100, (row.tokensPerCredit / row.maxFiniteTpc) * 100));
                        valText = `${fmtCompactTok(tokOut)} Tok` + (row.rmbPer1MTokens != null ? ` · ${fmtRmb(row.rmbPer1MTokens)}/M` : '');
                      }
                      return h('div', {
                        key: row.channel.channelId,
                        class: wt(['cph-ratio-bar-row', { active: isSel }]),
                        onClick: () => { selectedChannelId.value = row.channel.channelId; },
                      }, [
                        h('div', { class: 'cph-ratio-bar-label' }, [
                          h('span', {
                            class: 'ch-badge',
                            style: { width: '20px', height: '20px', 'font-size': '9px', background: br.bg, color: br.color, borderColor: br.border },
                          }, br.icon || row.channel.badge),
                          h('span', { class: 'cph-ratio-bar-name' }, row.channel.name),
                        ]),
                        h('div', { class: 'cph-ratio-bar-track' }, [
                          h('div', {
                            class: wt(['cph-ratio-bar-fill', { free: row.isFree }]),
                            style: { width: `${pctWidth}%`, background: row.isFree ? '#10B981' : br.color },
                          }),
                        ]),
                        h('div', { class: 'cph-ratio-bar-val tabular mono' }, valText),
                      ]);
                    })
                  ),
                ]),
              ]),
            ]),
          ]),

          // ─── ZONE 2.5: SAME-MODEL CROSS-CHANNEL COST COMPARISON RADAR ───
          h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
            h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
              h('div', null, [
                h('div', { class: 'panel-title' }, `同模型跨渠道实时比价雷达 (${radarMatches.value.length})`),
                h('div', { class: 'panel-subtitle' }, `按当前场景（缓存 ${Math.round((wk.cacheFrac || 0) * 100)}% / 输出 ${Math.round((wk.outFrac || 0) * 100)}%）横向比对全站各渠道同一模型家族的 1M Tokens 实耗与 ¥ 单价，一眼选出最省路由`),
              ]),
              h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                h('label', { class: 'row', style: { gap: '5px', 'font-size': '12px', color: 'var(--ink-secondary)', cursor: 'pointer' } }, [
                  h('input', {
                    type: 'checkbox',
                    checked: radarOnlyEnabled.value,
                    onChange: (ev) => { radarOnlyEnabled.value = Boolean(ev.target.checked); },
                  }),
                  '仅看有启用号渠道',
                ]),
                h('select', {
                  class: 'select',
                  style: { width: '165px', height: '30px', 'font-size': '12px' },
                  value: radarSort.value,
                  onChange: (ev) => { radarSort.value = ev.target.value; },
                }, [
                  h('option', { value: 'best' }, '综合最省 (免费/¥优先)'),
                  h('option', { value: 'credits' }, '1M 耗积分从低到高'),
                  h('option', { value: 'pool' }, '当前池可跑量从高到低'),
                ]),
              ]),
            ]),
            h('div', { class: 'cph-ratio-radar-bar' }, [
              h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'wrap' } },
                MODEL_FAMILIES.map((f) =>
                  h('button', {
                    key: f.id,
                    type: 'button',
                    class: wt(['cph-ratio-chip', { active: radarFamily.value === f.id }]),
                    onClick: () => { radarFamily.value = f.id; },
                  }, f.label)
                )
              ),
              h('input', {
                type: 'text',
                class: 'input cph-cr-search',
                placeholder: '搜具体模型 ID，如 claude / glm-5 / deepseek...',
                value: radarSearch.value,
                onInput: (ev) => { radarSearch.value = ev.target.value; },
              }),
            ]),
            h('div', { class: 'table-wrap' }, [
              h('table', null, [
                h('thead', null, [
                  h('tr', null, [
                    h('th', { style: { width: '76px' } }, '排名'),
                    h('th', null, '模型 ID / 渠道'),
                    radarMatches.value.some((r) => r.model.creditsTag || r.channel.billingKind === 'token_1to1') ? h('th', null, '官方倍率') : null,
                    h('th', null, '1M Tokens 实耗'),
                    h('th', null, '折合 ¥ / 1M'),
                    h('th', null, '当前池可跑 / 活跃号'),
                    h('th', { style: CPH_STICKY_OP_STYLE }, '操作'),
                  ]),
                ]),
                h('tbody', null,
                  radarMatches.value.length === 0
                    ? [h('tr', { key: 'radar-empty' }, [h('td', { colspan: '7', class: 'text-muted', style: { 'text-align': 'center', padding: '20px' } }, '暂无匹配的跨渠道模型，可取消勾选「仅看有启用号渠道」或切换模型家族')])]
                    : (() => {
                        const showMult = radarMatches.value.some((r) => r.model.creditsTag || r.channel.billingKind === 'token_1to1');
                        const pages = Math.max(1, Math.ceil(radarMatches.value.length / 50));
                        const page = Math.min(Math.max(1, radarPage.value), pages);
                        let paidRank = radarMatches.value.slice(0, (page - 1) * 50).filter((r) => !r.isFree).length;
                        return radarMatches.value.slice((page - 1) * 50, page * 50).map((row) => {
                          const br = brand(row.channel.channelId);
                          if (!row.isFree) paidRank += 1;
                          const isTopPaid = !row.isFree && paidRank === 1 && row.available;
                          return h('tr', { key: row.key }, [
                            h('td', null, [
                              row.isFree
                                ? h('span', { class: 'cph-ratio-rank-badge free' }, '免费')
                                : h('span', { class: wt(['cph-ratio-rank-badge', { top1: isTopPaid }]) }, isTopPaid ? '付费 #1' : `#${paidRank}`),
                            ]),
                          h('td', null, [
                            h('div', { class: 'row', style: { gap: '7px', 'flex-wrap': 'nowrap' } }, [
                              h('span', { class: 'ch-badge', style: { width: '22px', height: '22px', 'font-size': '9px', background: br.bg, color: br.color, borderColor: br.border } }, br.icon || row.channel.badge),
                              h('div', { style: { 'min-width': '0' } }, [
                                h('div', { class: 'mono', style: { 'font-weight': '600', 'font-size': '12px', color: 'var(--ink)' } }, row.model.modelId),
                                h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, row.channel.name),
                              ]),
                            ]),
                          ]),
                          showMult ? h('td', { class: 'mono' }, [
                            row.model.creditsTag
                              ? h('span', { class: wt(['pill', row.isFree ? 'green' : 'blue']) }, row.model.creditsTag)
                              : h('span', { class: 'text-muted' }, row.channel.billingKind === 'token_1to1' ? '1:1' : '—'),
                          ]) : null,
                          h('td', { class: 'tabular mono' }, [
                            row.isFree
                              ? h('span', { class: 'text-emerald', style: { 'font-weight': '700' } }, '0 积分')
                              : row.available && row.creditsPer1MTokens != null
                                ? h('div', null, [
                                    h('strong', { style: { color: 'var(--accent)' } }, `${fmtExactNum(row.creditsPer1MTokens, 2)}`),
                                    h('span', { class: 'text-muted', style: { 'font-size': '10.5px', 'margin-left': '3px' } }, row.channel.billingUnit || '积分'),
                                  ])
                                : h('span', { class: 'text-muted' }, '待校准'),
                          ]),
                          h('td', { class: 'tabular mono' }, [
                            row.isFree
                              ? h('span', { class: 'pill green' }, '¥0')
                              : row.rmbPer1MTokens != null
                                ? h('span', { class: 'cph-ratio-price-tag' }, fmtRmb(row.rmbPer1MTokens))
                                : h('button', {
                                    type: 'button',
                                    class: 'cph-kpi-inline-link',
                                    onClick: () => openPriceEditor(row.channel.channelId),
                                  }, '设单价'),
                          ]),
                          h('td', { class: 'tabular' }, [
                            h('div', { class: 'mono', style: { 'font-size': '12px', 'font-weight': '600' } },
                              row.isFree ? '∞ 免费' : (row.estPoolTokens != null ? `≈ ${fmtCompactTok(row.estPoolTokens)}` : '—')
                            ),
                            h('div', { class: 'text-muted', style: { 'font-size': '10.5px' } }, `${row.enabledAccounts} 个启用号`),
                          ]),
                          h('td', { style: CPH_STICKY_OP_STYLE }, [
                            h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'nowrap' } }, [
                              h('button', {
                                type: 'button',
                                class: 'cph-ratio-chip accent',
                                onClick: () => pickRadarToCalculator(row),
                              }, '带入计算'),
                              h('button', {
                                type: 'button',
                                class: 'cph-ratio-chip',
                                onClick: () => emit('open-channel', row.channel.channelId, 'models'),
                              }, '分舱'),
                            ]),
                          ]),
                        ]);
                      });
                    })()
                ),
              ]),
            ]),
            cphPager(h, { page: radarPage.value, total: radarMatches.value.length, pageSize: 50, onPage: (p) => { radarPage.value = p; } }),
          ]),

          // ─── ZONE 3: ALL-CLIENTS MATRIX TABLE ───
          h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
            h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
              h('div', null, [
                h('div', { class: 'panel-title' }, `全部客户端「积分 vs Token & 真实单价」全景表 (${matrixRows.value.length})`),
                h('div', { class: 'panel-subtitle' }, '自动对齐后台积分快照与请求日志（剔除过期/回血波动）；点击行带入上方计算器，支持随时配置单价或云端校准'),
              ]),
              h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                h('input', {
                  type: 'text',
                  class: 'input cph-cr-search',
                  style: { width: '165px' },
                  placeholder: '搜渠道名 / ID...',
                  value: matrixSearch.value,
                  onInput: (ev) => { matrixSearch.value = ev.target.value; },
                }),
                h('div', { class: 'cph-seg-sm' }, [
                  h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: matrixFilter.value === 'all' }]), onClick: () => { matrixFilter.value = 'all'; } }, `全部 (${mergedChannels.value.length})`),
                  h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: matrixFilter.value === 'known' }]), onClick: () => { matrixFilter.value = 'known'; } }, '已测/已知'),
                  h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: matrixFilter.value === 'active' }]), onClick: () => { matrixFilter.value = 'active'; } }, '有号/有调用'),
                  h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: matrixFilter.value === 'priced' }]), onClick: () => { matrixFilter.value = 'priced'; } }, '已设单价'),
                ]),
                h('select', {
                  class: 'select',
                  style: { width: '170px', height: '30px', 'font-size': '12px' },
                  value: matrixSort.value,
                  onChange: (ev) => { matrixSort.value = ev.target.value; },
                }, [
                  h('option', { value: 'tpc-desc' }, '按 1 积分可跑 Token 排序'),
                  h('option', { value: 'rmb-asc' }, '按 ¥ / 1M 成本从低到高'),
                  h('option', { value: 'pool-desc' }, '按当前池可跑 Token 排序'),
                  h('option', { value: 'tokens-desc' }, '按累计调用 Tokens 排序'),
                  h('option', { value: 'remain-desc' }, '按当前剩余积分排序'),
                ]),
              ]),
            ]),
            h('div', { class: 'table-wrap' }, [
              h('table', null, [
                h('thead', null, [
                  h('tr', null, [
                    h('th', null, '客户端 (账号)'),
                    h('th', null, '来源 / 置信度'),
                    h('th', null, '1 积分 ≈ Tokens'),
                    h('th', null, '1M Tokens ≈ 积分'),
                    h('th', null, '单价 & ¥ / 1M'),
                    h('th', null, '当前余量 / 日均回血'),
                    h('th', { style: CPH_STICKY_OP_STYLE }, '倍率 / 操作'),
                  ]),
                ]),
                h('tbody', null, matrixRows.value.slice((Math.min(Math.max(1, matrixPage.value), Math.max(1, Math.ceil(matrixRows.value.length / 50))) - 1) * 50, Math.min(Math.max(1, matrixPage.value), Math.max(1, Math.ceil(matrixRows.value.length / 50))) * 50).map((r) => {
                  const ch = r.ch;
                  const br = brand(ch.channelId);
                  const isSel = ch.channelId === selectedChannelId.value;
                  return h('tr', {
                    key: ch.channelId,
                    class: wt(['cph-clickable-row', { 'cph-ratio-row-active': isSel }]),
                    onClick: () => { selectedChannelId.value = ch.channelId; },
                  }, [
                    h('td', null, [
                      h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'nowrap' } }, [
                        h('span', { class: 'ch-badge', style: { background: br.bg, color: br.color, borderColor: br.border } }, br.icon || ch.badge),
                        h('div', null, [
                          h('div', { style: { 'font-weight': '600', color: 'var(--ink)' } }, ch.name),
                          h('div', { class: 'text-muted tabular', style: { 'font-size': '11px' } }, `${ch.enabledAccountCount}/${ch.accountCount} 号 · ${ch.billingUnit || '积分'}`),
                        ]),
                      ]),
                    ]),
                    h('td', null, [
                      h('div', { class: 'row', style: { gap: '4px', 'flex-wrap': 'wrap' } }, [
                        h('span', { class: wt(['pill', r.st.cls]) }, r.st.text),
                        r.st.confText ? h('span', { class: 'text-muted', style: { 'font-size': '10.5px' } }, r.st.confText) : null,
                      ]),
                      ch.matchedTokens > 0
                        ? h('div', { class: 'text-muted mono', style: { 'font-size': '10.5px', 'margin-top': '2px' } }, `采样 ${fmtCompactTok(ch.matchedTokens)} · 缓存 ${Math.round((ch.matchedCacheHitRate || 0) * 100)}%`)
                        : (ch.logs?.requests > 0 ? h('div', { class: 'text-muted', style: { 'font-size': '10.5px', 'margin-top': '2px' } }, `累计 ${fmtCompactTok(ch.logs.totalTokens)}`) : null),
                    ]),
                    h('td', { class: 'tabular mono' }, [
                      ch.isFree
                        ? h('span', { class: 'pill green' }, '∞ 免费')
                        : r.tpc != null
                          ? h('strong', { style: { color: 'var(--ink)' } }, `${fmtExactNum(r.tpc, 1)}`)
                          : h('span', { class: 'text-muted' }, '—'),
                    ]),
                    h('td', { class: 'tabular mono' }, [
                      ch.isFree
                        ? h('span', { class: 'text-muted' }, '0')
                        : r.cp1m != null
                          ? h('strong', { style: { color: 'var(--accent)' } }, `${fmtExactNum(r.cp1m, 2)}`)
                          : h('span', { class: 'text-muted' }, '—'),
                    ]),
                    h('td', { class: 'tabular mono', onClick: (ev) => ev.stopPropagation() }, [
                      ch.isFree
                        ? h('span', { class: 'pill green' }, '¥0 免费')
                        : r.price1K != null
                          ? h('div', null, [
                              r.rmb1M != null ? h('span', { class: 'cph-ratio-price-tag' }, `${fmtRmb(r.rmb1M)}/M`) : h('span', { class: 'text-muted' }, '待测比例'),
                              h('div', { class: 'text-muted', style: { 'font-size': '10.5px', 'margin-top': '2px', 'white-space': 'nowrap' } }, [
                                `${fmtRmb(r.price1K)}/千分 `,
                                h('button', { type: 'button', class: 'cph-kpi-inline-link', onClick: () => openPriceEditor(ch.channelId) }, '改'),
                              ]),
                            ])
                          : h('button', {
                              type: 'button',
                              class: 'cph-kpi-inline-link',
                              onClick: () => openPriceEditor(ch.channelId),
                            }, '+ 设单价'),
                    ]),
                    h('td', { class: 'tabular mono' }, [
                      ch.remainCredits != null
                        ? h('div', null, [
                            h('div', null, ch.billingKind === 'token_1to1' ? `${fmtCompactTok(ch.remainCredits)} Tok` : fmtExactNum(ch.remainCredits, 2)),
                            r.poolTokens != null && ch.billingKind !== 'token_1to1'
                              ? h('div', { class: 'text-muted', style: { 'font-size': '10.5px' } }, `≈ ${fmtCompactTok(r.poolTokens)} Tok`)
                              : null,
                          ])
                        : h('span', { class: 'text-muted' }, '—'),
                      r.dailyRewardCredits > 0
                        ? h('div', { style: { 'margin-top': '3px' } }, [
                            h('span', { class: 'cph-ratio-checkin-pill' },
                              `+${fmtExactNum(r.dailyRewardCredits, 0)}分/天` + (r.dailyRewardTokens ? ` ≈${fmtCompactTok(r.dailyRewardTokens)}` : '')
                            ),
                          ])
                        : null,
                    ]),
                    h('td', { style: CPH_STICKY_OP_STYLE, onClick: (ev) => ev.stopPropagation() }, [
                      h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'nowrap' } }, [
                        h('span', { class: 'pill slate mono', style: { 'font-size': '11px' } }, r.multRange),
                        !ch.isFree
                          ? h('button', {
                              type: 'button',
                              class: 'btn sm',
                              onClick: () => { calTargetChannelId.value = ch.channelId; calInputMode.value = 'diff'; calcMode.value = 'calibrate'; },
                            }, r.hasOverride ? '重校准' : '校准')
                          : null,
                      ]),
                    ]),
                  ]);
                })),
              ]),
            ]),
            cphPager(h, { page: matrixPage.value, total: matrixRows.value.length, pageSize: 50, onPage: (p) => { matrixPage.value = p; } }),
          ]),

          // ─── ZONE 4: MODEL MULTIPLIERS & SAMPLE AUDIT TRAIL ───
          h('div', { class: 'grid-2' }, [
            // Left: Selected client model multipliers & scaled per-model ratios
            h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
              h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
                h('div', null, [
                  h('div', { class: 'panel-title' }, `${sel?.name || '当前客户端'} 模型倍率与折算 (${filteredSelectedModels.value.length})`),
                  h('div', { class: 'panel-subtitle' }, sel?.note || '各模型计费倍率与按倍率折算后的 1 积分可跑 Token'),
                ]),
                h('div', { class: 'row', style: { gap: '6px' } }, [
                  h('input', {
                    type: 'text',
                    class: 'input',
                    style: { width: '130px', height: '28px', 'font-size': '12px' },
                    placeholder: '筛选模型...',
                    value: modelSearch.value,
                    onInput: (ev) => { modelSearch.value = ev.target.value; },
                  }),
                  sel
                    ? h('button', {
                        type: 'button',
                        class: 'btn sm',
                        onClick: () => emit('open-channel', sel.channelId, 'models'),
                      }, '进分舱 →')
                    : null,
                ]),
              ]),
              h('div', { class: 'table-wrap' }, [
                h('table', null, [
                  h('thead', null, [
                    h('tr', null, [
                      h('th', null, '模型 ID'),
                      h('th', null, '倍率'),
                      h('th', null, '折算 1 分 ≈ Tok'),
                      h('th', null, '累计调用'),
                    ]),
                  ]),
                  h('tbody', null,
                    !filteredSelectedModels.value.length
                      ? [h('tr', { key: 'empty' }, [h('td', { colspan: '4', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '该通道暂未匹配到模型目录')])]
                      : filteredSelectedModels.value.slice(0, modelLimit.value).map((m) => {
                          const scale = getModelScaleForChannel(sel, m);
                          const mMetrics = sel ? computeChannelMetricsForWorkload(sel, {
                            cacheFrac: wk.cacheFrac,
                            outFrac: wk.outFrac,
                            basis: pricingBasis.value,
                            modelScale: scale,
                            modelMult: m.creditMultiplier ?? null,
                          }) : null;
                          const isFreeModel = m.creditMultiplier === 0 || sel?.isFree;
                          return h('tr', {
                            key: m.modelId,
                            class: wt(['cph-clickable-row', { 'cph-ratio-row-active': selectedModelId.value === m.modelId }]),
                            onClick: () => { selectedModelId.value = m.modelId; },
                          }, [
                            h('td', null, [
                              h('div', { class: 'mono', style: { 'font-size': '12px', 'font-weight': '600' } }, m.modelId),
                              m.displayName && m.displayName !== m.modelId
                                ? h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, m.displayName)
                                : null,
                            ]),
                            h('td', { class: 'mono' }, [
                              m.creditsTag
                                ? h('span', { class: wt(['pill', isFreeModel ? 'green' : 'blue']) }, m.creditsTag)
                                : h('span', { class: 'text-muted' }, sel?.billingKind === 'token_1to1' ? '1:1' : '—'),
                            ]),
                            h('td', { class: 'tabular mono' }, [
                              isFreeModel
                                ? h('span', { class: 'text-emerald' }, '∞ 免费')
                                : (mMetrics?.available && mMetrics.tokensPerCredit != null)
                                  ? h('div', null, [
                                      h('div', null, fmtCompactTok(mMetrics.tokensPerCredit)),
                                      mMetrics.rmbPer1MTokens != null
                                        ? h('div', { class: 'text-amber', style: { 'font-size': '10.5px' } }, `${fmtRmb(mMetrics.rmbPer1MTokens)}/1M`)
                                        : null,
                                    ])
                                  : h('span', { class: 'text-muted' }, '—'),
                            ]),
                            h('td', { class: 'tabular text-muted' },
                              m.requests > 0 ? `${fmtCompactTok(m.totalTokens)} (${m.requests}次)` : '—'
                            ),
                          ]);
                        })
                  ),
                ]),
              ]),
              filteredSelectedModels.value.length > modelLimit.value
                ? h('div', { style: { padding: '10px 2px 2px', 'text-align': 'center' } }, [
                    h('button', { type: 'button', class: 'btn sm', onClick: () => { modelLimit.value += 50; } }, `显示更多（已显示 ${modelLimit.value} / ${filteredSelectedModels.value.length}）`),
                  ])
                : null,
            ]),

            // Right: Snapshot Interval Audit Trail
            h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
              h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
                h('div', null, [
                  h('div', { class: 'panel-title' }, `快照区间实测溯源 (${auditSamples.value.length})`),
                  h('div', { class: 'panel-subtitle' }, '对齐相邻余额快照与请求日志，自动标记并剔除过期包异常波动'),
                ]),
                h('div', { class: 'cph-seg-sm' }, [
                  h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: sampleScope.value === 'selected' }]), onClick: () => { sampleScope.value = 'selected'; } }, '当前渠道'),
                  h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: sampleScope.value === 'all' }]), onClick: () => { sampleScope.value = 'all'; } }, '全站样本'),
                ]),
              ]),
              h('div', { class: 'table-wrap' }, [
                h('table', null, [
                  h('thead', null, [
                    h('tr', null, [
                      h('th', null, '账号 / 区间'),
                      h('th', null, '口径与 Tokens'),
                      h('th', null, '实扣积分'),
                      h('th', null, '单样本比例'),
                    ]),
                  ]),
                  h('tbody', null,
                    !auditSamples.value.length
                      ? [h('tr', { key: 'no-s' }, [h('td', { colspan: '4', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '尚无对齐的快照与调用区间，跑通请求并刷新余额后将自动采集')])]
                      : auditSamples.value.slice(0, auditLimit.value).map((s, idx) =>
                          h('tr', { key: `${s.accountId}-${s.endAt}-${idx}` }, [
                            h('td', null, [
                              h('div', { style: { 'font-weight': '600', 'font-size': '12px' } }, `${s.channelName ? s.channelName + ' · ' : ''}${s.accountName}`),
                              h('div', { class: 'text-muted mono', style: { 'font-size': '10.5px' } }, `${fmtDateTime(s.startAt)} → ${fmtDateTime(s.endAt)}`),
                            ]),
                            h('td', { class: 'tabular' }, [
                              h('div', { class: 'mono', style: { 'font-size': '12px' } }, `${fmtCompactTok(s.totalTokens)} (${s.requests}次)`),
                              h('div', { class: 'row', style: { gap: '4px', 'margin-top': '2px' } }, [
                                h('span', { class: 'text-muted', style: { 'font-size': '10.5px' } }, `${sourceLabel(s.source)} · 缓存 ${Math.round((s.cacheHitRate || 0) * 100)}%`),
                                s.outlier ? h('span', { class: 'pill amber', style: { 'font-size': '9.5px', padding: '0 5px' } }, '已排除异常') : null,
                              ]),
                            ]),
                            h('td', { class: 'tabular mono' }, [
                              h('strong', null, fmtExactNum(s.actualCredits, 2)),
                              s.rewardOffset > 0
                                ? h('div', { class: 'text-emerald', style: { 'font-size': '10.5px' } }, `含回血+${s.rewardOffset}`)
                                : null,
                            ]),
                            h('td', { class: 'tabular mono' }, [
                              h('div', { style: { 'font-weight': '700', color: s.outlier ? 'var(--muted)' : 'var(--emerald)' } }, `${fmtExactNum(s.tokensPerCredit, 1)}/分`),
                              h('button', {
                                type: 'button',
                                class: 'cph-ratio-chip',
                                style: { 'margin-top': '2px' },
                                onClick: () => applySampleToCalibrator(s, s.channelId),
                              }, '带入校准'),
                            ]),
                          ])
                        )
                  ),
                ]),
              ]),
              auditSamples.value.length > auditLimit.value
                ? h('div', { style: { padding: '10px 2px 2px', 'text-align': 'center' } }, [
                    h('button', { type: 'button', class: 'btn sm', onClick: () => { auditLimit.value += 50; } }, `显示更多（已显示 ${auditLimit.value} / ${auditSamples.value.length}）`),
                  ])
                : null,
            ]),
          ]),
        ]);
      };
    },
  });
}
