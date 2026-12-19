/* ZYAPI Flagship Global Router Command Center (v2 — Telemetry, Smart Health/Cost, Dry-Run Simulator & Optimizer) */
import { createVisibility } from './cph-visibility.js?v=1.17.0';

const ROUTE_STRATEGIES = [
  { value: 'channel-then-expiry', short: '顺位 · 舱内策略', label: '按渠道顺位优先（舱内尊重各分舱选号/权重策略）', pill: 'blue', desc: '按 P1→P2→P3 顺位逐级兜底；进入目标分舱后自动执行该分舱配置的选号策略（如按账号权重 Weighted-RR / FEFO / 低延迟）。' },
  { value: 'smart-health', short: '智能健康 / 低延迟', label: '智能健康感知（综合成功率 · EWMA 延迟 · 负载 · 权重）', pill: 'green', desc: '实时追踪各账号 EWMA 首字延迟、近期成功率与并发饱和度，自动绕开 429 高发或变慢的渠道，同时保留账号权重倾向。' },
  { value: 'cost-first', short: '低成本 / 性价比', label: '低成本优先（免费通道 → ¥/1M 最低 → 积分消耗最少）', pill: 'emerald', desc: '优先调度免费通道（0x/Free），其次按「积分与性价比」中配置的 ¥/1M 单价或实测积分消耗从低到高自动路由。' },
  { value: 'expiring-then-channel', short: '临期优先 · 兜底顺位', label: '跨渠道短期临期积分优先 → 再按顺位兜底', pill: 'amber', desc: '先耗尽全站短期签到/临期积分包（防止过期浪费），耗完后自动回归 P1→P2 顺位。' },
  { value: 'global-expiry-first', short: '全局 FEFO', label: '全局最早过期优先 (FEFO)', pill: 'amber', desc: '无视渠道顺位，全站所有目标中谁的积分包最早到期就先用谁。' },
  { value: 'weighted-rr', short: '目标加权轮询', label: '多渠道平滑加权轮询 (SWRR)', pill: 'purple', desc: '按各目标配置的权重比例（如 3:1）精确平滑分流，不扎堆冲击单一渠道。' },
  { value: 'balance-first', short: '高余额优先', label: '剩余积分最多优先', pill: 'slate', desc: '优先选择剩余积分最充裕的目标与账号。' },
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

export const CANONICAL_PREFIXES = ['pro/', 'sn-', 'trae-', 'zaicoding_', 'zai_', 'anthropic/', 'openai/', 'google/', 'deepseek-ai/', 'qwen/', 'meta-llama/', 'z-ai/', 'raccoon/', 'workbuddy-cn/', 'workbuddy-intl/', 'zcode-cn/', 'zcode-intl/', 'autoclaw-cn/', 'autoclaw-intl/', 'modelscope-cn/', 'modelscope-intl/', 'qoder-cn/', 'qoder-intl/', 'codearts/', 'huawei/', 'loomy/', 'imodel/', 'imodel-anthropic/', 'opencode/', 'officeace/', 'doubao/', 'doubao-work/', 'stepcode/', 'kimi-work/', 'kiro/', 'aws-quick/', 'phanthy-work/', 'bohrium/', 'bohr/', 'codex/', 'chatgpt/', 'gemini/', 'antigravity/', 'agy/'];
export function modelOptionLabel(m) {
  const uid = String(m?.upstreamId || m?.modelId || '').trim();
  const name = String(m?.displayName || m?.modelId || uid).trim();
  return uid && uid !== m?.modelId ? `${name} · ${m.modelId}` : name;
}
export function normalizeCanonicalModelKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^(pro\/|sn\-|trae\-|zaicoding\_|zai\_|anthropic\/|openai\/|google\/|deepseek\-ai\/|qwen\/|meta\-llama\/|z\-ai\/|raccoon\/|workbuddy\-cn\/|workbuddy\-intl\/|zcode\-cn\/|zcode\-intl\/|autoclaw\-cn\/|autoclaw\-intl\/|modelscope\-cn\/|modelscope\-intl\/|qoder\-cn\/|qoder\-intl\/|codearts\/|huawei\/|loomy\/|imodel\/|imodel\-anthropic\/|opencode\/|officeace\/|doubao\/|doubao\-work\/|stepcode\/|kimi\-work\/|kiro\/|aws\-quick\/|phanthy\-work\/|bohrium\/|bohr\/|codex\/|chatgpt\/|gemini\/|antigravity\/|agy\/)/, '')
    .replace(/-(p|sg|1017|solo|free)$/, '')
    .replace(/-(1017|sg)$/, '')
    .replace(/(\d)-(\d)/g, '$1.$2')
    .replace(/_/g, '-');
}

