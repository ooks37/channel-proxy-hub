/* ZYAPI Credit-to-Token Ratio Calculator & Cross-Client Benchmark View */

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

function loadOverrides() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function saveOverrides(map) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

function fmtCompactTok(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(2)}万`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(2)}K`;
  return String(Math.round(v));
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
  return v.toExponential(2);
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

function statusMeta(row, hasOverride) {
  if (row.isFree) return { text: '免费额度', cls: 'green', rank: 4 };
  if (hasOverride) return { text: '手动校准', cls: 'purple', rank: 5 };
  if (row.ratioStatus === 'verified') return { text: `实测 (${row.sampleCount}样本)`, cls: 'green', rank: 5 };
  if (row.ratioStatus === 'rule_exact') return { text: '1:1 规则', cls: 'blue', rank: 4 };
  if (row.ratioStatus === 'low_sample') return { text: `微样本 (${row.sampleCount})`, cls: 'amber', rank: 3 };
  return { text: '待校准', cls: 'slate', rank: 1 };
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
      const loadingRatios = ref(false);
      const overrides = ref(loadOverrides());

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

      // Mode 3: Calibrator
      const calTargetChannelId = ref('codearts');
      const calInputMode = ref('diff'); // 'diff' | 'direct'
      const calBeforeCredits = ref(1000);
      const calAfterCredits = ref(995);
      const calRewardCredits = ref(0);
      const calDirectCredits = ref(5);
      const calInTokens = ref(1000000);
      const calCachePct = ref(80);
      const calOutTokens = ref(30000);
      const calNote = ref('');

      // Matrix table filters
      const matrixFilter = ref('all'); // 'all' | 'known' | 'active'
      const matrixSort = ref('tpc-desc'); // 'tpc-desc' | 'tokens-desc' | 'remain-desc'

      async function refreshRatios() {
        loadingRatios.value = true;
        try {
          const res = await api('/api/global/credit-token-ratios');
          standaloneData.value = res;
          emit('notify', '各客户端积分/Token 实测比例已刷新');
        } catch (err) {
          emit('notify', err?.message || '刷新比例数据失败', 'error');
        } finally {
          loadingRatios.value = false;
        }
      }

      onMounted(() => {
        if (!props.overviewData?.creditTokenRatios) {
          refreshRatios();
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
          const best = list.find((c) => c.ratioStatus === 'verified') || list[0];
          if (best) selectedChannelId.value = best.channelId;
        }
      }, { immediate: true });

      function getEffectiveBaseline(ch) {
        if (!ch) return null;
        if (ch.isFree) {
          return {
            isFree: true,
            tokensPerCredit: Infinity,
            weightedTokensPerCredit: Infinity,
            creditsPer1MTokens: 0,
            sourceKind: 'free',
          };
        }
        const ov = overrides.value[ch.channelId];
        if (ov && Number(ov.tokensPerCredit) > 0) {
          return {
            isFree: false,
            tokensPerCredit: Number(ov.tokensPerCredit),
            weightedTokensPerCredit: Number(ov.weightedTokensPerCredit || ov.tokensPerCredit),
            creditsPer1MTokens: 1_000_000 / Number(ov.tokensPerCredit),
            sourceKind: 'override',
            note: ov.note || '',
          };
        }
        if (ch.tokensPerCredit != null && Number(ch.tokensPerCredit) > 0) {
          return {
            isFree: false,
            tokensPerCredit: Number(ch.tokensPerCredit),
            weightedTokensPerCredit: Number(ch.weightedTokensPerCredit || ch.tokensPerCredit),
            creditsPer1MTokens: Number(ch.creditsPer1MTokens || (1_000_000 / Number(ch.tokensPerCredit))),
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

      watch(selectedChannelId, () => {
        const models = selectedChannelModels.value;
        const dom = selectedChannel.value?.dominantModelId;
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
            basisLabel: modelMult === 0 ? '免费模型 (0x)' : '免费通道',
          };
        }

        if (basis === 'gateway') {
          const mult = modelMult != null && modelMult > 0 ? modelMult : (ch.dominantModelMultiplier ?? 1);
          const gatewayTpc = 1000 / Math.max(1e-6, weightPerToken * mult);
          return {
            available: true,
            isFree: false,
            tokensPerCredit: gatewayTpc,
            creditsPer1MTokens: 1_000_000 / gatewayTpc,
            creditsPer1KTokens: 1_000 / gatewayTpc,
            basisLabel: '网关原始公式',
          };
        }

        if (!base) {
          return { available: false, isFree: false, tokensPerCredit: null, creditsPer1MTokens: null };
        }

        let tpc = base.tokensPerCredit;
        if (basis === 'weighted' && base.weightedTokensPerCredit > 0 && ch.billingKind !== 'token_1to1') {
          tpc = base.weightedTokensPerCredit / Math.max(1e-6, weightPerToken);
        }
        tpc = tpc / Math.max(1e-6, modelScale);

        return {
          available: true,
          isFree: false,
          tokensPerCredit: tpc,
          creditsPer1MTokens: 1_000_000 / tpc,
          creditsPer1KTokens: 1_000 / tpc,
          sourceKind: base.sourceKind,
          basisLabel: basis === 'weighted' ? '实测+缓存加权' : '实测均比',
        };
      }

      // Compute primary result for Mode 1 & Mode 2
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
          return {
            channel: ch,
            available: true,
            isFree: m.isFree,
            tokensPerCredit: m.tokensPerCredit,
            creditsPer1MTokens: m.creditsPer1MTokens,
            creditsPer1KTokens: m.creditsPer1KTokens,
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
        return {
          channel: ch,
          available: true,
          isFree: m.isFree,
          tokensPerCredit: m.tokensPerCredit,
          creditsPer1MTokens: m.creditsPer1MTokens,
          creditsPer1KTokens: m.creditsPer1KTokens,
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

      // Calibrator live math
      const calComputed = computed(() => {
        const deducted = calInputMode.value === 'diff'
          ? (Number(calBeforeCredits.value || 0) - Number(calAfterCredits.value || 0)) + Number(calRewardCredits.value || 0)
          : Number(calDirectCredits.value || 0);
        const inp = Math.max(0, Number(calInTokens.value || 0));
        const cFrac = Math.min(0.999, Math.max(0, Number(calCachePct.value || 0) / 100));
        const cached = inp * cFrac;
        const uncached = inp - cached;
        const outp = Math.max(0, Number(calOutTokens.value || 0));
        const tot = inp + outp;
        const targetCh = mergedChannels.value.find((c) => c.channelId === calTargetChannelId.value);
        const wC = Number(targetCh?.cacheWeight ?? 0.1);
        const wO = Number(targetCh?.outputWeight ?? 4);
        const weightedTok = uncached + wC * cached + wO * outp;

        if (!(deducted > 0) || !(tot > 0)) {
          return { valid: false, deducted, totalTokens: tot };
        }
        return {
          valid: true,
          deducted,
          totalTokens: tot,
          weightedTokens: weightedTok,
          tokensPerCredit: tot / deducted,
          weightedTokensPerCredit: weightedTok / deducted,
          creditsPer1MTokens: (deducted / tot) * 1_000_000,
          creditsPer1KTokens: (deducted / tot) * 1_000,
        };
      });

      function saveCalibration() {
        const res = calComputed.value;
        if (!res.valid) {
          emit('notify', '请填写有效的实扣积分与 Token 数量（需大于 0）', 'warn');
          return;
        }
        const next = {
          ...overrides.value,
          [calTargetChannelId.value]: {
            tokensPerCredit: Math.round(res.tokensPerCredit * 10) / 10,
            weightedTokensPerCredit: Math.round(res.weightedTokensPerCredit * 10) / 10,
            note: calNote.value.trim() || `手动校准 ${fmtCompactTok(res.totalTokens)} Tok / ${fmtExactNum(res.deducted)} 积分`,
            updatedAt: Date.now(),
          },
        };
        overrides.value = next;
        saveOverrides(next);
        selectedChannelId.value = calTargetChannelId.value;
        emit('notify', `已保存 [${calTargetChannelId.value}] 校准比例：1 积分 ≈ ${fmtExactNum(res.tokensPerCredit, 1)} Tokens`);
      }

      function clearCalibration(cid) {
        if (!overrides.value[cid]) return;
        const next = { ...overrides.value };
        delete next[cid];
        overrides.value = next;
        saveOverrides(next);
        emit('notify', `已清除 [${cid}] 的手动校准，恢复系统实测/默认规则`);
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

      // Matrix table rows
      const matrixRows = computed(() => {
        let arr = mergedChannels.value.map((ch) => {
          const base = getEffectiveBaseline(ch);
          const hasOverride = Boolean(overrides.value[ch.channelId]);
          const st = statusMeta(ch, hasOverride);
          const tpc = base ? base.tokensPerCredit : null;
          const cp1m = base ? base.creditsPer1MTokens : null;
          const poolTokens = (!ch.isFree && tpc != null && Number.isFinite(tpc) && ch.remainCredits != null)
            ? Number(ch.remainCredits) * tpc
            : null;
          const mults = (ch.models || [])
            .map((m) => m.creditMultiplier)
            .filter((v) => v != null && Number.isFinite(v) && v > 0);
          const multRange = mults.length
            ? (Math.min(...mults) === Math.max(...mults)
                ? `${Math.min(...mults)}x`
                : `${Math.min(...mults)}x ~ ${Math.max(...mults)}x`)
            : (ch.isFree ? '免费' : ch.billingKind === 'token_1to1' ? '1:1' : '—');
          return { ch, base, hasOverride, st, tpc, cp1m, poolTokens, multRange };
        });

        if (matrixFilter.value === 'known') {
          arr = arr.filter((r) => r.base != null);
        } else if (matrixFilter.value === 'active') {
          arr = arr.filter((r) => (r.ch.enabledAccountCount || 0) > 0 || (r.ch.logs?.requests || 0) > 0);
        }

        if (matrixSort.value === 'tpc-desc') {
          arr.sort((a, b) => {
            if (a.ch.isFree !== b.ch.isFree) return a.ch.isFree ? 1 : -1;
            const va = a.tpc ?? -1;
            const vb = b.tpc ?? -1;
            if (vb !== va) return vb - va;
            return (b.ch.enabledAccountCount || 0) - (a.ch.enabledAccountCount || 0);
          });
        } else if (matrixSort.value === 'tokens-desc') {
          arr.sort((a, b) => (b.ch.logs?.totalTokens || 0) - (a.ch.logs?.totalTokens || 0));
        } else if (matrixSort.value === 'remain-desc') {
          arr.sort((a, b) => Number(b.ch.remainCredits ?? -1) - Number(a.ch.remainCredits ?? -1));
        }
        return arr;
      });

      // Summary KPIs
      const kpiSummary = computed(() => {
        const list = mergedChannels.value;
        const measured = list.filter((c) => c.ratioStatus === 'verified' || c.ratioStatus === 'rule_exact' || Boolean(overrides.value[c.channelId]));
        const paidWithTpc = list
          .map((c) => ({ ch: c, base: getEffectiveBaseline(c) }))
          .filter((x) => x.base && !x.base.isFree && Number.isFinite(x.base.tokensPerCredit))
          .sort((a, b) => b.base.tokensPerCredit - a.base.tokensPerCredit);
        const topYield = paidWithTpc[0] || null;
        let totalPoolEstTokens = 0;
        let poolCoveredCount = 0;
        for (const x of paidWithTpc) {
          if (x.ch.remainCredits != null && Number(x.ch.remainCredits) > 0) {
            totalPoolEstTokens += Number(x.ch.remainCredits) * x.base.tokensPerCredit;
            poolCoveredCount++;
          }
        }
        const curCh = selectedChannel.value;
        const curBase = getEffectiveBaseline(curCh);
        return {
          totalCount: list.length,
          measuredCount: measured.length,
          topYield,
          totalPoolEstTokens,
          poolCoveredCount,
          curCh,
          curBase,
        };
      });

      // All samples for selected channel (or all measured channels)
      const auditSamples = computed(() => {
        const cur = selectedChannel.value;
        if (cur && Array.isArray(cur.samples) && cur.samples.length) {
          return cur.samples.map((s) => ({ ...s, channelId: cur.channelId, channelName: cur.name }));
        }
        const all = [];
        for (const ch of mergedChannels.value) {
          for (const s of (ch.samples || [])) {
            all.push({ ...s, channelId: ch.channelId, channelName: ch.name });
          }
        }
        return all.sort((a, b) => b.endAt - a.endAt).slice(0, 24);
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

      return () => {
        const kpi = kpiSummary.value;
        const sel = selectedChannel.value;
        const selCalc = selectedCalculation.value;
        const wk = activeWorkload.value;
        const cal = calComputed.value;

        return h('div', { class: 'cph-ratio-root' }, [
          // ─── ZONE 1: KPI STRIP ───
          h('div', { class: 'kpi-grid cph-ratio-kpis' }, [
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, '已标定 / 实测客户端'),
              h('div', { class: 'kpi-value tabular' }, `${kpi.measuredCount} / ${kpi.totalCount}`),
              h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '4px' } }, '基于账号积分快照与请求日志自动对齐，其余可随时手动校准'),
            ]),
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, '最高 1 积分含金量 (实测)'),
              h('div', { class: 'kpi-value tabular', style: { color: 'var(--emerald)' } },
                kpi.topYield ? `${fmtCompactTok(kpi.topYield.base.tokensPerCredit)} Tok/积分` : '—'
              ),
              h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '4px' } },
                kpi.topYield ? `${kpi.topYield.ch.name} · 1M 约 ${fmtExactNum(kpi.topYield.base.creditsPer1MTokens)} 积分` : '暂无实测样本'
              ),
            ]),
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, [
                h('span', null, `当前测算：${kpi.curCh?.name || '—'}`),
                selCalc?.available && selCalc.basisLabel
                  ? h('span', { class: 'pill blue', style: { 'font-size': '10px', padding: '1px 6px' } }, selCalc.basisLabel)
                  : null,
              ]),
              h('div', { class: 'kpi-value tabular', style: { color: 'var(--accent)' } },
                selCalc?.available
                  ? (selCalc.isFree ? '免费通道 (0 积分)' : `1 积分 ≈ ${fmtCompactTok(selCalc.tokensPerCredit)}`)
                  : (kpi.curBase
                    ? (kpi.curBase.isFree ? '免费通道 (0 积分)' : `1 积分 ≈ ${fmtCompactTok(kpi.curBase.tokensPerCredit)}`)
                    : '待校准')
              ),
              h('div', { class: 'text-muted tabular', style: { 'font-size': '11px', 'margin-top': '4px' } },
                selCalc?.available && !selCalc.isFree
                  ? `1M Tokens ≈ ${fmtExactNum(selCalc.creditsPer1MTokens)} ${kpi.curCh?.billingUnit || '积分'}` +
                    (kpi.curBase && !kpi.curBase.isFree && Math.abs(selCalc.tokensPerCredit - kpi.curBase.tokensPerCredit) / Math.max(1, kpi.curBase.tokensPerCredit) > 0.05
                      ? ` · 原始均比 ${fmtCompactTok(kpi.curBase.tokensPerCredit)}`
                      : '')
                  : (kpi.curCh?.note?.slice(0, 32) || '请在下方选择或校准')
              ),
            ]),
            h('div', { class: 'kpi-card' }, [
              h('div', { class: 'kpi-label' }, '现有池总余量可跑 Token 估算'),
              h('div', { class: 'kpi-value tabular' }, fmtCompactTok(kpi.totalPoolEstTokens)),
              h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '4px' } },
                `汇总 ${kpi.poolCoveredCount} 个已知比例付费客户端的当前剩余积分`
              ),
            ]),
          ]),

          // ─── ZONE 2: INTERACTIVE CALCULATOR + LIVE MULTI-CLIENT COMPARISON ───
          h('section', { class: 'panel cph-ratio-calc-panel' }, [
            h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '10px' } }, [
              h('div', null, [
                h('div', { class: 'panel-title' }, '积分 ⇄ Token 比例换算与多客户端对比器'),
                h('div', { class: 'panel-subtitle' }, '支持「已知积分算可跑 Token」「已知 Token 算消耗积分」「实测余额反推校准」，实时横向对比各客户端消耗差异'),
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
                  }, '实测反推校准'),
                ]),
                h('button', {
                  type: 'button',
                  class: 'btn sm',
                  disabled: loadingRatios.value,
                  onClick: refreshRatios,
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
                              h('div', { class: 'row', style: { gap: '4px' } }, [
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
                        h('div', { class: 'cph-ratio-lbl-row', style: { 'margin-bottom': '6px' } }, [
                          h('span', { class: 'cph-ratio-lbl' }, '快捷场景预设'),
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
                          }, '实测纯总 Token 均比'),
                          h('button', {
                            type: 'button',
                            class: wt(['cph-seg-sm-btn', { active: pricingBasis.value === 'gateway' }]),
                            onClick: () => { pricingBasis.value = 'gateway'; },
                          }, '网关理论倍率公式'),
                        ]),
                      ]),
                    ])
                  // MODE 3: CALIBRATOR FORM
                  : h('div', { class: 'cph-ratio-form-stack' }, [
                      h('div', { class: 'cph-ratio-field-grid' }, [
                        h('div', { class: 'cph-ratio-field' }, [
                          h('label', { class: 'cph-ratio-lbl' }, '要校准的客户端'),
                          h('select', {
                            class: 'select',
                            value: calTargetChannelId.value,
                            onChange: (ev) => { calTargetChannelId.value = ev.target.value; },
                          }, mergedChannels.value.filter((c) => !c.isFree).map((ch) =>
                            h('option', { key: ch.channelId, value: ch.channelId }, ch.name)
                          )),
                        ]),
                        h('div', { class: 'cph-ratio-field' }, [
                          h('label', { class: 'cph-ratio-lbl' }, '实扣积分录入方式'),
                          h('div', { class: 'cph-seg-sm', style: { width: '100%' } }, [
                            h('button', {
                              type: 'button',
                              class: wt(['cph-seg-sm-btn', { active: calInputMode.value === 'diff' }]),
                              style: { flex: '1' },
                              onClick: () => { calInputMode.value = 'diff'; },
                            }, '前后余额相减'),
                            h('button', {
                              type: 'button',
                              class: wt(['cph-seg-sm-btn', { active: calInputMode.value === 'direct' }]),
                              style: { flex: '1' },
                              onClick: () => { calInputMode.value = 'direct'; },
                            }, '直接填实扣积分'),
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
                        : h('div', { class: 'cph-ratio-field' }, [
                            h('label', { class: 'cph-ratio-lbl' }, '期间实际扣除积分'),
                            h('input', {
                              type: 'number', min: '0', step: 'any', class: 'input mono',
                              value: calDirectCredits.value,
                              onInput: (ev) => { calDirectCredits.value = Number(ev.target.value); },
                            }),
                          ]),
                      h('div', { class: 'cph-ratio-field-3' }, [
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
                      ]),
                      h('div', { class: 'cph-ratio-field' }, [
                        h('label', { class: 'cph-ratio-lbl' }, '备注说明（可选）'),
                        h('input', {
                          type: 'text', class: 'input',
                          placeholder: '如：CodeArts 实测 GLM-5.3 0.79x 10轮对话样本',
                          value: calNote.value,
                          onInput: (ev) => { calNote.value = ev.target.value; },
                        }),
                      ]),
                      h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                        h('button', {
                          type: 'button',
                          class: 'btn primary sm',
                          disabled: !cal.valid,
                          onClick: saveCalibration,
                        }, [h(Icon, { name: 'check', size: 13 }), ' 保存为该客户端参考比例']),
                        overrides.value[calTargetChannelId.value]
                          ? h('button', {
                              type: 'button',
                              class: 'btn sm',
                              onClick: () => clearCalibration(calTargetChannelId.value),
                            }, '恢复系统默认/实测')
                          : null,
                      ]),
                    ]),
              ]),

              // RIGHT: RESULT CARD + CROSS-CLIENT HORIZONTAL COMPARISON
              h('div', { class: 'cph-ratio-results' }, [
                calcMode.value === 'calibrate'
                  ? h('div', { class: 'cph-ratio-hero-box' }, [
                      h('div', { class: 'cph-ratio-hero-head' }, [
                        h('span', { class: 'pill purple' }, '反推校准预览'),
                        h('span', { class: 'text-muted', style: { 'font-size': '12px' } },
                          `目标：${mergedChannels.value.find((c) => c.channelId === calTargetChannelId.value)?.name || calTargetChannelId.value}`
                        ),
                      ]),
                      cal.valid
                        ? h('div', null, [
                            h('div', { class: 'cph-ratio-hero-num tabular' }, `1 积分 ≈ ${fmtExactNum(cal.tokensPerCredit, 1)} Tokens`),
                            h('div', { class: 'cph-ratio-hero-sub tabular' },
                              `每 1M Tokens ≈ ${fmtExactNum(cal.creditsPer1MTokens, 2)} 积分 · 每 1K Tokens ≈ ${fmtExactNum(cal.creditsPer1KTokens, 4)} 积分`
                            ),
                            h('div', { class: 'cph-ratio-hero-meta tabular' },
                              `实扣 ${fmtExactNum(cal.deducted, 2)} 积分 / 总计 ${fmtCompactTok(cal.totalTokens)} Tokens（加权等效 ${fmtCompactTok(cal.weightedTokens)}，加权比 ${fmtExactNum(cal.weightedTokensPerCredit, 1)}）`
                            ),
                          ])
                        : h('div', { class: 'text-muted', style: { padding: '14px 0', 'font-size': '13px' } }, '请输入有效的余额差值或实扣积分与 Token 数'),
                    ])
                  : h('div', { class: 'cph-ratio-hero-box' }, [
                      h('div', { class: 'cph-ratio-hero-head' }, [
                        h('span', { class: 'pill blue' }, sel?.name || '—'),
                        selectedModelObj.value
                          ? h('span', { class: 'pill purple mono' }, `${selectedModelObj.value.displayName || selectedModelObj.value.modelId} (${selectedModelObj.value.creditsTag || '1x'})`)
                          : null,
                        selCalc?.basisLabel ? h('span', { class: 'pill slate' }, selCalc.basisLabel) : null,
                      ]),
                      !selCalc?.available
                        ? h('div', { style: { padding: '12px 0' } }, [
                            h('div', { class: 'cph-ratio-hero-num', style: { 'font-size': '18px', color: 'var(--muted)' } }, '该客户端暂无实测比例数据'),
                            h('div', { class: 'text-muted', style: { 'font-size': '12px', 'margin-top': '6px' } },
                              '可切换至「网关理论倍率公式」查看估算，或点击「实测反推校准」录入一次实际消耗样本。'
                            ),
                            h('button', {
                              type: 'button',
                              class: 'btn sm primary',
                              style: { 'margin-top': '10px' },
                              onClick: () => { calTargetChannelId.value = sel?.channelId || 'codearts'; calcMode.value = 'calibrate'; },
                            }, '立即去校准该端 →'),
                          ])
                        : calcMode.value === 'credits-to-tokens'
                          ? h('div', null, [
                              h('div', { class: 'cph-ratio-hero-num tabular' },
                                selCalc.isFree ? '∞ 免费额度（不扣积分）' : `≈ ${fmtCompactTok(selCalc.estTokens)} Tokens`
                              ),
                              h('div', { class: 'cph-ratio-hero-sub tabular' },
                                selCalc.isFree
                                  ? '当前通道属于每日免费/匿名免费模型，不消耗积分比例'
                                  : `${fmtExactNum(creditsInput.value)} ${sel?.billingUnit || '积分'} 可跑约 ${Math.round(selCalc.estTokens).toLocaleString('zh-CN')} Tokens`
                              ),
                              !selCalc.isFree
                                ? h('div', { class: 'cph-ratio-hero-meta tabular' },
                                    `1 积分 ≈ ${fmtExactNum(selCalc.tokensPerCredit, 1)} Tokens · 1M Tokens ≈ ${fmtExactNum(selCalc.creditsPer1MTokens, 2)} 积分` +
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
                                selCalc.isFree ? '0 积分 (免费)' : `≈ ${fmtExactNum(selCalc.neededCredits, 2)} ${sel?.billingUnit || '积分'}`
                              ),
                              h('div', { class: 'cph-ratio-hero-sub tabular' },
                                selCalc.isFree
                                  ? '该通道为免费通道，本次 Token 消耗 0 积分'
                                  : `共 ${fmtCompactTok(wk.totalTokens)} Tokens · 1 积分 ≈ ${fmtExactNum(selCalc.tokensPerCredit, 1)} Tokens · 1M ≈ ${fmtExactNum(selCalc.creditsPer1MTokens, 2)} 积分`
                              ),
                              selCalc.affordableCalls != null
                                ? h('div', { class: 'cph-ratio-hero-meta tabular' },
                                    `按该端当前池剩余 ${fmtExactNum(sel?.remainCredits, 1)} ${sel?.billingUnit || '积分'} 计，可跑约 ${selCalc.affordableCalls.toLocaleString('zh-CN')} 次同等规模请求`
                                  )
                                : null,
                            ]),
                    ]),

                // Horizontal cross-client comparison bars
                h('div', { class: 'cph-ratio-bars-box' }, [
                  h('div', { class: 'cph-ratio-bars-head' }, [
                    h('strong', { style: { 'font-size': '12.5px' } },
                      calcMode.value === 'tokens-to-credits'
                        ? `同批 Token (${fmtCompactTok(wk.totalTokens)}) 各客户端耗积分对比`
                        : `同等 ${fmtExactNum(calcMode.value === 'calibrate' ? 1000 : creditsInput.value)} 积分各客户端可跑 Token 对比`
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
                        valText = `${fmtExactNum(row.neededCredits, 2)} ${row.channel.billingUnit || '积分'}`;
                      } else {
                        const crVal = calcMode.value === 'calibrate' ? 1000 : Math.max(0, Number(creditsInput.value || 0));
                        const tokOut = crVal * row.tokensPerCredit;
                        pctWidth = Math.max(3, Math.min(100, (row.tokensPerCredit / row.maxFiniteTpc) * 100));
                        valText = `${fmtCompactTok(tokOut)} Tok (${fmtExactNum(row.tokensPerCredit, 1)}/积分)`;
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

          // ─── ZONE 3: ALL-CLIENTS MATRIX TABLE ───
          h('section', { class: 'panel' }, [
            h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '8px' } }, [
              h('div', null, [
                h('div', { class: 'panel-title' }, `全部客户端「积分 vs Token」实测与规则全景表 (${matrixRows.value.length})`),
                h('div', { class: 'panel-subtitle' }, '自动比对后台积分快照与请求日志 Token（自动剔除签到/猫猫旅行入账及异常波动区间）；点击任意行即可带入上方计算器'),
              ]),
              h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                h('div', { class: 'cph-seg-sm' }, [
                  h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: matrixFilter.value === 'all' }]), onClick: () => { matrixFilter.value = 'all'; } }, `全部 (${mergedChannels.value.length})`),
                  h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: matrixFilter.value === 'known' }]), onClick: () => { matrixFilter.value = 'known'; } }, '已测/已知规则'),
                  h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: matrixFilter.value === 'active' }]), onClick: () => { matrixFilter.value = 'active'; } }, '有号/有调用'),
                ]),
                h('select', {
                  class: 'select',
                  style: { width: '170px', height: '30px', 'font-size': '12px' },
                  value: matrixSort.value,
                  onChange: (ev) => { matrixSort.value = ev.target.value; },
                }, [
                  h('option', { value: 'tpc-desc' }, '按 1 积分可跑 Token 排序'),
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
                    h('th', null, '比例来源'),
                    h('th', null, '1 积分 ≈ Tokens'),
                    h('th', null, '1M Tokens ≈ 积分'),
                    h('th', null, '实测样本 / 缓存率'),
                    h('th', null, '当前余量 → 可跑 Token'),
                    h('th', null, '模型倍率 / 操作'),
                  ]),
                ]),
                h('tbody', null, matrixRows.value.map((r) => {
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
                      h('span', { class: wt(['pill', r.st.cls]) }, r.st.text),
                      ch.gatewayScaleFactor != null
                        ? h('div', { class: 'text-muted mono', style: { 'font-size': '10.5px', 'margin-top': '2px' } }, `实扣=${ch.gatewayScaleFactor}×公式`)
                        : null,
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
                    h('td', { class: 'tabular' }, [
                      ch.matchedTokens > 0
                        ? h('div', null, [
                            h('div', { class: 'mono', style: { 'font-size': '12px' } }, `${fmtCompactTok(ch.matchedTokens)} / ${fmtExactNum(ch.matchedActualCredits)} 积分`),
                            h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, `缓存 ${Math.round((ch.matchedCacheHitRate || 0) * 1000) / 10}% · ${ch.matchedRequests} 次`),
                          ])
                        : ch.logs?.requests > 0
                          ? h('div', { class: 'text-muted', style: { 'font-size': '11.5px' } }, `日志 ${fmtCompactTok(ch.logs.totalTokens)} (${ch.logs.requests}次)`)
                          : h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '暂无调用样本'),
                    ]),
                    h('td', { class: 'tabular mono' }, [
                      ch.remainCredits != null
                        ? h('div', null, [
                            h('div', null, fmtExactNum(ch.remainCredits, 2)),
                            r.poolTokens != null
                              ? h('div', { class: 'text-muted', style: { 'font-size': '11px' } }, `≈ ${fmtCompactTok(r.poolTokens)} Tok`)
                              : null,
                          ])
                        : h('span', { class: 'text-muted' }, '—'),
                    ]),
                    h('td', { onClick: (ev) => ev.stopPropagation() }, [
                      h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'nowrap' } }, [
                        h('span', { class: 'pill slate mono', style: { 'font-size': '11px' } }, r.multRange),
                        !ch.isFree
                          ? h('button', {
                              type: 'button',
                              class: 'btn sm',
                              onClick: () => { calTargetChannelId.value = ch.channelId; calcMode.value = 'calibrate'; },
                            }, r.hasOverride ? '重校准' : '校准')
                          : null,
                      ]),
                    ]),
                  ]);
                })),
              ]),
            ]),
          ]),

          // ─── ZONE 4: MODEL MULTIPLIERS & SAMPLE AUDIT TRAIL ───
          h('div', { class: 'grid-2' }, [
            // Left: Selected client model multipliers & scaled per-model ratios
            h('section', { class: 'panel' }, [
              h('div', { class: 'panel-header' }, [
                h('div', null, [
                  h('div', { class: 'panel-title' }, `${sel?.name || '当前客户端'} 模型倍率与换算明细 (${selectedChannelModels.value.length})`),
                  h('div', { class: 'panel-subtitle' }, sel?.note || '各模型计费倍率与按倍率折算后的 1 积分可跑 Token'),
                ]),
                sel
                  ? h('button', {
                      type: 'button',
                      class: 'btn sm',
                      onClick: () => emit('open-channel', sel.channelId, 'models'),
                    }, '进入分舱 →')
                  : null,
              ]),
              h('div', { class: 'table-wrap' }, [
                h('table', null, [
                  h('thead', null, [
                    h('tr', null, [
                      h('th', null, '模型 ID'),
                      h('th', null, '官方倍率'),
                      h('th', null, '折算 1 积分 ≈ Tok'),
                      h('th', null, '累计调用'),
                    ]),
                  ]),
                  h('tbody', null,
                    !selectedChannelModels.value.length
                      ? [h('tr', { key: 'empty' }, [h('td', { colspan: '4', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '该通道暂未配置模型目录')])]
                      : selectedChannelModels.value.slice(0, 30).map((m) => {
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
                            h('td', { class: 'tabular mono' },
                              isFreeModel
                                ? '∞ 免费'
                                : (mMetrics?.available && mMetrics.tokensPerCredit != null)
                                  ? fmtCompactTok(mMetrics.tokensPerCredit)
                                  : '—'
                            ),
                            h('td', { class: 'tabular text-muted' },
                              m.requests > 0 ? `${fmtCompactTok(m.totalTokens)} (${m.requests}次)` : '—'
                            ),
                          ]);
                        })
                  ),
                ]),
              ]),
            ]),

            // Right: Snapshot Interval Audit Trail
            h('section', { class: 'panel' }, [
              h('div', { class: 'panel-header' }, [
                h('div', null, [
                  h('div', { class: 'panel-title' }, `快照区间实测溯源 (${auditSamples.value.length})`),
                  h('div', { class: 'panel-subtitle' }, '对齐相邻两次账号余额快照与区间请求日志，可一键带入校准器复算'),
                ]),
              ]),
              h('div', { class: 'table-wrap' }, [
                h('table', null, [
                  h('thead', null, [
                    h('tr', null, [
                      h('th', null, '账号 / 区间'),
                      h('th', null, '口径与Tokens'),
                      h('th', null, '实扣积分'),
                      h('th', null, '单样本比例'),
                    ]),
                  ]),
                  h('tbody', null,
                    !auditSamples.value.length
                      ? [h('tr', { key: 'no-s' }, [h('td', { colspan: '4', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '该端尚无对齐的快照与调用区间，跑通请求并刷新余额后将自动采集')])]
                      : auditSamples.value.slice(0, 20).map((s, idx) =>
                          h('tr', { key: `${s.accountId}-${s.endAt}-${idx}` }, [
                            h('td', null, [
                              h('div', { style: { 'font-weight': '600', 'font-size': '12px' } }, `${s.channelName ? s.channelName + ' · ' : ''}${s.accountName}`),
                              h('div', { class: 'text-muted mono', style: { 'font-size': '10.5px' } }, `${fmtDateTime(s.startAt)} → ${fmtDateTime(s.endAt)}`),
                            ]),
                            h('td', { class: 'tabular' }, [
                              h('div', { class: 'mono', style: { 'font-size': '12px' } }, `${fmtCompactTok(s.totalTokens)} (${s.requests}次)`),
                              h('div', { class: 'text-muted', style: { 'font-size': '10.5px' } },
                                `${sourceLabel(s.source)} · 缓存 ${Math.round((s.cacheHitRate || 0) * 1000) / 10}%` + (s.outlier ? ' · 已排除异常' : '')
                              ),
                            ]),
                            h('td', { class: 'tabular mono' }, [
                              h('strong', null, fmtExactNum(s.actualCredits, 2)),
                              s.rewardOffset > 0
                                ? h('div', { class: 'text-muted', style: { 'font-size': '10.5px' } }, `含回血+${s.rewardOffset}`)
                                : null,
                            ]),
                            h('td', { class: 'tabular mono' }, [
                              h('div', { style: { 'font-weight': '700', color: s.outlier ? 'var(--muted)' : 'var(--emerald)' } }, `${fmtExactNum(s.tokensPerCredit, 1)}/积分`),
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
            ]),
          ]),
        ]);
      };
    },
  });
}