function stratMeta(val) {
  return ROUTE_STRATEGIES.find((s) => s.value === val) || ROUTE_STRATEGIES[0];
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

  const VALID_TABS = ['routes', 'simulate', 'runtime', 'playground'];
  let nextRid = 1;

  return defineComponent({
    name: 'GlobalRouterView',
    props: {
      channels: { type: Array, default: () => [] },
      initialTab: { type: String, default: 'routes' },
    },
    emits: ['notify', 'open-channel', 'tab-change', 'refresh-sidebar'],
    setup(props, { emit }) {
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

      const loading = ref(false);
      const syncingAllModels = ref(false);
      const copiedGateway = ref(false);
      const probingRouteId = ref('');
      const probeResults = ref({});

      // Route list filters
      const routeSearch = ref('');
      const routeStrategyFilter = ref('');
      const routeStatusFilter = ref('all'); // 'all' | 'enabled' | 'warn'
      const showSuggestions = ref(true);

      // Route editor modal
      const showModal = ref(false);
      const savingRoute = ref(false);
      const quickPickKey = ref('');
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

      // Snippet modal
      const showSnippet = ref(false);

      // Optimizer modal
      const optModal = ref(null); // { route, plan, changed, recommendedQueueTimeoutMs, applying }
      const loadingOptId = ref('');

      // Dry-run simulator state
      const simRouteId = ref('');
      const simInputTokens = ref(8000);
      const simSessionKey = ref('');
      const simBusy = ref(false);
      const simResult = ref(null);

      // Sticky filter
      const stickySearch = ref('');
      const playgroundModel = ref('');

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
        return targetTelemetry.value[`${cid}::${String(upstreamModel || '').toLowerCase()}`] || null;
      }

      function getRouteStat(r) {
        const keys = [r.unifiedModel, ...(r.aliases || [])].map((k) => String(k || '').toLowerCase()).filter(Boolean);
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

      function routeHasWarning(r) {
        if (!r.enabled) return false;
        const enabledT = (r.targets || []).filter((t) => t.enabled);
        if (enabledT.length === 0) return true;
        const st = getRouteStat(r);
        if (st.requests24h >= 5 && st.successRate24h != null && st.successRate24h < 0.9) return true;
        return enabledT.some((t) => enabledAccountsForChannel(t.channelId) === 0 || isTargetBlocked(t.channelId, t.upstreamModel));
      }

      const kpiMetrics = computed(() => {
        const enabledRoutes = routes.value.filter((r) => r.enabled).length;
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
          totalTargets,
          req24h,
          okRate24h: req24h > 0 ? ok24h / req24h : 1,
          failoverRate24h: req24h > 0 ? fo24h / req24h : 0,
          cooledChannels,
          weightedChannels,
        };
      });

      const filteredRoutes = computed(() => {
        const q = routeSearch.value.trim().toLowerCase();
        return routes.value.filter((r) => {
          if (routeStrategyFilter.value && r.strategy !== routeStrategyFilter.value) return false;
          if (routeStatusFilter.value === 'enabled' && !r.enabled) return false;
          if (routeStatusFilter.value === 'warn' && !routeHasWarning(r)) return false;
          if (!q) return true;
          const hay = [
            r.unifiedModel,
            r.displayName,
            ...(r.aliases || []),
            ...(r.targets || []).flatMap((t) => [t.channelId, t.upstreamModel]),
          ].join(' ').toLowerCase();
          return hay.includes(q);
        });
      });

      const filteredSticky = computed(() => {
        const q = stickySearch.value.trim().toLowerCase();
        if (!q) return stickySessions.value;
        return stickySessions.value.filter((s) =>
          `${s.stickyKey} ${s.channelName} ${s.accountName} ${s.upstreamModel}`.toLowerCase().includes(q)
        );
      });

      const playgroundModelOptions = computed(() => {
        const seen = new Set();
        const opts = [];
        for (const r of routes.value) {
          if (!seen.has(r.unifiedModel)) {
            seen.add(r.unifiedModel);
            opts.push({ id: r.unifiedModel, label: `${r.unifiedModel}（全局路由 · ${r.displayName || ''} · ${(r.targets || []).length} 顺位）` });
          }
        }
        for (const ch of sortedChannels.value) {
          const cid = ch.meta?.id;
          const accCnt = enabledAccountsForChannel(cid);
          for (const m of modelsForChannel(cid)) {
            if (m.enabled === false) continue;
            if (!seen.has(m.modelId)) {
              seen.add(m.modelId);
              opts.push({ id: m.modelId, label: `${m.modelId}（${ch.meta.name}${accCnt > 0 ? ` · ${accCnt}号` : ''}）` });
            }
          }
        }
        return opts;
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

      async function loadData(silent = false) {
        if (!silent) loading.value = true;
        try {
          const res = await R.apiFetch('/api/global-router/routes');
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
          if (!playgroundModel.value) {
            playgroundModel.value = routes.value[0]?.unifiedModel || playgroundModelOptions.value[0]?.id || '';
          }
          if (routes.value.length > 0 && (!simRouteId.value || !routes.value.some((r) => r.id === simRouteId.value))) {
            simRouteId.value = routes.value[0].id;
          }
        } catch (err) {
          if (!silent) emit('notify', err?.message || '加载全局路由数据失败', 'error');
        } finally {
          loading.value = false;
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

      function openCreate(presetGroupKey = '') {
        quickPickKey.value = presetGroupKey;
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
        } else {
          const firstCh = sortedChannels.value[0]?.meta?.id || 'workbuddy-cn';
          const firstM = enabledModelsForChannel(firstCh)[0];
          form.value.targets.push({
            _rid: nextRid++,
            channelId: firstCh,
            accountId: '',
            upstreamModel: firstM ? (firstM.upstreamId || firstM.modelId) : '',
            priority: 1,
            weight: 1,
            maxContextTokens: '',
            enabled: true,
            customMode: firstCh === 'custom-api',
          });
        }
        showModal.value = true;
      }

      function openEdit(r) {
        quickPickKey.value = '';
        form.value = {
          id: r.id,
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
        const hit = findMatchingModelInChannel(nextCh, form.value.unifiedModel) || enabledModelsForChannel(nextCh)[0];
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

      function onTargetChannelChange(t, newCid) {
        t.channelId = newCid;
        t.accountId = '';
        if (newCid === 'custom-api') {
          t.customMode = true;
          if (!t.upstreamModel) t.upstreamModel = form.value.unifiedModel;
          return;
        }
        const hit = findMatchingModelInChannel(newCid, form.value.unifiedModel) || enabledModelsForChannel(newCid)[0];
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
        savingRoute.value = true;
        try {
          const aliases = form.value.aliasesText.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
          const payload = {
            id: form.value.id || undefined,
            unifiedModel,
            displayName: form.value.displayName.trim() || unifiedModel,
            aliases,
            strategy: form.value.strategy,
            stickyTtlSec: Number(form.value.stickyTtlSec || 0),
            queueTimeoutMs: Number(form.value.queueTimeoutMs || 0),
            maxRetries: String(form.value.maxRetries ?? '').trim() === '' ? null : Number(form.value.maxRetries),
            enabled: Boolean(form.value.enabled),
            targets: form.value.targets.map((t, idx) => ({
              channelId: t.channelId,
              ...(t.accountId ? { accountId: t.accountId } : {}),
              upstreamModel: String(t.upstreamModel || unifiedModel).trim(),
              priority: idx + 1,
              weight: Math.max(1, Math.min(20, Math.round(Number(t.weight || 1)))),
              ...(String(t.maxContextTokens || '').trim() ? { maxContextTokens: Number(t.maxContextTokens) } : {}),
              enabled: t.enabled !== false,
            })),
          };
          const url = form.value.id ? `/api/global-router/routes/${encodeURIComponent(form.value.id)}` : '/api/global-router/routes';
          await R.apiFetch(url, { method: form.value.id ? 'PUT' : 'POST', body: JSON.stringify(payload) });
          showModal.value = false;
          emit('notify', `全局路由 [${unifiedModel}] 已保存`);
          await loadData(true);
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
            body: JSON.stringify({ enabled: !r.enabled }),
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
            body: JSON.stringify({ apply: true }),
          });
          optModal.value = null;
          emit('notify', `已应用 [${r.unifiedModel}] 智能顺位与队列优化`);
          await loadData(true);
        } catch (err) {
          emit('notify', `应用优化失败：${err?.message}`, 'error');
          if (optModal.value) optModal.value = { ...optModal.value, applying: false };
        }
      }

      async function runSimulation(targetRouteId = null) {
        const rid = targetRouteId || simRouteId.value;
        if (!rid) return;
        simRouteId.value = rid;
        simBusy.value = true;
        try {
          simResult.value = await R.apiFetch(`/api/global-router/routes/${encodeURIComponent(rid)}/simulate`, {
            method: 'POST',
            body: JSON.stringify({
              estimatedInputTokens: Math.max(0, Number(simInputTokens.value || 0)),
              sessionKey: simSessionKey.value.trim(),
            }),
          });
        } catch (err) {
          emit('notify', `仿真推演失败：${err?.message}`, 'error');
        } finally {
          simBusy.value = false;
        }
      }

      function jumpToSimulate(r) {
        simRouteId.value = r.id;
        switchTab('simulate');
        void runSimulation(r.id);
      }

      async function deleteStickyOne(key) {
        try {
          await R.apiFetch(`/api/global-router/sticky/${encodeURIComponent(key)}`, { method: 'DELETE' });
          emit('notify', '已解绑该粘性会话');
          await loadData(true);
        } catch (err) {
          emit('notify', err?.message || '解绑失败', 'error');
        }
      }

      async function clearAllSticky() {
        try {
          const res = await R.apiFetch('/api/global-router/sticky', { method: 'DELETE' });
          emit('notify', `已清空 ${res.cleared ?? 0} 条活跃粘性会话`);
          await loadData(true);
        } catch (err) {
          emit('notify', err?.message || '清空失败', 'error');
        }
      }

      const optimizingAll = ref(false);
      const reorderingKey = ref('');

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

      async function reorderTarget(r, payload) {
        const key = `${r.id}:${payload.fromIndex ?? payload.toggleIndex}`;
        if (reorderingKey.value) return;
        reorderingKey.value = key;
        try {
          await R.apiFetch(`/api/global-router/routes/${encodeURIComponent(r.id)}/reorder-targets`, {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          await loadData(true);
        } catch (err) {
          emit('notify', err?.message || '调整顺位失败', 'error');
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
        if (id === 'simulate' && simRouteId.value && !simResult.value) {
          void runSimulation(simRouteId.value);
        }
      }

      const curlSnippet = computed(() => {
        const sampleModel = routes.value[0]?.unifiedModel || 'glm-5.4';
        return `curl -X POST "${gatewayBaseUrl}/chat/completions" \\\n  -H "Content-Type: application/json" \\\n  -H "Authorization: Bearer YOUR_API_KEY" \\\n  -d '{"model":"${sampleModel}","messages":[{"role":"user","content":"Hello"}]}'`;
      });

      onMounted(() => {
        loadData(false);
        pollTimer = setInterval(() => {
          if (activeTab.value === 'routes' || activeTab.value === 'runtime') loadData(true);
        }, 15000);
      });
      onUnmounted(() => {
        if (pollTimer) clearInterval(pollTimer);
      });

      return () => {
        const km = kpiMetrics.value;
        const activeStrat = stratMeta(form.value.strategy);
        const targetWeightSum = form.value.targets.filter((t) => t.enabled !== false).reduce((s, t) => s + Math.max(1, Number(t.weight || 1)), 0) || 1;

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
                      h('span', { class: 'pill blue' }, `${km.enabledRoutes}/${km.totalRoutes} 条启用`),
                      totalInFlight.value > 0 ? h('span', { class: 'pill green' }, `并发中 ${totalInFlight.value}`) : null,
                      km.cooledChannels > 0 ? h('span', { class: 'pill amber' }, `${km.cooledChannels} 舱冷却`) : null,
                    ]),
                    h('p', { class: 'page-desc' }, '跨渠道异名聚合、上下文自动分层、智能健康/低成本调度、舱内账号权重联动与全链路仿真诊断。'),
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
                  h('button', { type: 'button', class: 'btn sm', disabled: optimizingAll.value || routes.value.length === 0, onClick: optimizeAllRoutes }, optimizingAll.value ? '批量优化中...' : '一键优化全部'),
                  h('button', { type: 'button', class: 'btn primary sm', onClick: () => openCreate('') }, [
                    h(R.Icon, { name: 'plus', size: 13 }),
                    ' 新建路由',
                  ]),
                ]),
              ]),
              h('nav', { class: 'tabs-bar' }, [
                h('button', { type: 'button', class: wt(['tab-btn', { active: activeTab.value === 'routes' }]), onClick: () => switchTab('routes') }, [
                  h(R.Icon, { name: 'route', size: 14 }),
                  h('span', null, '路由规则'),
                  h('span', { class: 'tab-count' }, String(routes.value.length)),
                ]),
                h('button', { type: 'button', class: wt(['tab-btn', { active: activeTab.value === 'simulate' }]), onClick: () => switchTab('simulate') }, [
                  h(R.Icon, { name: 'cpu', size: 14 }),
                  h('span', null, '路由决策仿真'),
                ]),
                h('button', { type: 'button', class: wt(['tab-btn', { active: activeTab.value === 'runtime' }]), onClick: () => switchTab('runtime') }, [
                  h(R.Icon, { name: 'zap', size: 14 }),
                  h('span', null, '粘性 & 通道权重池'),
                  h('span', { class: 'tab-count' }, String(stickySessions.value.length)),
                ]),
                h('button', { type: 'button', class: wt(['tab-btn', { active: activeTab.value === 'playground' }]), onClick: () => switchTab('playground') }, [
                  h(R.Icon, { name: 'play', size: 14 }),
                  h('span', null, '模型测试场'),
                ]),
              ]),
            ]),
          ]),

          h('div', { class: 'workspace-body' }, [
            // ─── TAB 1: ROUTES ───
            activeTab.value === 'routes'
              ? h('div', { key: 'tab-routes', style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
                  // KPI strip
                  h('div', { class: 'cph-cr-kpi-grid' }, [
                    h('div', { class: 'cph-cr-kpi', style: { '--cr-accent': '#0284C7' } }, [
                      h('div', { class: 'cph-cr-kpi-head' }, [
                        h('span', null, '全局路由 / 活跃顺位'),
                        h('span', { class: 'pill blue' }, `${km.totalTargets} 顺位`),
                      ]),
                      h('div', { class: 'cph-cr-kpi-val tabular' }, `${km.enabledRoutes} / ${km.totalRoutes}`),
                      h('div', { class: 'cph-cr-kpi-sub' }, `已配置舱内账号权重/加权轮询的渠道：${km.weightedChannels} 个`),
                    ]),
                    h('div', { class: 'cph-cr-kpi', style: { '--cr-accent': '#059669' } }, [
                      h('div', { class: 'cph-cr-kpi-head' }, [
                        h('span', null, '24h 路由请求 & 成功率'),
                        km.req24h > 0 ? h('span', { class: wt(['pill', km.okRate24h >= 0.97 ? 'green' : km.okRate24h >= 0.9 ? 'amber' : 'red']) }, fmtPct(km.okRate24h)) : null,
                      ]),
                      h('div', { class: 'cph-cr-kpi-val tabular text-emerald' }, fmtNum(km.req24h)),
                      h('div', { class: 'cph-cr-kpi-sub tabular' }, `24h 故障切换率 ${fmtPct(km.failoverRate24h)} · 实时 EWMA 健康追踪已开启`),
                    ]),
                    h('div', { class: 'cph-cr-kpi', style: { '--cr-accent': '#4F46E5' } }, [
                      h('div', { class: 'cph-cr-kpi-head' }, [
                        h('span', null, '实时并发 / 活跃粘性'),
                        runtime.value.queuedRequests > 0 ? h('span', { class: 'pill amber' }, `排队 ${runtime.value.queuedRequests}`) : null,
                      ]),
                      h('div', { class: 'cph-cr-kpi-val tabular text-accent' }, `${totalInFlight.value} / ${stickySessions.value.length}`),
                      h('div', { class: 'cph-cr-kpi-sub' }, [
                        h('span', null, '粘性缓存命中保持同号同通道'),
                        h('button', { type: 'button', class: 'cph-kpi-inline-link', onClick: () => switchTab('runtime') }, '管理粘性 →'),
                      ]),
                    ]),
                    h('div', { class: 'cph-cr-kpi', style: { '--cr-accent': km.cooledChannels > 0 ? '#D97706' : '#10B981' } }, [
                      h('div', { class: 'cph-cr-kpi-head' }, [
                        h('span', null, '通道冷却 & 上下文学习'),
                        learnedCtx.value.length > 0 ? h('span', { class: 'pill purple' }, `${learnedCtx.value.length} 条上限`) : null,
                      ]),
                      h('div', { class: wt(['cph-cr-kpi-val tabular', km.cooledChannels > 0 ? 'text-amber' : 'text-emerald']) }, km.cooledChannels > 0 ? `${km.cooledChannels} 舱冷却` : '全部健康'),
                      h('div', { class: 'cph-cr-kpi-sub' }, [
                        h('span', null, '超长上下文自动分流 1M 通道'),
                        h('button', { type: 'button', class: 'cph-kpi-inline-link', onClick: () => switchTab('simulate') }, '去仿真 →'),
                      ]),
                    ]),
                  ]),

                  // Suggested unrouted cross-channel models
                  suggestedCrossChannelGroups.value.length > 0 && showSuggestions.value
                    ? h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                        h('div', { class: 'panel-header', style: { padding: '9px 14px' } }, [
                          h('div', { class: 'row', style: { gap: '8px' } }, [
                            h('span', { class: 'pill blue' }, '自动发现'),
                            h('strong', { style: { 'font-size': '13px' } }, `发现 ${suggestedCrossChannelGroups.value.length} 个跨多渠道可聚合模型，一键创建全局容灾路由`),
                          ]),
                          h('button', { type: 'button', class: 'btn ghost sm', onClick: () => { showSuggestions.value = false; } }, '收起'),
                        ]),
                        h('div', { class: 'panel-body', style: { padding: '10px 14px', display: 'flex', 'flex-wrap': 'wrap', gap: '8px' } },
                          suggestedCrossChannelGroups.value.map((g) =>
                            h('button', {
                              key: g.key,
                              type: 'button',
                              class: 'cph-capi-route-pill',
                              onClick: () => openCreate(g.key),
                            }, [
                              h('span', { class: 'mono', style: { 'font-weight': '600' } }, g.unifiedModel),
                              h('span', { class: 'pill green', style: { 'font-size': '10px', padding: '0 5px' } }, `${g.enabledChannelCount} 渠道`),
                              h('span', { style: { color: 'var(--accent)', 'font-weight': '600' } }, '+ 聚合'),
                            ])
                          )
                        ),
                      ])
                    : null,

                  // Filter toolbar
                  h('div', { class: 'cph-capi-toolbar', style: { 'margin-bottom': '0' } }, [
                    h('div', { class: 'cph-capi-toolbar-left' }, [
                      h('input', {
                        type: 'text',
                        class: 'input cph-cr-search',
                        placeholder: '搜模型名 / 别名 / 目标渠道...',
                        value: routeSearch.value,
                        onInput: (ev) => { routeSearch.value = ev.target.value; },
                      }),
                      h('select', {
                        class: 'select',
                        style: { width: '165px', height: '32px', padding: '0 26px 0 10px', 'font-size': '12px' },
                        value: routeStrategyFilter.value,
                        onChange: (ev) => { routeStrategyFilter.value = ev.target.value; },
                      }, [
                        h('option', { value: '' }, '全部路由策略'),
                        ...ROUTE_STRATEGIES.map((s) => h('option', { key: s.value, value: s.value }, s.short)),
                      ]),
                    ]),
                    h('div', { class: 'cph-capi-toolbar-right' }, [
                      h('div', { class: 'cph-seg-sm' }, [
                        ['all', `全部 (${routes.value.length})`],
                        ['enabled', `已启用 (${km.enabledRoutes})`],
                        ['warn', `含告警 (${routes.value.filter(routeHasWarning).length})`],
                      ].map(([id, lbl]) => h('button', {
                        key: id,
                        type: 'button',
                        class: wt(['cph-seg-sm-btn', { active: routeStatusFilter.value === id }]),
                        onClick: () => { routeStatusFilter.value = id; },
                      }, lbl))),
                      h('button', { type: 'button', class: 'btn sm', disabled: loading.value, onClick: () => loadData(false) }, [
                        h(R.Icon, { name: 'refresh', size: 13 }),
                        loading.value ? ' 刷新中' : ' 刷新',
                      ]),
                    ]),
                  ]),

                  // Route cards
                  filteredRoutes.value.length === 0
                    ? h('section', { class: 'panel' }, [
                        h('div', { class: 'panel-body', style: { 'text-align': 'center', padding: '36px 16px' } }, [
                          h('div', { class: 'text-muted', style: { 'margin-bottom': '12px' } }, routes.value.length === 0 ? '暂无全局路由规则，点击右上角「新建路由」聚合多渠道同模型' : '当前筛选条件下无匹配路由'),
                          routes.value.length === 0 ? h('button', { type: 'button', class: 'btn primary sm', onClick: () => openCreate('') }, '+ 创建首条全局路由') : null,
                        ]),
                      ])
                    : h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } },
                        filteredRoutes.value.map((r) => {
                          const sm = stratMeta(r.strategy);
                          const st = getRouteStat(r);
                          const hasWarn = routeHasWarning(r);
                          const pResList = probeResults.value[r.id] || null;
                          const enTargets = (r.targets || []).filter((t) => t.enabled);
                          const wSum = enTargets.reduce((s, t) => s + Math.max(1, Number(t.weight || 1)), 0) || 1;
                          return h('section', { key: r.id, class: wt(['panel cph-rt-card', { 'is-disabled': !r.enabled, 'is-warn': hasWarn }]) }, [
                            h('div', { class: 'panel-header', style: { 'flex-wrap': 'wrap', gap: '10px', padding: '11px 16px' } }, [
                              h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap', 'min-width': '0', flex: '1' } }, [
                                h('span', { class: wt(['cph-capi-dot', !r.enabled ? 'off' : hasWarn ? 'warn' : 'ok']) }),
                                h('strong', { class: 'mono', style: { 'font-size': '14.5px', color: 'var(--ink)' } }, r.unifiedModel),
                                r.displayName && r.displayName !== r.unifiedModel ? h('span', { class: 'text-muted', style: { 'font-size': '12px' } }, r.displayName) : null,
                                h('span', { class: wt(['pill', sm.pill]) }, sm.short),
                                ...(r.aliases || []).slice(0, 3).map((al) => h('span', { key: al, class: 'pill slate mono', style: { 'font-size': '10.5px' } }, `别名:${al}`)),
                                h('span', { class: 'text-muted tabular', style: { 'font-size': '11.5px' } }, `粘性 ${r.stickyTtlSec}s · 排队 ${Math.round((r.queueTimeoutMs || 0) / 1000)}s · 重试 ${r.maxRetries != null ? r.maxRetries : '继承'}`),
                                st.requests24h > 0
                                  ? h('span', { class: wt(['pill', st.successRate24h >= 0.96 ? 'green' : st.successRate24h >= 0.88 ? 'amber' : 'red']), style: { 'font-size': '11px' } },
                                      `24h ${st.requests24h}次 · 成功 ${fmtPct(st.successRate24h)}` +
                                      (st.failovers24h > 0 ? ` · 切换 ${st.failovers24h}` : '') +
                                      (st.avgTtftMs ? ` · 首字 ${fmtMs(st.avgTtftMs)}` : '')
                                    )
                                  : null,
                              ]),
                              h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                                h('button', { type: 'button', class: 'btn sm', disabled: probingRouteId.value === r.id, onClick: () => probeRoute(r) }, probingRouteId.value === r.id ? '探测中...' : '全顺位探针'),
                                h('button', { type: 'button', class: 'btn sm', onClick: () => jumpToSimulate(r) }, '仿真'),
                                h('button', { type: 'button', class: 'btn sm', disabled: loadingOptId.value === r.id, onClick: () => previewOptimize(r) }, loadingOptId.value === r.id ? '分析中...' : '智能优化'),
                                h('button', { type: 'button', class: 'btn sm', onClick: () => openEdit(r) }, '编辑'),
                                h('button', { type: 'button', class: 'btn sm', onClick: () => toggleRouteEnabled(r) }, r.enabled ? '停用' : '启用'),
                                h('button', { type: 'button', class: 'btn danger sm', onClick: () => deleteRoute(r) }, '删除'),
                              ]),
                            ]),
                            h('div', { class: 'panel-body', style: { padding: '12px 16px' } }, [
                              h('div', { class: 'cph-rt-target-grid' },
                                (r.targets || []).map((t, tIdx) => {
                                  const br = brand(t.channelId);
                                  const pool = getPool(t.channelId);
                                  const tele = getTargetTele(t.channelId, t.upstreamModel);
                                  const blocked = isTargetBlocked(t.channelId, t.upstreamModel);
                                  const pHit = pResList ? pResList.find((x) => x.channelId === t.channelId && x.upstreamModel === t.upstreamModel) : null;
                                  const innerLbl = INNER_STRAT_LABELS[pool?.loadBalanceStrategy] || pool?.loadBalanceStrategy || 'FEFO';
                                  const wPct = Math.round((Math.max(1, Number(t.weight || 1)) / wSum) * 100);
                                  return h('div', {
                                    key: `${t.channelId}:${t.accountId || ''}:${t.upstreamModel}:${tIdx}`,
                                    class: wt(['cph-rt-target-item', { 'is-off': !t.enabled, 'is-blocked': blocked || (pool && pool.enabledAccounts === 0) }]),
                                  }, [
                                    h('div', { class: 'cph-rt-target-top' }, [
                                      h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'nowrap', 'min-width': '0', flex: '1' } }, [
                                        h('span', { class: 'cph-rt-prio mono' }, r.strategy === 'weighted-rr' ? `权${t.weight || 1}(${wPct}%)` : `P${t.priority}`),
                                        h('span', { class: 'ch-badge', style: { width: '20px', height: '20px', 'font-size': '9px', background: br.bg, color: br.color, borderColor: br.border } }, br.icon || t.channelId.slice(0, 2)),
                                        h('button', {
                                          type: 'button',
                                          class: 'cph-link-btn',
                                          style: { 'font-weight': '600', 'font-size': '12.5px', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' },
                                          onClick: () => emit('open-channel', t.channelId, 'accounts'),
                                        }, pool?.channelName || t.channelId),
                                      ]),
                                      t.maxContextTokens ? h('span', { class: 'cph-ctx-badge is-long' }, fmtCtx(t.maxContextTokens)) : null,
                                      blocked ? h('span', { class: 'pill red', style: { 'font-size': '10px', padding: '0 5px' } }, '冷却中') : null,
                                      (r.targets || []).length > 1
                                        ? h('div', { class: 'row', style: { gap: '2px', 'flex-shrink': '0' } }, [
                                            tIdx > 0
                                              ? h('button', { type: 'button', class: 'btn ghost sm', style: { padding: '0 4px', height: '20px', 'font-size': '11px' }, title: '上移顺位', disabled: !!reorderingKey.value, onClick: () => reorderTarget(r, { fromIndex: tIdx, toIndex: tIdx - 1 }) }, '↑')
                                              : null,
                                            tIdx < (r.targets || []).length - 1
                                              ? h('button', { type: 'button', class: 'btn ghost sm', style: { padding: '0 4px', height: '20px', 'font-size': '11px' }, title: '下移顺位', disabled: !!reorderingKey.value, onClick: () => reorderTarget(r, { fromIndex: tIdx, toIndex: tIdx + 1 }) }, '↓')
                                              : null,
                                            h('button', { type: 'button', class: 'btn ghost sm', style: { padding: '0 4px', height: '20px', 'font-size': '10px' }, title: t.enabled ? '停用该顺位' : '启用该顺位', disabled: !!reorderingKey.value, onClick: () => reorderTarget(r, { toggleIndex: tIdx }) }, t.enabled ? '停' : '启'),
                                          ])
                                        : null,
                                    ]),
                                    h('div', { class: 'mono', style: { 'font-size': '11.5px', color: 'var(--ink-secondary)', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }, title: t.upstreamModel }, t.upstreamModel),
                                    h('div', { class: 'cph-rt-target-meta tabular' }, [
                                      h('span', { class: wt(['pill', (pool?.enabledAccounts || 0) > 0 ? 'slate' : 'red']), style: { 'font-size': '10px', padding: '0 5px' } }, `${pool?.enabledAccounts ?? 0} 号`),
                                      pool && pool.maxCapTotal > 0
                                        ? h('span', { class: wt(['pill', pool.inFlightTotal >= pool.maxCapTotal ? 'amber' : 'slate']), style: { 'font-size': '10px', padding: '0 5px' } }, `并发 ${pool.inFlightTotal}/${pool.maxCapTotal}`)
                                        : null,
                                      h('span', { class: wt(['pill', pool?.loadBalanceStrategy === 'weighted-rr' ? 'purple' : 'slate']), style: { 'font-size': '10px', padding: '0 5px' } }, `舱内:${innerLbl}`),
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
                                  ]);
                                })
                              ),
                            ]),
                          ]);
                        })
                      ),
                ])

            // ─── TAB 2: DRY-RUN ROUTE SIMULATOR ───
            : activeTab.value === 'simulate'
              ? h('div', { key: 'tab-sim', style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
                  h('section', { class: 'panel', style: { 'margin-bottom': '0' } }, [
                    h('div', { class: 'panel-header' }, [
                      h('div', null, [
                        h('div', { class: 'panel-title' }, '路由决策仿真器（零副作用推演）'),
                        h('div', { class: 'panel-subtitle' }, '输入任意上下文 Token 规模与会话 Key，无损推演当前全局策略 + 舱内选号/账号权重 + 上下文分流 + 冷却过滤的真实落点'),
                      ]),
                    ]),
                    h('div', { class: 'panel-body', style: { display: 'flex', 'flex-direction': 'column', gap: '12px' } }, [
                      h('div', { class: 'cph-ratio-field-3' }, [
                        h('div', { class: 'cph-ratio-field' }, [
                          h('label', { class: 'cph-ratio-lbl' }, '选择要仿真的全局路由'),
                          h('select', {
                            class: 'select',
                            value: simRouteId.value,
                            onChange: (ev) => { simRouteId.value = ev.target.value; void runSimulation(ev.target.value); },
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
                          h('label', { class: 'cph-ratio-lbl' }, '可选 Session Key（验证粘性命中）'),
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
                              onClick: () => { simInputTokens.value = p.tokens; void runSimulation(); },
                            }, p.label)
                          )
                        ),
                        h('button', { type: 'button', class: 'btn primary sm', disabled: simBusy.value || !simRouteId.value, onClick: () => runSimulation() }, simBusy.value ? '推演中...' : '立即运行仿真'),
                      ]),
                    ]),
                  ]),

                  simResult.value
                    ? h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
                        h('div', { class: 'cph-ratio-hero-box' }, [
                          h('div', { class: 'cph-ratio-hero-head' }, [
                            h('span', { class: wt(['pill', simResult.value.selected ? 'green' : 'red']) }, simResult.value.selected ? '推演命中首落点' : '无可用落点 (将返回 429)'),
                            h('span', { class: 'pill blue' }, `策略: ${stratMeta(simResult.value.strategy).short}`),
                            h('span', { class: wt(['pill', simResult.value.contextDecision?.mode === 'overflow-long' ? 'purple' : 'slate']) },
                              simResult.value.contextDecision?.mode === 'overflow-long' ? '上下文分流: 1M 长文本档' : '上下文档位: 常规'
                            ),
                            simResult.value.stickyMatch?.eligible ? h('span', { class: 'pill green' }, `命中粘性会话 (剩余 ${simResult.value.stickyMatch.remainingSec}s)`) : null,
                          ]),
                          simResult.value.selected
                            ? h('div', null, [
                                h('div', { class: 'cph-ratio-hero-num' }, `${simResult.value.selected.channelName} → ${simResult.value.selected.accountName}`),
                                h('div', { class: 'cph-ratio-hero-sub mono' }, `上游模型: ${simResult.value.selected.upstreamModel} · 舱内策略: ${INNER_STRAT_LABELS[simResult.value.selected.channelStrategy] || simResult.value.selected.channelStrategy} · 账号权重: ${simResult.value.selected.accountWeight} (占 ${simResult.value.selected.accountWeightSharePct}%)`),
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
                                h('th', null, '账号 / 舱内权重'),
                                h('th', null, '健康分 / 延迟'),
                                h('th', null, '成本预估'),
                                h('th', null, '余额 / 并发'),
                              ])]),
                              h('tbody', null,
                                !(simResult.value.rankedCandidates || []).length
                                  ? [h('tr', { key: 'empty-sim' }, [h('td', { colspan: '6', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '暂无可用候选账号')])]
                                  : simResult.value.rankedCandidates.map((c, idx) => h('tr', { key: `${c.channelId}:${c.accountId}:${idx}` }, [
                                      h('td', null, [h('span', { class: wt(['cph-ratio-rank-badge', { top1: idx === 0 }]) }, idx === 0 ? '首落点' : `#${idx + 1}`)]),
                                      h('td', null, [
                                        h('div', { style: { 'font-weight': '600' } }, c.channelName),
                                        h('div', { class: 'text-muted mono', style: { 'font-size': '11px' } }, `${c.upstreamModel} · P${c.targetPriority}`),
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
                                        h('div', null, c.remainCredits != null ? fmtNum(Math.round(c.remainCredits)) : '—'),
                                        h('div', { class: 'text-muted', style: { 'font-size': '10.5px' } }, `并发 ${c.inFlight}/${c.effectiveMaxConcurrency}`),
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
                    : null,
                ])

            // ─── TAB 3: RUNTIME STICKY + LEARNED CONTEXT + CHANNEL WEIGHT POOLS ───
            : activeTab.value === 'runtime'
              ? h('div', { key: 'tab-runtime', style: { display: 'flex', 'flex-direction': 'column', gap: '14px' } }, [
                  runtime.value.queueStats && h('section', { class: 'panel' }, [
                    h('div', { class: 'panel-title' }, '排队与限速'),
                    h('p', { class: 'panel-subtitle' }, `当前排队 ${runtime.value.queuedRequests} / ${runtime.value.maxWaiters} · 最久等待 ${runtime.value.queueStats.oldestMs} ms · 峰值 ${runtime.value.queueStats.peak}`),
                    h('p', { class: 'panel-subtitle' }, `本次进程启动后：排队后获准 ${runtime.value.queueStats.admitted} 次，平均等待 ${runtime.value.queueStats.admitted ? Math.round(runtime.value.queueStats.waitedMs / runtime.value.queueStats.admitted) + ' ms' : '—'} · 超时 ${runtime.value.queueStats.timedOut} · 队满 ${runtime.value.queueStats.full} · 取消 ${runtime.value.queueStats.cancelled}`),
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
                          h('th', null, '反代专区'),
                          h('th', null, '舱内选号策略'),
                          h('th', null, '启用账号 / 总权重'),
                          h('th', null, '实时并发 / 上限'),
                          h('th', null, '余额 / 冷却'),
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
                                h('td', { class: 'tabular mono' }, `${p.enabledAccounts}/${p.totalAccounts} 号 · 总权 ${p.totalWeight}`),
                                h('td', { class: 'tabular mono' }, `${p.inFlightTotal} / ${p.maxCapTotal}`),
                                h('td', { class: 'tabular' }, [
                                  h('span', { class: 'mono' }, p.totalRemainCredits != null ? fmtNum(Math.round(p.totalRemainCredits)) : '—'),
                                  p.activeCooldownCount > 0 ? h('span', { class: 'pill red', style: { 'margin-left': '6px', 'font-size': '10px' } }, `冷却 ${p.activeCooldownCount}`) : null,
                                  p.sunk429Count > 0 ? h('span', { class: 'pill amber', style: { 'margin-left': '4px', 'font-size': '10px' } }, `429沉降 ${p.sunk429Count}`) : null,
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
                        h('div', { class: 'panel-title' }, `活跃粘性会话 (${filteredSticky.value.length})`),
                        h('div', { class: 'panel-subtitle' }, '保持多轮 Prompt Cache 命中同一账号，支持按单条解绑或全量清空'),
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
                          h('th', null, '粘性 Key'),
                          h('th', null, '绑定渠道 / 账号'),
                          h('th', null, '上游模型'),
                          h('th', null, '状态 / 剩余 TTL'),
                          h('th', null, '操作'),
                        ])]),
                        h('tbody', null,
                          filteredSticky.value.length === 0
                            ? [h('tr', { key: 'no-st' }, [h('td', { colspan: '5', class: 'text-muted', style: { 'text-align': 'center', padding: '18px' } }, '当前无活跃粘性会话')])]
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
            : h('div', { key: 'tab-pg' }, [
                R.components?.ModelPlayground
                  ? h(R.components.ModelPlayground, {
                      modelId: playgroundModel.value,
                      selectedModel: selectedPlaygroundModel.value,
                      modelOptions: playgroundModelOptions.value,
                      'onUpdate:modelId': (v) => { playgroundModel.value = v; },
                    })
                  : h('div', { class: 'text-muted', style: { padding: '24px', 'text-align': 'center' } }, '测试场组件未加载'),
              ]),
          ]),

          // ─── ROUTE CREATE / EDIT MODAL ───
          showModal.value
            ? h('div', { class: 'modal-mask', onClick: (ev) => { if (ev.target === ev.currentTarget) showModal.value = false; } }, [
                h('div', { class: 'modal-box', style: { 'max-width': '820px' } }, [
                  h('div', { class: 'modal-header' }, [
                    h('div', { class: 'modal-title' }, form.value.id ? `编辑全局路由 · ${form.value.unifiedModel}` : '新建全局智能路由'),
                    h('button', { type: 'button', class: 'btn ghost sm', onClick: () => { showModal.value = false; } }, '关闭'),
                  ]),
                  !form.value.id && discoveredModelGroups.value.length > 0
                    ? h('div', { class: 'field', style: { 'margin-bottom': '12px' } }, [
                        h('label', null, '快捷模板（自动识别跨渠道同模型并填入顺位）'),
                        h('select', {
                          class: 'select',
                          value: quickPickKey.value,
                          onChange: (ev) => { quickPickKey.value = ev.target.value; applyModelGroupToForm(ev.target.value); },
                        }, [
                          h('option', { value: '' }, '— 选择已发现模型快速填充 —'),
                          ...discoveredModelGroups.value.slice(0, 40).map((g) =>
                            h('option', { key: g.key, value: g.key }, `${g.unifiedModel} (${g.enabledChannelCount} 活跃渠道 / 共 ${g.entries.length} 渠道)${g.routed ? ' [已建]' : ''}`)
                          ),
                        ]),
                      ])
                    : null,
                  h('div', { class: 'cph-ratio-field-grid', style: { 'margin-bottom': '10px' } }, [
                    h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                      h('label', null, '对外统一模型名 (unifiedModel) *'),
                      h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'nowrap' } }, [
                        h('input', { type: 'text', class: 'input mono', style: { flex: '1' }, placeholder: '如 glm-5.4 / claude-sonnet-4-5', value: form.value.unifiedModel, onInput: (ev) => { form.value.unifiedModel = ev.target.value; } }),
                        h('button', { type: 'button', class: 'btn sm', onClick: autoMatchTargets }, '自动匹配顺位'),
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
                      h('label', null, '粘性会话 TTL (秒, 0=关)'),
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

                  h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '8px' } }, [
                    h('strong', { style: { 'font-size': '13px' } }, `上游目标顺位 (${form.value.targets.length})`),
                    h('button', { type: 'button', class: 'btn sm', onClick: addTargetRow }, '+ 添加目标渠道'),
                  ]),
                  h('div', { style: { display: 'flex', 'flex-direction': 'column', gap: '8px', 'max-height': '280px', 'overflow-y': 'auto', 'margin-bottom': '14px' } },
                    form.value.targets.map((t, idx) => {
                      const chModels = enabledModelsForChannel(t.channelId);
                      const wPct = Math.round((Math.max(1, Number(t.weight || 1)) / targetWeightSum) * 100);
                      return h('div', { key: t._rid, class: 'cph-rt-edit-row' }, [
                        h('span', { class: 'cph-rt-prio mono' }, `P${idx + 1}`),
                        h('select', {
                          class: 'select',
                          style: { width: '155px', height: '30px', 'font-size': '12px' },
                          value: t.channelId,
                          onChange: (ev) => onTargetChannelChange(t, ev.target.value),
                        }, sortedChannels.value.map((c) => h('option', { key: c.meta.id, value: c.meta.id }, `${c.meta.name} (${enabledAccountsForChannel(c.meta.id)}号)`))),
                        t.channelId === 'custom-api'
                          ? h('select', {
                              key: 'ep-sel',
                              class: 'select',
                              style: { width: '130px', height: '30px', 'font-size': '12px' },
                              value: t.accountId,
                              onChange: (ev) => { t.accountId = ev.target.value; },
                            }, [
                              h('option', { value: '' }, '全部匹配端点'),
                              ...customApiEndpoints.value.map((ep) => h('option', { key: ep.id, value: ep.id }, ep.name)),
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
                              placeholder: '上游模型名',
                              value: t.upstreamModel,
                              onInput: (ev) => { t.upstreamModel = ev.target.value; },
                            }),
                        h('input', {
                          type: 'number',
                          min: '1',
                          max: '20',
                          class: 'input mono',
                          style: { width: '58px', height: '30px', 'font-size': '12px', padding: '0 6px' },
                          title: `顺位权重 (当前占比 ${wPct}%)`,
                          value: t.weight,
                          onInput: (ev) => { t.weight = Math.max(1, Number(ev.target.value) || 1); },
                        }),
                        h('input', {
                          type: 'number',
                          min: '0',
                          step: '10000',
                          class: 'input mono',
                          style: { width: '88px', height: '30px', 'font-size': '11.5px', padding: '0 6px' },
                          placeholder: '上下文上限',
                          title: '可选：最大上下文 Token 数（如 300000 / 1000000）',
                          value: t.maxContextTokens,
                          onInput: (ev) => { t.maxContextTokens = ev.target.value; },
                        }),
                        h('div', { class: 'row', style: { gap: '3px', 'flex-wrap': 'nowrap' } }, [
                          h('button', { type: 'button', class: 'cph-ratio-chip', disabled: idx === 0, onClick: () => moveTarget(idx, -1) }, '↑'),
                          h('button', { type: 'button', class: 'cph-ratio-chip', disabled: idx === form.value.targets.length - 1, onClick: () => moveTarget(idx, 1) }, '↓'),
                          h('button', { type: 'button', class: 'cph-ratio-chip', style: { color: '#DC2626' }, onClick: () => { form.value.targets.splice(idx, 1); } }, '✕'),
                        ]),
                      ]);
                    })
                  ),
                  h('div', { class: 'row', style: { 'justify-content': 'space-between' } }, [
                    h('label', { class: 'row', style: { gap: '6px', 'font-size': '13px', cursor: 'pointer' } }, [
                      h('input', { type: 'checkbox', checked: form.value.enabled, onChange: (ev) => { form.value.enabled = Boolean(ev.target.checked); } }),
                      '启用该全局路由规则',
                    ]),
                    h('div', { class: 'row', style: { gap: '8px' } }, [
                      h('button', { type: 'button', class: 'btn sm', onClick: () => { showModal.value = false; } }, '取消'),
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
