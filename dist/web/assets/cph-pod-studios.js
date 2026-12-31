import { AddRoute } from './cph-add-route.js?v=1.30.0';
/* ZYAPI Bespoke Pod Studio Views (OpenCode Zen / ModelScope Studio / Huawei CodeArts Console) */
/* Breaks out of the legacy ChannelPodView template with domain-native architectures */

function fmtCronShort(expr) {
  const raw = String(expr || '').trim();
  if (!raw) return '每日定时';
  const parts = raw.split(/\s+/);
  if (parts.length !== 5) return raw;
  const [m, h, dom, mon, dow] = parts;
  if (/^\d+$/.test(m) && /^\d+$/.test(h) && dom === '*' && mon === '*' && dow === '*') {
    return `每日 ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  if (/^\d+$/.test(m) && /^\*\/\d+$/.test(h) && dom === '*' && mon === '*' && dow === '*') {
    return `每 ${h.slice(2)} 小时`;
  }
  return raw;
}

function getRuntime() {
  const R = globalThis.__CPH_RUNTIME__;
  if (!R || !R.vue) throw new Error('CPH_RUNTIME not initialized');
  return R;
}

function fmtCtx(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v % 1_000_000 === 0 ? 0 : 1)}M`;
  if (v >= 1_000) return `${Math.round(v / 1000)}K`;
  return String(v);
}

function fmtRelTime(isoOrMs) {
  if (!isoOrMs) return '—';
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs));
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  const diff = Date.now() - ts;
  if (diff < 0) {
    const mins = Math.ceil(-diff / 60000);
    if (mins < 60) return `${mins}m 后`;
    const hrs = Math.ceil(mins / 60);
    return hrs < 48 ? `${hrs}h 后` : `${Math.ceil(hrs / 24)}天后`;
  }
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return `${secs}s 前`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m 前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h 前`;
  return `${Math.floor(hrs / 24)}天前`;
}

function fmtPct(rate) {
  const r = Number(rate);
  if (!Number.isFinite(r)) return '—';
  return `${Math.round(r * 100)}%`;
}

function fmtProto(p) {
  const s = String(p || 'openai-chat').toLowerCase();
  if (s === 'anthropic-messages') return { label: 'Anthropic Messages', short: 'Anthropic', cls: 'amber' };
  if (s === 'openai-responses') return { label: 'OpenAI Responses', short: 'Responses', cls: 'purple' };
  if (s === 'google-gemini') return { label: 'Google Gemini SSE', short: 'Gemini', cls: 'green' };
  if (s === 'auto' || s === 'engine-auto') return { label: '4 协议自动适配', short: '4-Proto Auto', cls: 'cyan' };
  return { label: 'OpenAI Chat', short: 'OpenAI', cls: 'blue' };
}

function buildRoutedModelSet(linkedRoutes) {
  const set = new Set();
  for (const r of linkedRoutes || []) {
    if (r.unifiedModel) set.add(String(r.unifiedModel).toLowerCase());
    for (const t of r.targets || []) {
      if (t.upstreamModel) set.add(String(t.upstreamModel).toLowerCase());
    }
  }
  return set;
}

function renderPublishModal(R, state) {
  const { createVNode: h } = R.vue;
  const Icon = R.Icon;
  if (!state.open.value) return null;
  const q = state.search.value.trim().toLowerCase();
  const list = (state.models.value || []).filter((m) => {
    if (!q) return true;
    return String(m.modelId || '').toLowerCase().includes(q) || String(m.displayName || '').toLowerCase().includes(q);
  });
  return h('div', { class: 'modal-mask', onClick: (e) => { if (e.target === e.currentTarget) state.open.value = false; } }, [
    h('div', { class: 'modal-box cph-st-modal-lg' }, [
      h('div', { class: 'cph-st-modal-head' }, [
        h('div', null, [
          h('h3', { class: 'cph-st-modal-title' }, `发布 ${state.title} 模型到全局 /v1 路由`),
          h('p', { class: 'cph-st-modal-sub' }, '将选中的模型一键写入全局智能路由（支持新建或追加为容灾备选目标，自动去重）'),
        ]),
        h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { state.open.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
      ]),
      h('div', { class: 'cph-st-pub-toolbar' }, [
        h('div', { class: 'search-box', style: { flex: '1', 'min-width': '180px' } }, [
          h(Icon, { name: 'search', size: 14, class: 'search-icon' }),
          h('input', {
            class: 'input',
            placeholder: '筛选模型 ID 或名称...',
            value: state.search.value,
            onInput: (e) => { state.search.value = e.target.value; },
          }),
        ]),
        h('select', {
          class: 'input',
          style: { width: '165px' },
          value: state.mode.value,
          onChange: (e) => { state.mode.value = e.target.value; },
        }, [
          h('option', { value: 'create-or-append' }, '新建或追加到同名路由'),
          h('option', { value: 'create-only' }, '仅新建（跳过已有路由）'),
        ]),
        h('button', {
          type: 'button',
          class: 'btn sm',
          onClick: () => {
            const next = new Set(state.selected.value);
            for (const m of list) next.add(m.modelId);
            state.selected.value = next;
          },
        }, '全选当前'),
        h('button', {
          type: 'button',
          class: 'btn ghost sm',
          onClick: () => { state.selected.value = new Set(); },
        }, '清空'),
      ]),
      h('div', { class: 'cph-st-pub-list' }, list.length === 0
        ? [h('div', { class: 'text-muted', style: { padding: '24px', 'text-align': 'center', 'font-size': '12.5px' } }, '没有匹配的模型')]
        : list.map((m) => {
            const checked = state.selected.value.has(m.modelId);
            const routed = state.routedSet.value.has(String(m.modelId).toLowerCase());
            return h('label', { key: m.modelId, class: ['cph-st-pub-item', { checked }] }, [
              h('input', {
                type: 'checkbox',
                checked,
                onChange: () => {
                  const next = new Set(state.selected.value);
                  next.has(m.modelId) ? next.delete(m.modelId) : next.add(m.modelId);
                  state.selected.value = next;
                },
              }),
              h('span', { class: 'mono', style: { 'font-weight': '600', 'font-size': '12.5px', flex: '1', 'min-width': '0', overflow: 'hidden', 'text-overflow': 'ellipsis' } }, m.modelId),
              routed ? h('span', { class: 'pill green', style: { 'font-size': '10px' } }, '已在 /v1') : null,
              !m.enabled ? h('span', { class: 'pill amber', style: { 'font-size': '10px' } }, '已停用') : null,
            ]);
          })),
      h('div', { class: 'cph-st-modal-foot' }, [
        h('span', { class: 'text-muted tabular', style: { 'font-size': '12px' } }, `已选 ${state.selected.value.size} / ${state.models.value.length} 个模型`),
        h('div', { class: 'row', style: { gap: '8px' } }, [
          h('button', { type: 'button', class: 'btn sm', onClick: () => { state.open.value = false; } }, '取消'),
          h('button', {
            type: 'button',
            class: 'btn primary sm',
            disabled: state.busy.value || state.selected.value.size === 0,
            onClick: state.onSubmit,
          }, [h(Icon, { name: 'route', size: 13 }), state.busy.value ? ' 发布中...' : ` 发布 ${state.selected.value.size} 个模型到 /v1`]),
        ]),
      ]),
    ]),
  ]);
}

function renderSnippetsModal(R, opts) {
  const { createVNode: h } = R.vue;
  const Icon = R.Icon;
  if (!opts.open.value) return null;
  const activeTab = opts.tab.value;
  const tabs = opts.tabs;
  const currentCode = opts.getCode(activeTab, opts.scope.value);
  return h('div', { class: 'modal-mask', onClick: (e) => { if (e.target === e.currentTarget) opts.open.value = false; } }, [
    h('div', { class: 'modal-box cph-st-modal-lg' }, [
      h('div', { class: 'cph-st-modal-head' }, [
        h('div', null, [
          h('h3', { class: 'cph-st-modal-title' }, opts.title),
          h('p', { class: 'cph-st-modal-sub' }, opts.subtitle),
        ]),
        h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { opts.open.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
      ]),
      h('div', { class: 'cph-st-snip-bar' }, [
        h('div', { class: 'cph-seg-sm' }, tabs.map((t) => h('button', {
          key: t.id,
          type: 'button',
          class: ['cph-seg-sm-btn', { active: activeTab === t.id }],
          onClick: () => { opts.tab.value = t.id; },
        }, t.label))),
        h('div', { class: 'cph-seg-sm' }, [
          h('button', {
            type: 'button',
            class: ['cph-seg-sm-btn', { active: opts.scope.value === 'pod' }],
            onClick: () => { opts.scope.value = 'pod'; },
          }, `直连本舱 /${opts.channelId}/v1`),
          h('button', {
            type: 'button',
            class: ['cph-seg-sm-btn', { active: opts.scope.value === 'global' }],
            onClick: () => { opts.scope.value = 'global'; },
          }, '全局统一 /v1'),
        ]),
      ]),
      h('pre', { class: 'cph-st-code-block mono' }, currentCode),
      h('div', { class: 'cph-st-modal-foot' }, [
        h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '请将 <你的网关 API Key> 替换为「系统设置 → 密钥与接口鉴权」中的有效 Key'),
        h('div', { class: 'row', style: { gap: '8px' } }, [
          h('button', { type: 'button', class: 'btn sm', onClick: () => { opts.open.value = false; } }, '关闭'),
          h('button', {
            type: 'button',
            class: 'btn primary sm',
            onClick: async () => {
              const ok = await R.copyToClipboard(currentCode);
              opts.onNotify(ok ? '已复制接入配置到剪贴板' : '复制失败');
            },
          }, [h(Icon, { name: 'copy', size: 13 }), ' 复制代码']),
        ]),
      ]),
    ]),
  ]);
}

/* ============================================================================
 * 1. OpenCode Proxy-Pool Rotation Studio (opencode)
 *    Dedicated Proxy-Pool-First Architecture (opencode2api rotating egress pool)
 * ============================================================================ */
export function create_OpenCodePodView() {
  const R = getRuntime();
  const { defineComponent, ref, computed, watch, onMounted, createVNode: h, normalizeClass: wt } = R.vue;
  const api = R.apiFetch;
  const Icon = R.Icon;
  const copyText = R.copyToClipboard;
  const fmtTok = R.formatTokens || ((v) => String(v || 0));

  const VALID_TABS = ['accounts', 'models', 'reports', 'logs'];
  const CAMOUFLAGE_LAYERS = [
    { id: 'tls', label: 'Bun / BoringSSL TLS' },
    { id: 'ua', label: 'OpenCode CLI 1.19.3' },
    { id: 'ses', label: 'x-opencode-* 会话亲和' },
    { id: 'prompt', label: '官方 System + Toolset' },
    { id: 'mcp', label: 'mcp_* 工具还原' },
  ];

  function fmtShortClock(iso) {
    if (!iso) return '—';
    const ts = typeof iso === 'number' ? iso : Date.parse(String(iso));
    if (!Number.isFinite(ts) || ts <= 0) return '—';
    try {
      return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
    } catch {
      return '—';
    }
  }

  return defineComponent({
    __name: 'OpenCodeStudioView',
    props: { channelMeta: {}, initialConfig: {}, initialTab: {} },
    emits: ['notify', 'refresh-sidebar', 'open-global-proxies', 'open-global-import', 'open-global-settings', 'open-router', 'tab-change', 'back'],
    setup(props, { emit }) {
      const comps = R.components || {};
      const activeTab = ref(VALID_TABS.includes(props.initialTab) ? props.initialTab : 'accounts');
      if (props.initialTab && !VALID_TABS.includes(props.initialTab)) {
        emit('tab-change', 'accounts');
      }
      watch(() => props.initialTab, (v) => {
        if (VALID_TABS.includes(v)) {
          if (activeTab.value !== v) activeTab.value = v;
        } else if (v) {
          activeTab.value = 'accounts';
          emit('tab-change', 'accounts');
        }
      });
      function setTab(t) {
        activeTab.value = t;
        emit('tab-change', t);
      }

      const loading = ref(true);
      const config = ref({ ...(props.initialConfig || {}) });
      const accounts = ref([]);
      const proxies = ref([]);
      const models = ref([]);
      const runtime = ref({
        engine: { online: false, status: 'loading', ready: false, version: null, latencyMs: null, models: null, keys: null, proxies: null, error: null },
        rotation: null,
        availability: [],
        proxyPool: { exists: false, writable: false, directEnabled: false, totalExits: 0, exits: [], unassignedGlobalProxies: [], warp: { enabled: false, poolSize: 2, stack: 'ipv6' }, recentHops: [] },
        engineConfig: null,
        summary: { todayRequests: 0, todayOk: 0, todaySuccessRate: 1, todayTokens: 0, avgLatencyMs: null, avgTtftMs: null, engineCount: 0, directCount: 0, enabledCount: 0, totalCount: 0, proxyPoolTotal: 0 },
        linkedGlobalRoutes: [],
      });

      // Proxy pool interaction state
      const exitSearch = ref('');
      const exitFilter = ref('all'); // all | ok | warn | untested
      const poolActionBusy = ref('');
      const probingAll = ref(false);
      const probeSummary = ref(null);
      const probeMap = ref({}); // key -> { verdict, httpStatus, latencyMs, detail }

      // Engine policy form (synced from runtime.engineConfig + proxyPool.warp)
      const policyForm = ref({
        anonymous: true,
        freeOnly: true,
        prefer: 'zen',
        reasoningEffort: 'high',
        maxAnonymousExits: 10,
        failureCooldownSeconds: 15,
        connectTimeoutSeconds: 8,
        freeTierBlockSeconds: 0,
        maxRetries: 3,
        firstOutputSeconds: 30,
        warpEnabled: false,
        warpPoolSize: 2,
        warpStack: 'ipv6',
        sotaOrderText: '',
      });
      const policyDirty = ref(false);

      // Custom proxy modal
      const customPxOpen = ref(false);
      const customPxText = ref('');
      const customPxBusy = ref(false);

      // Optional advanced drawer (ZYAPI bridge & paid Console Key)
      const showBridgeDrawer = ref(false);
      const showPolicy = ref(false);
      const copiedKey = ref('');
      const busyMap = ref({});
      const syncingModels = ref(false);

      // Model catalog filters + inline playground
      const modelSearch = ref('');
      const modelFilter = ref('all');
      const playgroundOpen = ref(false);
      const playgroundModelId = ref('');
      const showAddModel = ref(false);
      const addModelBusy = ref(false);
      const addModelForm = ref({ modelId: '', displayName: '', upstreamProtocol: 'openai-chat', maxInputTokens: '200000', maxOutputTokens: '32000', free: false, vision: false, reasoning: true });

      // Bridge / Direct Key Modal
      const accModalOpen = ref(false);
      const accModalEditingId = ref('');
      const accModalBusy = ref(false);
      const accForm = ref({
        mode: 'engine',
        name: '',
        apiKey: '',
        engineBaseUrl: 'http://127.0.0.1:18080/v1',
        baseUrl: 'https://opencode.ai/zen/v1',
        upstreamProtocol: 'auto',
        orgId: '',
        proxyMode: 'direct',
        proxyId: '',
        maxConcurrency: 5,
        priority: 100,
        enabled: true,
      });

      // Quick Test Chat Modal
      const testOpen = ref(false);
      const testBusy = ref(false);
      const testResult = ref(null);
      const testForm = ref({ accountId: '', model: '', protocol: 'openai', maxTokens: 128, prompt: '请回复 OK 并简述你当前模型名称。' });

      // Publish to Global Router Modal
      const pubOpen = ref(false);
      const pubBusy = ref(false);
      const pubSearch = ref('');
      const pubMode = ref('create-or-append');
      const pubSelected = ref(new Set());

      // Snippets Modal
      const snipOpen = ref(false);
      const snipTab = ref('opencode-cli');
      const snipScope = ref('pod');
      const credModalMode = ref('');
      const credModalAccount = ref(null);
      const nextProxyHint = ref(null);
      function fmtAutoProxyOpt(hint, prefix = '本次') {
        if (globalThis.__CPH_PRO__?.formatAutoProxyLabel) return globalThis.__CPH_PRO__.formatAutoProxyLabel(hint, prefix);
        if (!hint) return '自动轮询代理（本反代独立轮询）';
        if (hint.capReached) return `自动轮询代理（已满 ${hint.maxAccountsPerProxy}/${hint.maxAccountsPerProxy}）`;
        const px = hint.nextProxy || (hint.label ? hint : null);
        if (!px) return '自动轮询代理（本反代独立轮询）';
        const cap = hint.maxAccountsPerProxy ? ` (${hint.proxyBoundInChannel ?? 0}/${hint.maxAccountsPerProxy})` : '';
        return `自动轮询代理 · ${px.label}${cap}`;
      }
      async function loadNextProxyHint() {
        try {
          const res = await api('/api/proxies/next?channelId=opencode');
          nextProxyHint.value = res || null;
        } catch {
          nextProxyHint.value = null;
        }
      }

      const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3065';
      const setBusy = (k, v) => { busyMap.value = { ...busyMap.value, [k]: v }; };
      const isBusy = (k) => Boolean(busyMap.value[k]);

      function hydratePolicyForm(rt) {
        const ec = rt?.engineConfig;
        const w = rt?.proxyPool?.warp;
        if (!ec) return;
        policyForm.value = {
          anonymous: ec.anonymous !== false,
          freeOnly: Boolean(ec.freeOnly),
          prefer: ec.prefer || 'zen',
          reasoningEffort: ec.reasoningEffort || 'high',
          maxAnonymousExits: Number(ec.maxAnonymousExits ?? 10),
          failureCooldownSeconds: Number(ec.failureCooldownSeconds ?? 15),
          connectTimeoutSeconds: Number(ec.connectTimeoutSeconds ?? 8),
          freeTierBlockSeconds: Number(ec.freeTierBlockSeconds ?? 0),
          maxRetries: Number(ec.maxRetries ?? 3),
          firstOutputSeconds: Number(ec.firstOutputSeconds ?? 30),
          warpEnabled: Boolean(w?.enabled),
          warpPoolSize: Number(w?.poolSize ?? 2),
          warpStack: String(w?.stack || 'ipv6'),
          sotaOrderText: Array.isArray(ec.sotaOrder) ? ec.sotaOrder.join(', ') : '',
        };
        policyDirty.value = false;
      }

      const routedSet = computed(() => buildRoutedModelSet(runtime.value.linkedGlobalRoutes));
      const availMap = computed(() => {
        const m = new Map();
        for (const a of runtime.value.availability || []) {
          if (a && a.model) m.set(String(a.model).toLowerCase(), a);
        }
        return m;
      });
      const poolExits = computed(() => runtime.value.proxyPool?.exits || []);
      const filteredExits = computed(() => {
        const q = exitSearch.value.trim().toLowerCase();
        const pm = probeMap.value;
        return poolExits.value.filter((ex) => {
          const pr = pm[ex.key];
          if (exitFilter.value === 'ok') {
            if (pr ? pr.verdict !== 'available' : !(ex.okCount > 0 && ex.failCount === 0)) return false;
          } else if (exitFilter.value === 'warn') {
            if (pr ? !['blocked', 'limited', 'unreachable', 'auth_error'].includes(pr.verdict) : !(ex.failCount > 0 || ex.probeOk === false)) return false;
          } else if (exitFilter.value === 'untested') {
            if (pr || ex.okCount > 0 || ex.failCount > 0) return false;
          }
          if (q) {
            const hay = `${ex.label || ''} ${ex.display || ''} ${ex.hostPort || ''} ${ex.region || ''} ${ex.groupTag || ''}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
      });
      const unreachableKeys = computed(() => {
        const out = [];
        for (const ex of poolExits.value) {
          const pr = probeMap.value[ex.key];
          if (pr && (pr.verdict === 'unreachable' || pr.verdict === 'auth_error') && !ex.isDirect) {
            out.push(ex.key);
          }
        }
        return out;
      });

      const filteredModels = computed(() => {
        const q = modelSearch.value.trim().toLowerCase();
        return models.value.filter((m) => {
          const c = m.capabilities || {};
          if (modelFilter.value === 'free' && !c.free) return false;
          if (modelFilter.value === '1m' && Number(c.maxInputTokens || 0) < 900000) return false;
          if (modelFilter.value === 'vision' && !c.vision) return false;
          if (modelFilter.value === 'reasoning' && !c.reasoning) return false;
          if (modelFilter.value === 'routed' && !routedSet.value.has(String(m.modelId).toLowerCase())) return false;
          if (q && !String(m.modelId || '').toLowerCase().includes(q) && !String(m.displayName || '').toLowerCase().includes(q)) return false;
          return true;
        });
      });
      const selectedPlaygroundModel = computed(() => models.value.find((m) => m.modelId === playgroundModelId.value) || models.value[0] || null);
      const modelStats = computed(() => {
        const all = models.value;
        return {
          total: all.length,
          enabled: all.filter((m) => m.enabled).length,
          free: all.filter((m) => m.capabilities?.free).length,
          longCtx: all.filter((m) => Number(m.capabilities?.maxInputTokens || 0) >= 900000).length,
          vision: all.filter((m) => m.capabilities?.vision).length,
        };
      });

      async function loadAll(silent = false) {
        if (!silent) loading.value = true;
        try {
          const [rt, pxRes, modRes] = await Promise.all([
            api('/api/channels/opencode/runtime'),
            api('/api/proxies'),
            api('/api/channels/opencode/models'),
          ]);
          runtime.value = rt || runtime.value;
          config.value = rt?.config || config.value;
          accounts.value = rt?.accounts || [];
          proxies.value = pxRes?.proxies || [];
          models.value = modRes?.models || [];
          if (!policyDirty.value) hydratePolicyForm(rt);
          if (!playgroundModelId.value && models.value.length > 0) {
            playgroundModelId.value = (models.value.find((m) => m.enabled) || models.value[0]).modelId;
          }
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', err.message || '加载 OpenCode 代理池工作台数据失败');
        } finally {
          loading.value = false;
        }
      }

      async function runPoolAction(action, extra = {}) {
        if (poolActionBusy.value) return;
        poolActionBusy.value = action;
        try {
          const res = await api('/api/channels/opencode/proxy-pool/sync', {
            method: 'POST',
            body: JSON.stringify({ action, ...extra }),
            timeoutMs: 25000,
          });
          if (res.proxyPool) runtime.value = { ...runtime.value, proxyPool: res.proxyPool, engineConfig: res.engineConfig || runtime.value.engineConfig };
          if (action === 'save-policy') policyDirty.value = false;
          emit('notify', res.message || '操作已完成', 'success');
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message || '更新 OpenCode 代理池失败', 'error');
        } finally {
          poolActionBusy.value = '';
        }
      }

      async function probeExits(keys = null) {
        const single = Array.isArray(keys) && keys.length === 1 ? keys[0] : null;
        if (single) setBusy(`probe-exit:${single}`, true);
        else probingAll.value = true;
        try {
          const res = await api('/api/channels/opencode/proxy-pool/probe', {
            method: 'POST',
            body: JSON.stringify(keys ? { keys } : {}),
            timeoutMs: 40000,
          });
          const nextMap = { ...probeMap.value };
          for (const item of res.results || []) {
            nextMap[item.key] = item;
          }
          probeMap.value = nextMap;
          if (!single) {
            probeSummary.value = {
              checkedAt: res.checkedAt,
              total: res.total,
              available: res.available,
              limited: res.limited,
              blocked: res.blocked,
              unreachable: res.unreachable,
            };
            emit('notify', `全池实测完成：畅通 ${res.available} · 拦截/限流 ${(res.blocked || 0) + (res.limited || 0)} · 不可达 ${res.unreachable}`, res.available > 0 ? 'success' : 'error');
          } else {
            const one = (res.results || [])[0];
            if (one) emit('notify', `${one.label}：${one.detail} (${one.latencyMs}ms)`, one.verdict === 'available' ? 'success' : 'error');
          }
        } catch (err) {
          emit('notify', `出口实测失败：${err.message}`, 'error');
        } finally {
          if (single) setBusy(`probe-exit:${single}`, false);
          else probingAll.value = false;
        }
      }

      async function submitCustomProxies() {
        if (customPxBusy.value || !customPxText.value.trim()) return;
        customPxBusy.value = true;
        try {
          await runPoolAction('add-custom', { text: customPxText.value });
          customPxText.value = '';
          customPxOpen.value = false;
        } finally {
          customPxBusy.value = false;
        }
      }

      async function saveEnginePolicy() {
        const f = policyForm.value;
        const sotaOrder = f.sotaOrderText.split(/[,，\r\n]+/).map((x) => x.trim()).filter(Boolean);
        await runPoolAction('save-policy', {
          anonymous: f.anonymous,
          freeOnly: f.freeOnly,
          prefer: f.prefer,
          reasoningEffort: f.reasoningEffort,
          maxAnonymousExits: f.maxAnonymousExits,
          failureCooldownSeconds: f.failureCooldownSeconds,
          connectTimeoutSeconds: f.connectTimeoutSeconds,
          freeTierBlockSeconds: f.freeTierBlockSeconds,
          maxRetries: f.maxRetries,
          firstOutputSeconds: f.firstOutputSeconds,
          warp: { enabled: f.warpEnabled, poolSize: f.warpPoolSize, stack: f.warpStack },
          ...(sotaOrder.length > 0 ? { sotaOrder } : {}),
        });
      }

      async function copyEndpoint(kind) {
        const url = kind === 'pod' ? `${origin}/opencode/v1` : `${origin}/v1`;
        const ok = await copyText(url);
        emit('notify', ok ? `已复制 ${url}` : '复制失败');
        if (ok) {
          copiedKey.value = kind;
          setTimeout(() => { if (copiedKey.value === kind) copiedKey.value = ''; }, 1800);
        }
      }

      async function syncModels() {
        if (syncingModels.value) return;
        syncingModels.value = true;
        try {
          const res = await api('/api/channels/opencode/models/sync', { method: 'POST', body: '{}' });
          emit('notify', `模型同步完成：共 ${res.models?.length ?? res.fetchedCount ?? 0} 个模型`);
          await loadAll(true);
        } catch (err) {
          emit('notify', `同步模型失败：${err.message}`);
        } finally {
          syncingModels.value = false;
        }
      }

      function openAddModal(defaultMode = 'direct') {
        accModalEditingId.value = '';
        accForm.value = {
          mode: defaultMode,
          name: defaultMode === 'engine' ? 'OpenCode 引擎（本地伪装）' : 'OpenCode Zen 官方直连',
          apiKey: '',
          engineBaseUrl: 'http://127.0.0.1:18080/v1',
          baseUrl: 'https://opencode.ai/zen/v1',
          upstreamProtocol: 'auto',
          orgId: '',
          proxyMode: defaultMode === 'direct' && proxies.value.length > 0 ? 'auto' : 'direct',
          proxyId: '',
          maxConcurrency: 5,
          priority: 100,
          enabled: true,
        };
        if (defaultMode === 'direct' && proxies.value.length > 0) void loadNextProxyHint();
        accModalOpen.value = true;
      }

      function openEditModal(acc) {
        accModalEditingId.value = acc.id;
        const isEng = acc.mode === 'engine';
        accForm.value = {
          mode: isEng ? 'engine' : 'direct',
          name: acc.name || '',
          apiKey: '',
          engineBaseUrl: isEng ? (acc.baseUrl || 'http://127.0.0.1:18080/v1') : 'http://127.0.0.1:18080/v1',
          baseUrl: !isEng ? (acc.baseUrl || 'https://opencode.ai/zen/v1') : 'https://opencode.ai/zen/v1',
          upstreamProtocol: !isEng ? (acc.upstreamProtocol || 'auto') : 'auto',
          orgId: !isEng ? (acc.orgId || '') : '',
          proxyMode: isEng ? 'direct' : (acc.proxyMode || 'direct'),
          proxyId: isEng ? '' : (acc.proxyId || ''),
          maxConcurrency: Number(acc.maxConcurrency || 5),
          priority: Number(acc.priority || 100),
          enabled: acc.enabled !== false,
        };
        accModalOpen.value = true;
      }

      async function saveAccount() {
        if (accModalBusy.value) return;
        const f = accForm.value;
        const isEdit = Boolean(accModalEditingId.value);
        if (!f.name.trim()) { emit('notify', '请填写通道名称'); return; }
        if (!isEdit && !f.apiKey.trim()) {
          emit('notify', f.mode === 'engine' ? '请填写本地引擎 server_key' : '请填写官方 OpenCode Console API Key');
          return;
        }
        accModalBusy.value = true;
        try {
          const creds = f.mode === 'engine'
            ? {
                engineMode: 'opencode2api',
                baseUrl: f.engineBaseUrl.trim() || 'http://127.0.0.1:18080/v1',
                ...(f.apiKey.trim() ? { apiKey: f.apiKey.trim() } : {}),
              }
            : {
                engineMode: 'direct',
                baseUrl: f.baseUrl.trim() || 'https://opencode.ai/zen/v1',
                upstreamProtocol: f.upstreamProtocol || 'auto',
                orgId: f.orgId.trim(),
                ...(f.apiKey.trim() ? { apiKey: f.apiKey.trim() } : {}),
              };
          const payload = {
            name: f.name.trim(),
            enabled: Boolean(f.enabled),
            proxyMode: f.mode === 'engine' ? 'direct' : (f.proxyMode === 'auto' ? 'auto' : (f.proxyMode === 'bound' && f.proxyId ? 'bound' : 'direct')),
            proxyId: f.mode === 'engine' ? null : (f.proxyMode === 'bound' && f.proxyId ? f.proxyId : null),
            maxConcurrency: Math.max(1, Number(f.maxConcurrency || 5)),
            priority: Number(f.priority || 100),
            credentials: creds,
            ...(isEdit && f.mode === 'direct' && !f.orgId.trim() ? { clearCredentialKeys: ['orgId'] } : {}),
          };
          if (isEdit) {
            await api(`/api/channels/opencode/accounts/${accModalEditingId.value}`, { method: 'PATCH', body: JSON.stringify(payload) });
            emit('notify', f.apiKey.trim() ? '桥接配置与密钥已更新' : '桥接配置已更新（保留原密钥）');
          } else {
            await api('/api/channels/opencode/accounts', { method: 'POST', body: JSON.stringify(payload) });
            emit('notify', f.mode === 'engine' ? '已接入本地 opencode2api 引擎桥接' : '已接入官方 OpenCode Console API Key');
          }
          accModalOpen.value = false;
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message || '保存失败');
        } finally {
          accModalBusy.value = false;
        }
      }

      async function toggleAccount(acc) {
        setBusy(`tog:${acc.id}`, true);
        try {
          await api(`/api/channels/opencode/accounts/${acc.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !acc.enabled }) });
          emit('notify', !acc.enabled ? `已启用 ${acc.name}` : `已暂停 ${acc.name}`);
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message);
        } finally {
          setBusy(`tog:${acc.id}`, false);
        }
      }

      async function deleteAccount(acc) {
        if (!window.confirm(`确定删除通道「${acc.name}」吗？`)) return;
        setBusy(`del:${acc.id}`, true);
        try {
          await api(`/api/channels/opencode/accounts/${acc.id}`, { method: 'DELETE' });
          emit('notify', `已删除 ${acc.name}`);
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message);
        } finally {
          setBusy(`del:${acc.id}`, false);
        }
      }

      function openTestModal(accId = '', modelId = '') {
        testForm.value = {
          accountId: accId || accounts.value.find((a) => a.enabled)?.id || accounts.value[0]?.id || '',
          model: modelId || models.value.find((m) => m.enabled)?.modelId || models.value[0]?.modelId || 'deepseek-v4.1-flash-free',
          protocol: 'openai',
          maxTokens: 128,
          prompt: '请只回复 OK 并说明你当前的模型身份。',
        };
        testResult.value = null;
        testOpen.value = true;
      }

      async function runQuickTest() {
        if (testBusy.value) return;
        testBusy.value = true;
        testResult.value = null;
        try {
          const res = await api('/api/channels/opencode/test-chat', {
            method: 'POST',
            body: JSON.stringify(testForm.value),
            timeoutMs: 90000,
          });
          testResult.value = res;
          emit('notify', res.ok ? `对话实测通过 (${res.latencyMs}ms)` : `实测失败 (HTTP ${res.statusCode})`, res.ok ? 'success' : 'error');
          await loadAll(true);
        } catch (err) {
          testResult.value = { ok: false, statusCode: 0, latencyMs: 0, fullReply: err.message || '请求异常' };
          emit('notify', err.message || '测试请求失败');
        } finally {
          testBusy.value = false;
        }
      }

      async function toggleModel(m) {
        setBusy(`mod:${m.modelId}`, true);
        try {
          await api('/api/channels/opencode/models', { method: 'POST', body: JSON.stringify({ modelId: m.modelId, enabled: !m.enabled }) });
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message);
        } finally {
          setBusy(`mod:${m.modelId}`, false);
        }
      }

      async function batchToggleModels(enabled) {
        const ids = filteredModels.value.map((m) => m.modelId);
        if (!ids.length) return;
        try {
          await api('/api/channels/opencode/models/batch-toggle', { method: 'POST', body: JSON.stringify({ enabled, modelIds: ids }) });
          emit('notify', `已${enabled ? '启用' : '停用'} ${ids.length} 个模型`);
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message);
        }
      }

      async function saveNewModel() {
        const f = addModelForm.value;
        if (!f.modelId.trim() || addModelBusy.value) return;
        addModelBusy.value = true;
        try {
          await api('/api/channels/opencode/models', {
            method: 'POST',
            body: JSON.stringify({
              modelId: f.modelId.trim(),
              upstreamId: f.modelId.trim(),
              displayName: f.displayName.trim() || f.modelId.trim(),
              enabled: true,
              capabilities: {
                chat: true,
                tools: true,
                free: Boolean(f.free),
                vision: Boolean(f.vision),
                reasoning: Boolean(f.reasoning),
                upstreamProtocol: f.upstreamProtocol,
                ...(Number(f.maxInputTokens) > 0 ? { maxInputTokens: Number(f.maxInputTokens) } : {}),
                ...(Number(f.maxOutputTokens) > 0 ? { maxOutputTokens: Number(f.maxOutputTokens) } : {}),
              },
            }),
          });
          showAddModel.value = false;
          addModelForm.value.modelId = '';
          addModelForm.value.displayName = '';
          emit('notify', '已添加 OpenCode 模型');
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message);
        } finally {
          addModelBusy.value = false;
        }
      }

      async function deleteModel(m) {
        if (!window.confirm(`确定从目录移除模型 ${m.modelId} 吗？`)) return;
        try {
          await api(`/api/channels/opencode/models/${encodeURIComponent(m.modelId)}`, { method: 'DELETE' });
          emit('notify', `已移除 ${m.modelId}`);
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message);
        }
      }

      function openPublish(presetId = '') {
        pubSearch.value = '';
        const init = new Set();
        if (presetId) {
          init.add(presetId);
        } else {
          for (const m of models.value) {
            if (m.enabled && !routedSet.value.has(String(m.modelId).toLowerCase())) init.add(m.modelId);
          }
          if (init.size === 0) for (const m of models.value.slice(0, 10)) init.add(m.modelId);
        }
        pubSelected.value = init;
        pubOpen.value = true;
      }

      async function submitPublish() {
        const picked = Array.from(pubSelected.value);
        if (!picked.length || pubBusy.value) return;
        pubBusy.value = true;
        try {
          const res = await api('/api/channels/opencode/publish-to-router', {
            method: 'POST',
            body: JSON.stringify({ models: picked, mode: pubMode.value }),
          });
          emit('notify', `已发布到 /v1 全局路由：新建 ${res.createdCount} · 追加 ${res.appendedCount} · 跳过 ${res.skippedCount}`);
          pubOpen.value = false;
          await loadAll(true);
        } catch (err) {
          emit('notify', `发布失败：${err.message}`);
        } finally {
          pubBusy.value = false;
        }
      }

      function getSnippet(tabId, scope) {
        const ep = scope === 'pod' ? `${origin}/opencode/v1` : `${origin}/v1`;
        const baseNoV1 = scope === 'pod' ? `${origin}/opencode` : origin;
        const sample = models.value.find((m) => m.enabled)?.modelId || 'deepseek-v4.1-flash-free';
        if (tabId === 'opencode-cli') {
          return `// ~/.config/opencode/opencode.json\n{\n  "$schema": "https://opencode.ai/config.json",\n  "provider": {\n    "zyapi-opencode": {\n      "npm": "@ai-sdk/openai-compatible",\n      "name": "ZYAPI OpenCode 代理池",\n      "options": {\n        "baseURL": "${ep}",\n        "apiKey": "<你的网关 API Key>"\n      },\n      "models": {\n        "${sample}": { "name": "${sample}" }\n      }\n    }\n  }\n}`;
        }
        if (tabId === 'claude-code') {
          return `export ANTHROPIC_BASE_URL="${baseNoV1}"\nexport ANTHROPIC_AUTH_TOKEN="<你的网关 API Key>"\nexport ANTHROPIC_MODEL="${sample}"\nclaude`;
        }
        if (tabId === 'codex') {
          return `export OPENAI_BASE_URL="${ep}"\nexport OPENAI_API_KEY="<你的网关 API Key>"\ncodex --model "${sample}"`;
        }
        if (tabId === 'openai-curl') {
          return `curl -X POST "${ep}/chat/completions" \\\n  -H "Authorization: Bearer <你的网关 API Key>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${sample}","stream":true,"messages":[{"role":"user","content":"Hello from ZYAPI"}]}'`;
        }
        if (tabId === 'anthropic-curl') {
          return `curl -X POST "${ep}/messages" \\\n  -H "x-api-key: <你的网关 API Key>" \\\n  -H "anthropic-version: 2023-06-01" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${sample}","max_tokens":1024,"stream":true,"messages":[{"role":"user","content":"Hello"}]}'`;
        }
        return `from openai import OpenAI\n\nclient = OpenAI(\n    base_url="${ep}",\n    api_key="<你的网关 API Key>",\n)\nresp = client.chat.completions.create(\n    model="${sample}",\n    messages=[{"role": "user", "content": "Hello"}],\n)\nprint(resp.choices[0].message.content)`;
      }

      onMounted(() => { loadAll(); });

      return () => {
        const eng = runtime.value.engine || {};
        const sum = runtime.value.summary || {};
        const rot = runtime.value.rotation;
        const avails = runtime.value.availability || [];
        const pool = runtime.value.proxyPool || { exists: false, writable: false, exits: [], unassignedGlobalProxies: [], warp: {}, recentHops: [] };
        const ec = runtime.value.engineConfig || {};
        const pxTotal = Number(eng.proxies?.total ?? pool.totalExits ?? 0);
        const pxHealthy = Number(eng.proxies?.healthy ?? 0);
        const pxUnhealthy = Number(eng.proxies?.unhealthy ?? 0);
        const linkedCount = (runtime.value.linkedGlobalRoutes || []).length;
        const PolicyPanel = globalThis.__CPH_PRO__ && globalThis.__CPH_PRO__.ChannelPolicyPanel;
        const hops = pool.recentHops || [];
        const unassigned = pool.unassignedGlobalProxies || [];
        const pf = policyForm.value;

        return h('div', { class: 'cph-st-root cph-st-oc' }, [
          /* ── Dedicated OpenCode Proxy-Pool Rotation Header ── */
          h('header', { class: 'cph-st-hero cph-st-hero-oc' }, [
            h('div', { class: 'cph-st-hero-inner' }, [
              h('div', { class: 'cph-st-hero-top' }, [
                h('div', { class: 'cph-st-ident' }, [
                  h('button', { type: 'button', class: 'cph-st-back', title: '返回反代专区', onClick: () => emit('back') }, [h(Icon, { name: 'arrow-left', size: 14 })]),
                  h('div', { class: 'cph-st-emblem cph-st-emblem-oc mono' }, 'OC'),
                  h('div', { style: { 'min-width': '0', flex: '1' } }, [
                    h('div', { class: 'cph-st-title-row' }, [
                      h('h1', { class: 'cph-st-title' }, 'OpenCode 代理池轮询工作台'),
                      h('span', { class: wt(['cph-st-beacon', eng.online ? 'live' : 'down']) }, [
                        h('span', { class: 'cph-st-dot' }),
                        eng.online ? `opencode2api ${eng.version || ''} · ${eng.latencyMs ?? 1}ms` : '引擎未连接',
                      ]),
                      h('span', { class: wt(['cph-st-chip mono', pxUnhealthy > 0 ? 'amber' : 'emerald']) }, `轮询出口 ${pxHealthy}/${pxTotal}`),
                      eng.keys?.anonymous ? h('span', { class: 'cph-st-chip' }, ec.freeOnly ? '匿名免费池' : '匿名 + Key') : null,
                      h('button', {
                        type: 'button',
                        class: wt(['cph-st-chip clickable', linkedCount > 0 ? 'emerald' : 'amber']),
                        onClick: () => emit('open-router'),
                      }, `/v1 路由 ${linkedCount} 条 →`),
                    ]),
                    h('p', { class: 'cph-st-subtitle', title: '免账号匿名代理池架构：由本机 opencode2api 引擎自动轮询多出口 IP（异常 403/429 秒切下一出口），内置 Bun/TLS 1:1 官方客户端伪装' }, '免账号匿名代理池架构：由本机 opencode2api 引擎自动轮询多出口 IP（异常 403/429 秒切下一出口），内置 Bun/TLS 1:1 官方客户端伪装'),
                  ]),
                ]),
                h('div', { class: 'cph-st-actions' }, [
                  h('button', { type: 'button', class: wt(['cph-st-ep-btn mono', { copied: copiedKey.value === 'pod' }]), title: `复制独立入口：${origin}/opencode/v1`, onClick: () => copyEndpoint('pod') }, [
                    h('span', { class: 'k' }, '独立'), h('span', null, '/opencode/v1'), h(Icon, { name: copiedKey.value === 'pod' ? 'check' : 'copy', size: 12 }),
                  ]),
                  h('button', { type: 'button', class: wt(['cph-st-ep-btn mono', { copied: copiedKey.value === 'global' }]), title: `复制全局入口：${origin}/v1`, onClick: () => copyEndpoint('global') }, [
                    h('span', { class: 'k' }, '全局'), h('span', null, '/v1'), h(Icon, { name: copiedKey.value === 'global' ? 'check' : 'copy', size: 12 }),
                  ]),
                  h('button', {
                    type: 'button',
                    class: 'cph-st-btn primary',
                    disabled: Boolean(poolActionBusy.value) || !pool.writable,
                    onClick: () => runPoolAction('sync-global', { includeDirect: pool.directEnabled !== false }),
                  }, [h(Icon, { name: 'refresh', size: 13 }), poolActionBusy.value === 'sync-global' ? ' 同步中...' : ' 同步全局代理池']),
                  h('button', {
                    type: 'button',
                    class: 'cph-st-btn',
                    disabled: probingAll.value || poolExits.value.length === 0,
                    onClick: () => probeExits(null),
                  }, [h(Icon, { name: 'zap', size: 13 }), probingAll.value ? ' 实测中...' : ' 全池实测']),
                  h('button', {
                    type: 'button',
                    class: 'cph-st-btn',
                    disabled: Boolean(poolActionBusy.value),
                    onClick: () => runPoolAction('restart-engine'),
                  }, [h(Icon, { name: 'refresh', size: 13 }), poolActionBusy.value === 'restart-engine' ? ' 重启中...' : ' 重启引擎']),
                  h('button', { type: 'button', class: 'cph-st-btn', onClick: () => { snipOpen.value = true; } }, [h(Icon, { name: 'code', size: 13 }), ' 接入代码']),
                ]),
              ]),
              /* Dedicated 4-tab bar centered on Proxy Pool */
              h('nav', { class: 'cph-st-tabs' }, [
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'accounts' }]), onClick: () => setTab('accounts') }, [
                  h(Icon, { name: 'globe', size: 14 }), h('span', null, '轮询代理池'), h('span', { class: 'cph-st-tab-cnt' }, String(poolExits.value.length || pxTotal)),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'models' }]), onClick: () => setTab('models') }, [
                  h(Icon, { name: 'cpu', size: 14 }), h('span', null, '模型矩阵与实测'), h('span', { class: 'cph-st-tab-cnt' }, String(models.value.length)),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'reports' }]), onClick: () => setTab('reports') }, [
                  h(Icon, { name: 'chart', size: 14 }), h('span', null, '流量报表'),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'logs' }]), onClick: () => setTab('logs') }, [
                  h(Icon, { name: 'log', size: 14 }), h('span', null, '运行日志'),
                ]),
              ]),
            ]),
          ]),

          /* ── Workspace Body ── */
          h('div', { class: 'workspace-body cph-st-body' }, [
            loading.value && poolExits.value.length === 0 && accounts.value.length === 0
              ? h('div', { class: 'panel cph-st-loading' }, [h('span', { class: 'cph-spinner' }), h('span', { class: 'text-muted' }, '正在探测 opencode2api 代理池与引擎运行态…')])
              : activeTab.value === 'accounts'
                ? h('div', { class: 'cph-st-stack' }, [
                    /* 1. Top 4-Card KPI Strip tailored for Proxy-Pool Engine */
                    h('div', { class: 'cph-oc-kpi-grid' }, [
                      /* KPI 1: Proxy Pool Health */
                      h('div', { class: 'cph-st-card cph-oc-kpi' }, [
                        h('div', { class: 'cph-oc-kpi-top' }, [
                          h('span', { class: 'k' }, '出口代理池健康度'),
                          h('span', { class: wt(['pill', pxUnhealthy > 0 ? 'amber' : 'green']) }, pxUnhealthy > 0 ? `${pxUnhealthy} 异常` : '全部就绪'),
                        ]),
                        h('div', { class: 'cph-oc-kpi-val tabular' }, [
                          h('strong', { class: pxUnhealthy > 0 ? 'text-amber' : 'text-emerald' }, pxTotal > 0 ? `${pxHealthy} / ${pxTotal}` : '0'),
                          h('span', { class: 'sub' }, `${pool.directEnabled ? '含直连' : '纯代理'} · WARP ${pool.warp?.enabled ? `${pool.warp.poolSize}池` : '关'}`),
                        ]),
                        h('div', { class: 'cph-st-leds', title: `健康 ${pxHealthy} / 异常 ${pxUnhealthy}` }, Array.from({ length: Math.min(20, Math.max(pxTotal, 1)) }, (_, idx) =>
                          h('span', { key: idx, class: wt(['cph-st-led', pxTotal === 0 ? 'idle' : idx < pxHealthy ? 'ok' : 'err']) })
                        )),
                      ]),

                      /* KPI 2: Engine & Camouflage */
                      h('div', { class: 'cph-st-card cph-oc-kpi' }, [
                        h('div', { class: 'cph-oc-kpi-top' }, [
                          h('span', { class: 'k' }, '本地伪装引擎'),
                          h('span', { class: wt(['pill mono', eng.online ? 'blue' : 'red']) }, eng.online ? (eng.version || 'ONLINE') : 'OFFLINE'),
                        ]),
                        h('div', { class: 'cph-oc-kpi-val mono' }, [
                          h('strong', { style: { 'font-size': '14px' } }, ec.listen || '127.0.0.1:18080'),
                          h('span', { class: 'sub' }, eng.models ? `暴露 ${eng.models.exposed}/${eng.models.total} 模型` : `${models.value.length} 模型`),
                        ]),
                        h('div', { class: 'cph-oc-mini-tags' }, CAMOUFLAGE_LAYERS.slice(0, 4).map((l) => h('span', { key: l.id, class: 'cph-st-camo-chip' }, l.label))),
                      ]),

                      /* KPI 3: Rotation & Cooldown Policy */
                      h('div', { class: 'cph-st-card cph-oc-kpi' }, [
                        h('div', { class: 'cph-oc-kpi-top' }, [
                          h('span', { class: 'k' }, '轮询与熔断参数'),
                          h('span', { class: 'pill' }, `思考: ${ec.reasoningEffort || 'high'}`),
                        ]),
                        h('div', { class: 'cph-oc-kpi-val tabular' }, [
                          h('strong', null, `最多 ${ec.maxAnonymousExits ?? 10} 出口`),
                          h('span', { class: 'sub' }, `冷却 ${ec.failureCooldownSeconds ?? 15}s · 重试 ${ec.maxRetries ?? 3} 次`),
                        ]),
                        h('div', { class: 'cph-oc-kpi-foot text-muted' }, `连接超时 ${ec.connectTimeoutSeconds ?? 8}s · 首包切换 ${ec.firstOutputSeconds ?? 30}s · ${ec.freeOnly ? '仅免费模型' : '全量模型'}`),
                      ]),

                      /* KPI 4: Today Traffic + Quick Test */
                      h('div', { class: 'cph-st-card cph-oc-kpi' }, [
                        h('div', { class: 'cph-oc-kpi-top' }, [
                          h('span', { class: 'k' }, '今日流量水位'),
                          h('button', { type: 'button', class: 'btn primary sm', style: { height: '24px', padding: '0 8px', 'font-size': '11px' }, disabled: accounts.value.length === 0, onClick: () => openTestModal('', '') }, [h(Icon, { name: 'zap', size: 11 }), ' 对话实测']),
                        ]),
                        h('div', { class: 'cph-oc-kpi-val tabular' }, [
                          h('strong', null, `${sum.todayRequests || 0} 次`),
                          h('span', { class: 'sub text-emerald' }, `成功 ${fmtPct(sum.todaySuccessRate)}`),
                        ]),
                        h('div', { class: 'cph-oc-kpi-foot text-muted tabular' }, `Token ${fmtTok(sum.todayTokens)} · 均延迟 ${sum.avgLatencyMs ? `${sum.avgLatencyMs}ms` : '—'}`),
                      ]),
                    ]),

                    /* 2. Centerpiece: Rotating Proxy Pool Management Matrix */
                    h('section', { class: 'cph-st-card cph-oc-pool-card' }, [
                      h('div', { class: 'cph-oc-pool-head' }, [
                        h('div', { style: { 'min-width': '0' } }, [
                          h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                            h('h2', { class: 'cph-st-section-title' }, '轮询出口代理池'),
                            h('span', { class: 'pill blue mono' }, `${poolExits.value.length} 个出口`),
                            !pool.exists ? h('span', { class: 'pill amber' }, '未检测到本地 config.json') : null,
                          ]),
                          h('div', { class: 'cph-st-card-sub' }, 'OpenCode 匿名免费接口按出口 IP 轮换并自动跳过 403/429 节点；下方改动会自动原子写入并热重启 opencode2api 引擎'),
                        ]),
                        h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                          h('label', { class: 'cph-oc-direct-toggle', title: '是否把本机直连 (direct) 纳入轮询池首位' }, [
                            h('span', null, '直连出口'),
                            h('span', { class: 'cph-st-switch' }, [
                              h('input', {
                                type: 'checkbox',
                                checked: Boolean(pool.directEnabled),
                                disabled: Boolean(poolActionBusy.value) || !pool.writable,
                                onChange: (e) => runPoolAction('toggle-direct', { enabled: e.target.checked }),
                              }),
                              h('span', { class: 'cph-st-slider' }),
                            ]),
                          ]),
                          h('button', {
                            type: 'button',
                            class: 'btn sm',
                            disabled: Boolean(poolActionBusy.value) || !pool.writable,
                            onClick: () => { customPxOpen.value = true; },
                          }, [h(Icon, { name: 'plus', size: 12 }), ' 自定义代理']),
                          h('button', {
                            type: 'button',
                            class: 'btn sm',
                            onClick: () => emit('open-global-proxies'),
                          }, [h(Icon, { name: 'globe', size: 12 }), ' 全局代理池']),
                          h('button', {
                            type: 'button',
                            class: 'btn primary sm',
                            disabled: probingAll.value || poolExits.value.length === 0,
                            onClick: () => probeExits(null),
                          }, [h(Icon, { name: 'zap', size: 12 }), probingAll.value ? ' 正在实测上游...' : ' 实测全部出口']),
                        ]),
                      ]),

                      /* Filter + Search Toolbar */
                      h('div', { class: 'cph-oc-pool-bar' }, [
                        h('div', { class: 'cph-seg-sm' }, [
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: exitFilter.value === 'all' }]), onClick: () => { exitFilter.value = 'all'; } }, `全部 (${poolExits.value.length})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: exitFilter.value === 'ok' }]), onClick: () => { exitFilter.value = 'ok'; } }, '畅通'),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: exitFilter.value === 'warn' }]), onClick: () => { exitFilter.value = 'warn'; } }, '403 / 异常'),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: exitFilter.value === 'untested' }]), onClick: () => { exitFilter.value = 'untested'; } }, '待检测'),
                        ]),
                        h('div', { class: 'search-box', style: { width: '220px' } }, [
                          h(Icon, { name: 'search', size: 13, class: 'search-icon' }),
                          h('input', { class: 'input', placeholder: '筛选节点名 / IP / 地区...', value: exitSearch.value, onInput: (e) => { exitSearch.value = e.target.value; } }),
                        ]),
                      ]),

                      /* Live Probe Result Banner */
                      probeSummary.value
                        ? h('div', { class: 'cph-oc-probe-banner' }, [
                            h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                              h('strong', null, `实测结果（${fmtShortClock(probeSummary.value.checkedAt)}）：`),
                              h('span', { class: 'pill green' }, `畅通 ${probeSummary.value.available}`),
                              (probeSummary.value.blocked || 0) + (probeSummary.value.limited || 0) > 0
                                ? h('span', { class: 'pill amber' }, `上游拦截/限流 ${(probeSummary.value.blocked || 0) + (probeSummary.value.limited || 0)}`)
                                : null,
                              probeSummary.value.unreachable > 0
                                ? h('span', { class: 'pill red' }, `不可达 ${probeSummary.value.unreachable}`)
                                : null,
                            ]),
                            unreachableKeys.value.length > 0 && pool.writable
                              ? h('button', {
                                  type: 'button',
                                  class: 'btn sm text-rose',
                                  disabled: Boolean(poolActionBusy.value),
                                  onClick: () => {
                                    if (window.confirm(`确定一键移出 ${unreachableKeys.value.length} 个不可达代理出口并重载引擎吗？`)) {
                                      runPoolAction('remove', { keys: unreachableKeys.value });
                                    }
                                  },
                                }, `一键移除 ${unreachableKeys.value.length} 个不可达出口`)
                              : null,
                          ])
                        : null,

                      /* Exits Table */
                      filteredExits.value.length === 0
                        ? h('div', { class: 'cph-st-empty-mini', style: { padding: '22px' } }, poolExits.value.length === 0 ? '当前轮询池暂无出口，点击右上角「同步全局代理池」一键导入。' : '没有符合筛选条件的出口节点。')
                        : h('div', { class: 'table-wrap cph-oc-table-wrap' }, [
                            h('table', { class: 'table cph-oc-table' }, [
                              h('thead', null, [
                                h('tr', null, [
                                  h('th', { style: { width: '74px' } }, '顺序'),
                                  h('th', null, '出口节点与地址'),
                                  h('th', null, '地区 / 来源'),
                                  h('th', null, '近期轮询实录（引擎日志）'),
                                  h('th', null, 'OpenCode 上游连通性'),
                                  h('th', { style: { width: '132px', 'text-align': 'right' } }, '操作'),
                                ]),
                              ]),
                              h('tbody', null, filteredExits.value.map((ex) => {
                                const pr = probeMap.value[ex.key];
                                const totalHits = (ex.okCount || 0) + (ex.failCount || 0);
                                const probeClass = pr
                                  ? (pr.verdict === 'available' ? 'green' : pr.verdict === 'limited' || pr.verdict === 'blocked' ? 'amber' : 'red')
                                  : (ex.probeOk === true ? 'green' : ex.probeOk === false ? 'red' : '');
                                const probeLabel = pr
                                  ? (pr.verdict === 'available'
                                      ? `✓ 畅通 ${pr.latencyMs}ms`
                                      : pr.verdict === 'limited'
                                        ? `⚠ 429 限流 ${pr.latencyMs}ms`
                                        : pr.verdict === 'blocked'
                                          ? `⚠ 403 拦截 ${pr.latencyMs}ms`
                                          : `✕ 不可达`)
                                  : (ex.isDirect
                                      ? '本机出口（点实测验证）'
                                      : ex.probeOk === true
                                        ? `全局探活正常${ex.globalLatencyMs ? ` · ${ex.globalLatencyMs}ms` : ''}`
                                        : ex.probeOk === false
                                          ? '全局探活异常'
                                          : '未实测');

                                return h('tr', { key: `${ex.index}-${ex.key}` }, [
                                  h('td', null, [
                                    h('div', { class: 'cph-oc-ord' }, [
                                      h('span', { class: 'mono tabular cph-oc-idx' }, `#${ex.index + 1}`),
                                      pool.writable
                                        ? h('div', { class: 'cph-oc-ord-btns' }, [
                                            h('button', {
                                              type: 'button',
                                              class: 'cph-oc-ord-btn',
                                              title: '上移优先级',
                                              disabled: ex.index === 0 || Boolean(poolActionBusy.value),
                                              onClick: () => runPoolAction('reorder', { fromIndex: ex.index, toIndex: ex.index - 1 }),
                                            }, '↑'),
                                            h('button', {
                                              type: 'button',
                                              class: 'cph-oc-ord-btn',
                                              title: '下移优先级',
                                              disabled: ex.index >= poolExits.value.length - 1 || Boolean(poolActionBusy.value),
                                              onClick: () => runPoolAction('reorder', { fromIndex: ex.index, toIndex: ex.index + 1 }),
                                            }, '↓'),
                                          ])
                                        : null,
                                    ]),
                                  ]),
                                  h('td', null, [
                                    h('div', { class: 'cph-oc-node-cell' }, [
                                      h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                                        h('strong', { style: { 'font-size': '13px', color: 'var(--ink)' } }, ex.label),
                                        ex.isDirect
                                          ? h('span', { class: 'pill blue', style: { 'font-size': '10px' } }, '本机直连')
                                          : ex.matchedProxyId
                                            ? h('span', { class: 'pill', style: { 'font-size': '10px' } }, '全局池')
                                            : h('span', { class: 'pill purple', style: { 'font-size': '10px' } }, '自定义'),
                                      ]),
                                      h('div', { class: 'mono text-muted', style: { 'font-size': '11.5px' } }, ex.display),
                                    ]),
                                  ]),
                                  h('td', null, [
                                    h('div', { style: { 'font-size': '12px', color: 'var(--ink-secondary)', 'max-width': '220px' } }, [
                                      ex.groupTag ? h('span', { class: 'pill', style: { 'font-size': '10px', 'margin-right': '5px' } }, ex.groupTag) : null,
                                      h('span', { title: ex.region }, ex.region || '—'),
                                    ]),
                                  ]),
                                  h('td', null, [
                                    totalHits > 0
                                      ? h('div', { class: 'cph-oc-hit-cell' }, [
                                          h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'wrap' } }, [
                                            ex.okCount > 0 ? h('span', { class: 'pill green tabular', style: { 'font-size': '10.5px' } }, `200 ×${ex.okCount}`) : null,
                                            ex.failCount > 0 ? h('span', { class: 'pill amber tabular', style: { 'font-size': '10.5px' } }, `失败 ×${ex.failCount}`) : null,
                                            ex.lastLatencyMs ? h('span', { class: 'mono text-muted tabular', style: { 'font-size': '11px' } }, `${ex.lastLatencyMs}ms`) : null,
                                          ]),
                                          h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } }, `${ex.lastModel ? `${ex.lastModel} · ` : ''}${fmtRelTime(ex.lastUsedAt)}`),
                                        ])
                                      : h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '近期暂无命中'),
                                  ]),
                                  h('td', null, [
                                    h('span', {
                                      class: wt(['pill tabular', probeClass]),
                                      title: pr?.detail || probeLabel,
                                      style: { 'font-size': '11px' },
                                    }, probeLabel),
                                  ]),
                                  h('td', { style: { 'text-align': 'right' } }, [
                                    h('div', { class: 'row', style: { gap: '4px', 'justify-content': 'flex-end' } }, [
                                      h('button', {
                                        type: 'button',
                                        class: 'btn sm',
                                        disabled: isBusy(`probe-exit:${ex.key}`) || probingAll.value,
                                        onClick: () => probeExits([ex.key]),
                                      }, isBusy(`probe-exit:${ex.key}`) ? '测中' : '实测'),
                                      pool.writable
                                        ? h('button', {
                                            type: 'button',
                                            class: 'btn ghost sm text-rose',
                                            title: '从 OpenCode 轮询池移出',
                                            disabled: Boolean(poolActionBusy.value),
                                            onClick: () => {
                                              if (window.confirm(`确定将「${ex.label}」移出 OpenCode 轮询池吗？（不会删除全局代理池节点）`)) {
                                                runPoolAction('remove', { index: ex.index });
                                              }
                                            },
                                          }, '移出')
                                        : null,
                                    ]),
                                  ]),
                                ]);
                              })),
                            ]),
                          ]),

                      /* Unassigned Global Proxies Strip */
                      unassigned.length > 0 && pool.writable
                        ? h('div', { class: 'cph-oc-unassigned' }, [
                            h('span', { class: 'cph-oc-unassigned-lbl' }, `全局池还有 ${unassigned.length} 个未加入节点：`),
                            h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'wrap', flex: '1' } }, [
                              ...unassigned.slice(0, 12).map((gp) => h('button', {
                                key: gp.id,
                                type: 'button',
                                class: 'cph-st-org-chip',
                                disabled: Boolean(poolActionBusy.value),
                                onClick: () => runPoolAction('add-global', { proxyIds: [gp.id] }),
                              }, [`+ ${gp.label}`, h('strong', { class: 'mono' }, gp.host)])),
                              h('button', {
                                type: 'button',
                                class: 'btn primary sm',
                                disabled: Boolean(poolActionBusy.value),
                                onClick: () => runPoolAction('add-global', { proxyIds: unassigned.map((g) => g.id) }),
                              }, `全部加入 (+${unassigned.length})`),
                            ]),
                          ])
                        : null,
                    ]),

                    /* 3. Bottom Operations Deck: Left = Engine Rotation Policy & WARP, Right = Live Rotation Hops Feed */
                    h('div', { class: 'cph-st-bento-2' }, [
                      /* Left: Engine Rotation Policy, WARP & SOTA Chain */
                      h('section', { class: 'cph-st-card' }, [
                        h('div', { class: 'cph-st-card-head' }, [
                          h('div', null, [
                            h('div', { class: 'cph-st-card-title' }, '引擎轮询策略 · WARP · SOTA 链'),
                            h('div', { class: 'cph-st-card-sub' }, '直接控制 opencode2api 匿名出口并发、冷却时间、WARP 扩展池与模型故障转移顺序'),
                          ]),
                          policyDirty.value ? h('span', { class: 'pill amber' }, '未保存') : h('span', { class: 'pill green' }, '已生效'),
                        ]),
                        h('div', { class: 'cph-oc-toggle-row' }, [
                          h('label', { class: 'cph-oc-chk' }, [
                            h('input', { type: 'checkbox', checked: pf.anonymous, onChange: (e) => { pf.anonymous = e.target.checked; policyDirty.value = true; } }),
                            h('span', null, '匿名免费模式 (anonymous)'),
                          ]),
                          h('label', { class: 'cph-oc-chk' }, [
                            h('input', { type: 'checkbox', checked: pf.freeOnly, onChange: (e) => { pf.freeOnly = e.target.checked; policyDirty.value = true; } }),
                            h('span', null, '仅暴露免费模型 (free_only)'),
                          ]),
                          h('label', { class: 'cph-oc-chk' }, [
                            h('input', { type: 'checkbox', checked: pf.warpEnabled, onChange: (e) => { pf.warpEnabled = e.target.checked; policyDirty.value = true; } }),
                            h('span', null, '启用 Cloudflare WARP 出口池'),
                          ]),
                        ]),
                        h('div', { class: 'cph-oc-form-3' }, [
                          h('div', { class: 'field' }, [
                            h('label', null, '单次最大轮询出口'),
                            h('input', { type: 'number', min: 0, max: 100, class: 'input mono', value: pf.maxAnonymousExits, onInput: (e) => { pf.maxAnonymousExits = Number(e.target.value || 0); policyDirty.value = true; } }),
                          ]),
                          h('div', { class: 'field' }, [
                            h('label', null, '异常出口冷却 (秒)'),
                            h('input', { type: 'number', min: 1, max: 3600, class: 'input mono', value: pf.failureCooldownSeconds, onInput: (e) => { pf.failureCooldownSeconds = Number(e.target.value || 15); policyDirty.value = true; } }),
                          ]),
                          h('div', { class: 'field' }, [
                            h('label', null, '单请求最大重试'),
                            h('input', { type: 'number', min: 1, max: 10, class: 'input mono', value: pf.maxRetries, onInput: (e) => { pf.maxRetries = Number(e.target.value || 3); policyDirty.value = true; } }),
                          ]),
                          h('div', { class: 'field' }, [
                            h('label', null, '连接超时 (秒)'),
                            h('input', { type: 'number', min: 2, max: 60, class: 'input mono', value: pf.connectTimeoutSeconds, onInput: (e) => { pf.connectTimeoutSeconds = Number(e.target.value || 8); policyDirty.value = true; } }),
                          ]),
                          h('div', { class: 'field' }, [
                            h('label', null, '免费 IP 封禁冷却 (秒)'),
                            h('input', { type: 'number', min: 0, max: 86400, class: 'input mono', value: pf.freeTierBlockSeconds, onInput: (e) => { pf.freeTierBlockSeconds = Number(e.target.value || 0); policyDirty.value = true; } }),
                          ]),
                          h('div', { class: 'field' }, [
                            h('label', null, '首包切换超时 (秒)'),
                            h('input', { type: 'number', min: 5, max: 120, class: 'input mono', value: pf.firstOutputSeconds, onInput: (e) => { pf.firstOutputSeconds = Number(e.target.value || 30); policyDirty.value = true; } }),
                          ]),
                          h('div', { class: 'field' }, [
                            h('label', null, '默认思考强度'),
                            h('select', { class: 'input', value: pf.reasoningEffort, onChange: (e) => { pf.reasoningEffort = e.target.value; policyDirty.value = true; } }, [
                              h('option', { value: 'low' }, 'low（快速）'),
                              h('option', { value: 'medium' }, 'medium（均衡）'),
                              h('option', { value: 'high' }, 'high（深度）'),
                            ]),
                          ]),
                          h('div', { class: 'field' }, [
                            h('label', null, '优先上游层'),
                            h('select', { class: 'input', value: pf.prefer, onChange: (e) => { pf.prefer = e.target.value; policyDirty.value = true; } }, [
                              h('option', { value: 'zen' }, 'Zen 通道（推荐）'),
                              h('option', { value: 'go' }, 'Go 通道'),
                            ]),
                          ]),
                          pf.warpEnabled
                            ? h('div', { class: 'field' }, [
                                h('label', null, 'WARP 池大小 / 协议栈'),
                                h('div', { class: 'row', style: { gap: '4px' } }, [
                                  h('input', { type: 'number', min: 1, max: 16, class: 'input mono', style: { width: '64px' }, value: pf.warpPoolSize, onInput: (e) => { pf.warpPoolSize = Number(e.target.value || 2); policyDirty.value = true; } }),
                                  h('select', { class: 'input', style: { flex: '1' }, value: pf.warpStack, onChange: (e) => { pf.warpStack = e.target.value; policyDirty.value = true; } }, [
                                    h('option', { value: 'ipv6' }, 'IPv6'),
                                    h('option', { value: 'ipv4' }, 'IPv4'),
                                    h('option', { value: 'dual' }, 'Dual'),
                                  ]),
                                ]),
                              ])
                            : h('div', { class: 'field' }, [
                                h('label', null, '引擎密钥层统计'),
                                h('div', { class: 'cph-oc-static-val mono' }, `Zen ${ec.zenKeyCount || 0} · Go ${ec.goKeyCount || 0} · Server ${ec.serverKeyCount || 0}`),
                              ]),
                        ]),
                        /* SOTA Rotation Order */
                        h('div', { class: 'field', style: { 'margin-top': '4px' } }, [
                          h('label', null, 'SOTA 别名自动轮换顺序（alias: sota，逗号分隔）'),
                          h('input', {
                            class: 'input mono',
                            value: pf.sotaOrderText,
                            placeholder: 'deepseek-v4.1-flash, glm-5.3, grok-4.6, kimi-k3, qwen3.8-max',
                            onInput: (e) => { pf.sotaOrderText = e.target.value; policyDirty.value = true; },
                          }),
                        ]),
                        rot && (rot.groups || []).some((g) => g.order && g.order.length > 0)
                          ? h('div', { class: 'cph-st-rot-box' }, (rot.groups || []).filter((g) => g.order && g.order.length > 0).map((g) =>
                              h('div', { key: g.id, class: 'cph-st-rot-group' }, [
                                h('div', { class: 'cph-st-rot-head' }, [
                                  h('span', { class: 'pill blue mono' }, `alias: ${g.alias}`),
                                  h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, `当前激活: ${g.current || '自动'} · Gen #${g.generation}`),
                                ]),
                                h('div', { class: 'cph-st-rot-chain' }, g.order.flatMap((mName, idx) => {
                                  const isCur = mName === g.current;
                                  const nodes = [h('span', { key: mName, class: wt(['cph-st-rot-node mono', { current: isCur }]) }, [isCur ? h('span', { class: 'cph-st-rot-dot' }) : null, mName])];
                                  if (idx < g.order.length - 1) nodes.push(h('span', { key: `a-${idx}`, class: 'cph-st-rot-arr' }, '→'));
                                  return nodes;
                                })),
                              ])
                            ))
                          : null,
                        h('div', { class: 'cph-st-node-foot', style: { 'margin-top': '4px' } }, [
                          h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '保存时自动备份 config.json.bak 并重启 opencode2api 生效'),
                          h('div', { class: 'row', style: { gap: '6px' } }, [
                            policyDirty.value
                              ? h('button', { type: 'button', class: 'btn ghost sm', onClick: () => hydratePolicyForm(runtime.value) }, '重置')
                              : null,
                            h('button', {
                              type: 'button',
                              class: 'btn primary sm',
                              disabled: Boolean(poolActionBusy.value) || !pool.writable,
                              onClick: saveEnginePolicy,
                            }, poolActionBusy.value === 'save-policy' ? '保存并重启中...' : '保存策略并重载引擎'),
                          ]),
                        ]),
                      ]),

                      /* Right: Real-time Proxy Rotation Hops Feed + Passive Availability */
                      h('section', { class: 'cph-st-card' }, [
                        h('div', { class: 'cph-st-card-head' }, [
                          h('div', null, [
                            h('div', { class: 'cph-st-card-title' }, '实时出口轮询轨迹'),
                            h('div', { class: 'cph-st-card-sub' }, '直读 opencode2api 引擎上游调度日志：每次请求命中的代理出口、容灾切换与耗时'),
                          ]),
                          h('button', { type: 'button', class: 'btn ghost sm', title: '刷新轨迹', onClick: () => loadAll(true) }, [h(Icon, { name: 'refresh', size: 12 }), ' 刷新']),
                        ]),
                        hops.length === 0
                          ? h('div', { class: 'cph-st-empty-mini', style: { padding: '24px' } }, '暂无近期出口轮询轨迹（发起一次「对话实测」后此处将即时显示命中的出口代理与耗时）')
                          : h('div', { class: 'cph-oc-hop-list' }, hops.slice(0, 14).map((hop, i) =>
                              h('div', { key: `${hop.time}-${i}`, class: wt(['cph-oc-hop-row', hop.ok ? 'ok' : 'fail']) }, [
                                h('span', { class: 'mono text-muted cph-oc-hop-t tabular' }, fmtShortClock(hop.time)),
                                h('span', { class: wt(['pill mono tabular', hop.ok ? 'green' : hop.status === 403 || hop.status === 429 ? 'amber' : 'red']), style: { 'font-size': '10.5px', 'min-width': '44px', 'justify-content': 'center' } }, String(hop.status || 'ERR')),
                                h('div', { class: 'cph-oc-hop-main' }, [
                                  h('span', { class: 'cph-oc-hop-node' }, hop.label),
                                  hop.model ? h('span', { class: 'mono text-muted', style: { 'font-size': '11px' } }, hop.model) : null,
                                ]),
                                hop.attempt > 1 ? h('span', { class: 'pill blue', style: { 'font-size': '10px' } }, `容灾 #${hop.attempt}`) : null,
                                h('span', { class: 'mono text-muted tabular cph-oc-hop-ms' }, hop.durationMs ? `${hop.durationMs}ms` : '—'),
                              ])
                            )),
                        /* Passive Model Availability Snapshot */
                        avails.length > 0
                          ? h('div', { class: 'cph-st-avail-strip', style: { 'margin-top': 'auto' } }, [
                              h('span', { class: 'cph-st-camo-label' }, '被动可用性探针'),
                              ...avails.slice(0, 8).map((a) => h('span', {
                                key: a.model,
                                class: wt(['cph-st-avail-chip mono', a.disabled ? 'err' : 'ok']),
                                title: `原因: ${a.reason || 'ok'} · 通道: ${a.channel || '-'} · 检查: ${fmtRelTime(a.checkedAt)}`,
                              }, `${a.disabled ? '✕' : '✓'} ${a.model}`)),
                            ])
                          : null,
                      ]),
                    ]),

                    /* 4. Collapsible Secondary Drawer: ZYAPI Bridge & Optional Paid Official Console Keys */
                    h('section', { class: 'cph-st-card cph-oc-bridge-drawer' }, [
                      h('div', { class: 'cph-oc-bridge-bar', onClick: () => { showBridgeDrawer.value = !showBridgeDrawer.value; } }, [
                        h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                          h(Icon, { name: 'server', size: 14 }),
                          h('strong', { style: { 'font-size': '13px', color: 'var(--ink)' } }, '网关桥接与可选付费 Console Key（高级）'),
                          h('span', { class: 'pill', style: { 'font-size': '11px' } }, `本地引擎桥接 ${sum.engineCount || 0} · 付费直连 Key ${sum.directCount || 0}`),
                        ]),
                        h('span', { class: 'text-muted', style: { 'font-size': '12px' } }, showBridgeDrawer.value ? '收起 ▴' : '展开管理 ▾'),
                      ]),
                      showBridgeDrawer.value
                        ? h('div', { class: 'cph-oc-bridge-body' }, [
                            h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '8px', 'flex-wrap': 'wrap', 'margin-bottom': '10px' } }, [
                              h('span', { class: 'text-muted', style: { 'font-size': '12px' } }, '默认已通过本机回环桥接至 127.0.0.1:18080 代理池引擎；如需同时接入付费 OpenCode Console API Key 可在此追加。'),
                              h('div', { class: 'row', style: { gap: '6px' } }, [
                                PolicyPanel ? h('button', { type: 'button', class: 'btn sm', onClick: () => { showPolicy.value = !showPolicy.value; } }, showPolicy.value ? '收起网关调度策略' : '网关调度策略') : null,
                                h('button', { type: 'button', class: 'btn sm', onClick: () => { credModalAccount.value = null; credModalMode.value = 'import'; } }, [h(Icon, { name: 'upload', size: 12 }), ' 导入凭证']),
                                h('button', { type: 'button', class: 'btn sm', onClick: () => openAddModal('direct') }, [h(Icon, { name: 'key', size: 12 }), ' + 添加官方 Console Key']),
                                h('button', { type: 'button', class: 'btn sm', onClick: () => openAddModal('engine') }, [h(Icon, { name: 'plus', size: 12 }), ' + 引擎桥接']),
                              ]),
                            ]),
                            showPolicy.value && PolicyPanel
                              ? h('div', { style: { 'margin-bottom': '10px' } }, [h(PolicyPanel, { channelId: 'opencode', config: config.value, onUpdated: (c) => { config.value = c; emit('refresh-sidebar'); }, onNotify: (m, lv) => emit('notify', m, lv) })])
                              : null,
                            h('div', { class: 'cph-oc-bridge-list' }, accounts.value.map((acc) => {
                              const isEng = acc.mode === 'engine';
                              return h('div', { key: acc.id, class: 'cph-oc-bridge-row' }, [
                                h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                                  h('span', { class: wt(['cph-st-mode-tag', isEng ? 'eng' : 'dir']) }, isEng ? '引擎桥接' : 'Console Key'),
                                  h('strong', { style: { 'font-size': '13px' } }, acc.name),
                                  h('span', { class: 'mono text-muted', style: { 'font-size': '11.5px' } }, acc.baseUrl),
                                  h('span', { class: wt(['pill', acc.enabled ? 'green' : '']) }, acc.enabled ? '启用' : '暂停'),
                                  h('span', { class: 'text-muted mono', style: { 'font-size': '11.5px' } }, `并发上限 ${acc.maxConcurrency || 5}`),
                                ]),
                                h('div', { class: 'row', style: { gap: '5px' } }, [
                                  h('button', { type: 'button', class: 'btn ghost sm', onClick: () => openEditModal(acc) }, '编辑'),
                                  h('button', { type: 'button', class: 'btn ghost sm', title: '单独导出该账号凭证', onClick: () => { credModalAccount.value = acc; credModalMode.value = 'export'; } }, '导出'),
                                  h('button', { type: 'button', class: 'btn ghost sm', disabled: isBusy(`tog:${acc.id}`), onClick: () => toggleAccount(acc) }, acc.enabled ? '停用' : '启用'),
                                  !isEng ? h('button', { type: 'button', class: 'btn ghost sm text-rose', disabled: isBusy(`del:${acc.id}`), onClick: () => deleteAccount(acc) }, '删除') : null,
                                ]),
                              ]);
                            })),
                          ])
                        : null,
                    ]),
                  ])
                : activeTab.value === 'models'
                  ? h('div', { class: 'cph-st-stack' }, [
                      /* Models Toolbar */
                      h('div', { class: 'cph-st-toolbar' }, [
                        h('div', { class: 'cph-seg-sm' }, [
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modelFilter.value === 'all' }]), onClick: () => { modelFilter.value = 'all'; } }, `全部 (${modelStats.value.total})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modelFilter.value === 'free' }]), onClick: () => { modelFilter.value = 'free'; } }, `免费 Free (${modelStats.value.free})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modelFilter.value === '1m' }]), onClick: () => { modelFilter.value = '1m'; } }, `1M 上下文 (${modelStats.value.longCtx})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modelFilter.value === 'vision' }]), onClick: () => { modelFilter.value = 'vision'; } }, `视觉 (${modelStats.value.vision})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modelFilter.value === 'routed' }]), onClick: () => { modelFilter.value = 'routed'; } }, `已入 /v1`),
                        ]),
                        h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap', flex: '1', 'justify-content': 'flex-end' } }, [
                          h('div', { class: 'search-box', style: { width: '200px' } }, [
                            h(Icon, { name: 'search', size: 13, class: 'search-icon' }),
                            h('input', { class: 'input', placeholder: '搜索模型 ID...', value: modelSearch.value, onInput: (e) => { modelSearch.value = e.target.value; } }),
                          ]),
                          h('button', { type: 'button', class: 'btn sm', onClick: () => batchToggleModels(true) }, '全开'),
                          h('button', { type: 'button', class: 'btn sm', onClick: () => { showAddModel.value = true; } }, [h(Icon, { name: 'plus', size: 12 }), ' 新增']),
                          h('button', { type: 'button', class: 'btn sm', disabled: syncingModels.value, onClick: syncModels }, [h(Icon, { name: 'refresh', size: 12 }), syncingModels.value ? ' 同步中' : ' 同步目录']),
                          h('button', { type: 'button', class: 'btn sm', onClick: () => openPublish('') }, [h(Icon, { name: 'route', size: 12 }), ' 发布 /v1']),
                          h('button', { type: 'button', class: 'btn primary sm', onClick: () => { playgroundOpen.value = !playgroundOpen.value; } }, [h(Icon, { name: 'play', size: 12 }), playgroundOpen.value ? ' 收起流式实测台' : ' 流式实测台']),
                        ]),
                      ]),

                      /* Embedded Real Streaming ModelPlayground */
                      playgroundOpen.value && comps.ModelPlayground
                        ? h('div', { class: 'cph-st-pg-wrap' }, [
                            h(comps.ModelPlayground, {
                              modelId: playgroundModelId.value,
                              selectedModel: selectedPlaygroundModel.value,
                              channelId: 'opencode',
                              accounts: accounts.value,
                              modelOptions: models.value,
                              'onUpdate:modelId': (id) => { playgroundModelId.value = id; },
                              onTested: () => loadAll(true),
                            }),
                          ])
                        : null,

                      /* Visual Model Spec Cards */
                      filteredModels.value.length === 0
                        ? h('div', { class: 'panel cph-st-empty-card' }, [
                            h('div', { class: 'empty-title' }, '暂无匹配的 OpenCode 模型'),
                            h('div', { class: 'empty-desc' }, '点击上方「同步目录」自动从 opencode2api 引擎拉取最新免费模型与上下文元数据。'),
                          ])
                        : h('div', { class: 'cph-st-model-grid' }, filteredModels.value.map((m) => {
                            const c = m.capabilities || {};
                            const maxIn = Number(c.maxInputTokens || 0);
                            const maxOut = Number(c.maxOutputTokens || 0);
                            const ctxPct = Math.min(100, Math.max(8, Math.round((maxIn / 1_048_576) * 100)));
                            const proto = fmtProto(c.upstreamProtocol || 'openai-chat');
                            const isRouted = routedSet.value.has(String(m.modelId).toLowerCase());
                            const av = availMap.value.get(String(m.modelId).toLowerCase());
                            return h('div', { key: m.modelId, class: wt(['cph-st-model-card', { off: !m.enabled }]) }, [
                              h('div', { class: 'cph-st-model-top' }, [
                                h('div', { style: { 'min-width': '0', flex: '1' } }, [
                                  h('button', {
                                    type: 'button',
                                    class: 'cph-st-model-id mono',
                                    title: '点击复制模型 ID',
                                    onClick: async () => { const ok = await copyText(m.modelId); emit('notify', ok ? `已复制 ${m.modelId}` : '复制失败'); },
                                  }, m.modelId),
                                  h('div', { class: 'row', style: { gap: '4px', 'margin-top': '5px', 'flex-wrap': 'wrap' } }, [
                                    c.free ? h('span', { class: 'pill green', style: { 'font-size': '10px' } }, 'FREE 免费') : h('span', { class: 'pill', style: { 'font-size': '10px' } }, c.credits ? `Zen ${c.credits}` : 'Zen 计费'),
                                    h('span', { class: wt(['pill', proto.cls]), style: { 'font-size': '10px' } }, proto.short),
                                    c.vision ? h('span', { class: 'pill purple', style: { 'font-size': '10px' } }, 'Vision') : null,
                                    c.reasoning ? h('span', { class: 'pill blue', style: { 'font-size': '10px' } }, 'Reasoning') : null,
                                    isRouted ? h('span', { class: 'pill green', style: { 'font-size': '10px' } }, '/v1 已路由') : null,
                                    av ? h('span', { class: wt(['pill', av.disabled ? 'red' : 'green']), style: { 'font-size': '10px' }, title: `探活: ${av.reason}` }, av.disabled ? '引擎禁用' : '引擎实测可用') : null,
                                  ]),
                                ]),
                                h('label', { class: 'cph-st-switch', title: m.enabled ? '点击停用' : '点击启用' }, [
                                  h('input', { type: 'checkbox', checked: Boolean(m.enabled), disabled: isBusy(`mod:${m.modelId}`), onChange: () => toggleModel(m) }),
                                  h('span', { class: 'cph-st-slider' }),
                                ]),
                              ]),
                              h('div', { class: 'cph-st-ctx-meter' }, [
                                h('div', { class: 'cph-st-ctx-labels tabular' }, [
                                  h('span', null, `上下文窗口 ${fmtCtx(maxIn)}`),
                                  h('span', null, `最大输出 ${fmtCtx(maxOut)}`),
                                ]),
                                h('div', { class: 'cph-st-ctx-track' }, [
                                  h('div', { class: wt(['cph-st-ctx-fill', maxIn >= 900000 ? 'mega' : '']), style: { width: `${maxIn > 0 ? ctxPct : 12}%` } }),
                                ]),
                              ]),
                              h('div', { class: 'cph-st-model-foot' }, [
                                h('button', {
                                  type: 'button',
                                  class: 'btn sm',
                                  onClick: () => { playgroundModelId.value = m.modelId; playgroundOpen.value = true; },
                                }, [h(Icon, { name: 'play', size: 11 }), ' 流式实测']),
                                h('button', { type: 'button', class: 'btn ghost sm', onClick: () => openTestModal('', m.modelId) }, [h(Icon, { name: 'zap', size: 11 }), ' 快测']),
                                h(AddRoute, { channel: 'opencode', model: m, onNotify: msg => emit('notify', msg), onRefresh: () => loadAll(true) }),
                                h('button', { type: 'button', class: 'btn ghost sm text-rose', style: { 'margin-left': 'auto' }, onClick: () => deleteModel(m) }, [h(Icon, { name: 'trash', size: 11 })]),
                              ]),
                            ]);
                          })),
                    ])
                  : activeTab.value === 'reports'
                    ? (comps.ReportsTab ? h(comps.ReportsTab, { channelId: 'opencode', onNotify: (m, lv) => emit('notify', m, lv) }) : null)
                    : (comps.LogsTab ? h(comps.LogsTab, { channelId: 'opencode', onNotify: (m, lv) => emit('notify', m, lv) }) : null),
          ]),

          /* ── Add Custom Proxy Modal ── */
          customPxOpen.value
            ? h('div', { class: 'modal-mask', onClick: (e) => { if (e.target === e.currentTarget) customPxOpen.value = false; } }, [
                h('div', { class: 'modal-box', style: { 'max-width': '540px', width: '94vw' } }, [
                  h('div', { class: 'cph-st-modal-head' }, [
                    h('div', null, [
                      h('h3', { class: 'cph-st-modal-title' }, '添加自定义代理出口到 OpenCode 轮询池'),
                      h('p', { class: 'cph-st-modal-sub' }, '每行一条，支持 socks5://user:pass@ip:port、http://ip:port 或 ip:port:user:pass，自动校验去重并重启引擎'),
                    ]),
                    h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { customPxOpen.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
                  ]),
                  h('div', { class: 'field' }, [
                    h('textarea', {
                      class: 'input mono',
                      rows: 6,
                      value: customPxText.value,
                      placeholder: 'socks5://user:pass@1.2.3.4:1080\nhttp://user:pass@5.6.7.8:8080',
                      onInput: (e) => { customPxText.value = e.target.value; },
                    }),
                  ]),
                  h('div', { class: 'cph-st-modal-foot' }, [
                    h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '自动拒绝内网/保留 IP（SSRF 防护）并自动将 socks5h 转为引擎原生 socks5'),
                    h('div', { class: 'row', style: { gap: '8px' } }, [
                      h('button', { type: 'button', class: 'btn sm', onClick: () => { customPxOpen.value = false; } }, '取消'),
                      h('button', { type: 'button', class: 'btn primary sm', disabled: customPxBusy.value || !customPxText.value.trim(), onClick: submitCustomProxies }, customPxBusy.value ? '写入并重载...' : '加入轮询池'),
                    ]),
                  ]),
                ]),
              ])
            : null,

          /* ── Bridge / Optional Direct Key Modal ── */
          accModalOpen.value
            ? h('div', { class: 'modal-mask', onClick: (e) => { if (e.target === e.currentTarget) accModalOpen.value = false; } }, [
                h('div', { class: 'modal-box cph-st-modal-lg' }, [
                  h('div', { class: 'cph-st-modal-head' }, [
                    h('div', null, [
                      h('h3', { class: 'cph-st-modal-title' }, accModalEditingId.value ? '编辑 OpenCode 桥接 / 通道' : '添加 OpenCode 通道'),
                      h('p', { class: 'cph-st-modal-sub' }, '正常使用无需添加账号；仅在需要调整本地引擎桥接参数或追加付费 Console API Key 时配置'),
                    ]),
                    h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { accModalOpen.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
                  ]),
                  h('div', { class: 'cph-st-mode-picker' }, [
                    h('button', {
                      type: 'button',
                      class: wt(['cph-st-mode-opt', { active: accForm.value.mode === 'engine' }]),
                      onClick: () => { accForm.value.mode = 'engine'; },
                    }, [
                      h('strong', null, '⚡ 本地 opencode2api 引擎桥接'),
                      h('span', null, '转发至 127.0.0.1:18080 代理池轮询引擎'),
                    ]),
                    h('button', {
                      type: 'button',
                      class: wt(['cph-st-mode-opt', { active: accForm.value.mode === 'direct' }]),
                      onClick: () => { accForm.value.mode = 'direct'; },
                    }, [
                      h('strong', null, '🔑 官方 Console API Key（可选付费）'),
                      h('span', null, '直连 opencode.ai/zen/v1，独立于匿名代理池'),
                    ]),
                  ]),
                  h('div', { class: 'cph-st-form-grid' }, [
                    h('div', { class: 'field' }, [
                      h('label', null, '显示名称'),
                      h('input', { class: 'input', value: accForm.value.name, onInput: (e) => { accForm.value.name = e.target.value; } }),
                    ]),
                    accForm.value.mode === 'engine'
                      ? h('div', { class: 'field' }, [
                          h('label', null, '本地引擎地址'),
                          h('input', { class: 'input mono', value: accForm.value.engineBaseUrl, onInput: (e) => { accForm.value.engineBaseUrl = e.target.value; } }),
                        ])
                      : h('div', { class: 'field' }, [
                          h('label', null, 'Zen Base URL'),
                          h('input', { class: 'input mono', value: accForm.value.baseUrl, onInput: (e) => { accForm.value.baseUrl = e.target.value; } }),
                        ]),
                    h('div', { class: 'field cph-st-col-2' }, [
                      h('label', null, accForm.value.mode === 'engine' ? `引擎 server_key${accModalEditingId.value ? '（留空不变）' : ''}` : `官方 Console API Key${accModalEditingId.value ? '（留空不变）' : ''}`),
                      h('input', { type: 'password', class: 'input mono', value: accForm.value.apiKey, onInput: (e) => { accForm.value.apiKey = e.target.value; } }),
                    ]),
                    h('div', { class: 'field' }, [
                      h('label', null, '最大并发数'),
                      h('input', { type: 'number', min: 1, max: 100, class: 'input', value: accForm.value.maxConcurrency, onInput: (e) => { accForm.value.maxConcurrency = Number(e.target.value || 5); } }),
                    ]),
                    h('div', { class: 'field' }, [
                      h('label', null, '调度优先级'),
                      h('input', { type: 'number', class: 'input', value: accForm.value.priority, onInput: (e) => { accForm.value.priority = Number(e.target.value || 100); } }),
                    ]),
                    accForm.value.mode === 'direct'
                      ? h('div', { class: 'field cph-st-col-2' }, [
                          h('label', null, '出口代理'),
                          h('select', {
                            class: 'input',
                            value: accForm.value.proxyMode === 'auto' ? '__auto__' : (accForm.value.proxyMode === 'bound' ? accForm.value.proxyId : '__direct__'),
                            onChange: (e) => {
                              const v = e.target.value;
                              if (v === '__auto__') { accForm.value.proxyMode = 'auto'; accForm.value.proxyId = ''; }
                              else if (v === '__direct__') { accForm.value.proxyMode = 'direct'; accForm.value.proxyId = ''; }
                              else { accForm.value.proxyMode = 'bound'; accForm.value.proxyId = v; }
                            },
                          }, [
                            !accModalEditingId.value && proxies.value.length > 0 ? h('option', { value: '__auto__' }, fmtAutoProxyOpt(nextProxyHint.value)) : null,
                            h('option', { value: '__direct__' }, '服务端直连'),
                            ...proxies.value.map((p) => h('option', { key: p.id, value: p.id }, `${p.label || p.host} (${p.protocol})`)),
                          ]),
                        ])
                      : null,
                  ]),
                  h('div', { class: 'cph-st-modal-foot' }, [
                    h('span', null, ''),
                    h('div', { class: 'row', style: { gap: '8px' } }, [
                      h('button', { type: 'button', class: 'btn sm', onClick: () => { accModalOpen.value = false; } }, '取消'),
                      h('button', { type: 'button', class: 'btn primary sm', disabled: accModalBusy.value, onClick: saveAccount }, accModalBusy.value ? '保存中...' : '保存'),
                    ]),
                  ]),
                ]),
              ])
            : null,

          /* ── Quick Test Chat Modal ── */
          testOpen.value
            ? h('div', { class: 'modal-mask', onClick: (e) => { if (e.target === e.currentTarget) testOpen.value = false; } }, [
                h('div', { class: 'modal-box cph-st-modal-lg' }, [
                  h('div', { class: 'cph-st-modal-head' }, [
                    h('div', null, [
                      h('h3', { class: 'cph-st-modal-title' }, 'OpenCode 代理池极速对话实测'),
                      h('p', { class: 'cph-st-modal-sub' }, '经由 opencode2api 代理池轮询发起单轮测活，完成后自动刷新右侧出口命中轨迹'),
                    ]),
                    h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { testOpen.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
                  ]),
                  h('div', { class: 'cph-st-form-grid' }, [
                    h('div', { class: 'field' }, [
                      h('label', null, '测试模型'),
                      h('select', { class: 'input mono', value: testForm.value.model, onChange: (e) => { testForm.value.model = e.target.value; } },
                        models.value.map((m) => h('option', { key: m.modelId, value: m.modelId }, m.modelId))),
                    ]),
                    h('div', { class: 'field' }, [
                      h('label', null, '入站协议'),
                      h('select', { class: 'input', value: testForm.value.protocol, onChange: (e) => { testForm.value.protocol = e.target.value; } }, [
                        h('option', { value: 'openai' }, 'OpenAI Chat (/chat/completions)'),
                        h('option', { value: 'anthropic' }, 'Anthropic Messages (/messages)'),
                        h('option', { value: 'responses' }, 'OpenAI Responses (/responses)'),
                      ]),
                    ]),
                    h('div', { class: 'field cph-st-col-2' }, [
                      h('label', null, '测试提示词'),
                      h('input', { class: 'input', value: testForm.value.prompt, onInput: (e) => { testForm.value.prompt = e.target.value; } }),
                    ]),
                  ]),
                  testResult.value
                    ? h('div', { class: wt(['cph-st-test-res', testResult.value.ok ? 'ok' : 'err']) }, [
                        h('div', { class: 'row', style: { 'justify-content': 'space-between', 'margin-bottom': '6px' } }, [
                          h('strong', null, testResult.value.ok ? `✓ 连通通过 · HTTP ${testResult.value.statusCode}` : `✕ 测试失败 · HTTP ${testResult.value.statusCode}`),
                          h('span', { class: 'mono tabular', style: { 'font-size': '11.5px' } }, `${testResult.value.latencyMs}ms · ${testResult.value.protocol}`),
                        ]),
                        h('pre', { class: 'cph-st-test-pre mono' }, testResult.value.fullReply || testResult.value.replyPreview || '(无响应正文)'),
                      ])
                    : null,
                  h('div', { class: 'cph-st-modal-foot' }, [
                    h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '测活请求标记为 is_test，不计入正式流量报表'),
                    h('div', { class: 'row', style: { gap: '8px' } }, [
                      h('button', { type: 'button', class: 'btn sm', onClick: () => { testOpen.value = false; } }, '关闭'),
                      h('button', { type: 'button', class: 'btn primary sm', disabled: testBusy.value, onClick: runQuickTest }, [h(Icon, { name: 'zap', size: 13 }), testBusy.value ? ' 发送中...' : ' 立即发送测试']),
                    ]),
                  ]),
                ]),
              ])
            : null,

          /* ── Add Model Modal ── */
          showAddModel.value
            ? h('div', { class: 'modal-mask', onClick: (e) => { if (e.target === e.currentTarget) showAddModel.value = false; } }, [
                h('div', { class: 'modal-box', style: { 'max-width': '480px' } }, [
                  h('div', { class: 'cph-st-modal-head' }, [
                    h('h3', { class: 'cph-st-modal-title' }, '手动添加 OpenCode 模型'),
                    h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { showAddModel.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
                  ]),
                  h('div', { class: 'cph-st-form-grid' }, [
                    h('div', { class: 'field cph-st-col-2' }, [
                      h('label', null, '模型 ID'),
                      h('input', { class: 'input mono', value: addModelForm.value.modelId, onInput: (e) => { addModelForm.value.modelId = e.target.value; }, placeholder: '例如：deepseek-v4.1-flash-free' }),
                    ]),
                    h('div', { class: 'field' }, [
                      h('label', null, '上游协议'),
                      h('select', { class: 'input', value: addModelForm.value.upstreamProtocol, onChange: (e) => { addModelForm.value.upstreamProtocol = e.target.value; } }, [
                        h('option', { value: 'openai-chat' }, 'OpenAI Chat'),
                        h('option', { value: 'anthropic-messages' }, 'Anthropic Messages'),
                        h('option', { value: 'openai-responses' }, 'OpenAI Responses'),
                        h('option', { value: 'google-gemini' }, 'Google Gemini'),
                      ]),
                    ]),
                    h('div', { class: 'field' }, [
                      h('label', null, '上下文窗口 (Tokens)'),
                      h('input', { type: 'number', class: 'input', value: addModelForm.value.maxInputTokens, onInput: (e) => { addModelForm.value.maxInputTokens = e.target.value; } }),
                    ]),
                    h('div', { class: 'field cph-st-col-2 row', style: { gap: '14px' } }, [
                      h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer' } }, [h('input', { type: 'checkbox', checked: addModelForm.value.free, onChange: (e) => { addModelForm.value.free = e.target.checked; } }), '免费模型']),
                      h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer' } }, [h('input', { type: 'checkbox', checked: addModelForm.value.vision, onChange: (e) => { addModelForm.value.vision = e.target.checked; } }), '支持视觉']),
                      h('label', { class: 'row', style: { gap: '6px', cursor: 'pointer' } }, [h('input', { type: 'checkbox', checked: addModelForm.value.reasoning, onChange: (e) => { addModelForm.value.reasoning = e.target.checked; } }), '支持推理']),
                    ]),
                  ]),
                  h('div', { class: 'cph-st-modal-foot' }, [
                    h('span', null, ''),
                    h('div', { class: 'row', style: { gap: '8px' } }, [
                      h('button', { type: 'button', class: 'btn sm', onClick: () => { showAddModel.value = false; } }, '取消'),
                      h('button', { type: 'button', class: 'btn primary sm', disabled: addModelBusy.value, onClick: saveNewModel }, addModelBusy.value ? '保存中...' : '添加模型'),
                    ]),
                  ]),
                ]),
              ])
            : null,

          renderPublishModal(R, { open: pubOpen, busy: pubBusy, search: pubSearch, mode: pubMode, selected: pubSelected, models, routedSet, title: 'OpenCode 代理池', onSubmit: submitPublish }),
          renderSnippetsModal(R, {
            open: snipOpen,
            tab: snipTab,
            scope: snipScope,
            channelId: 'opencode',
            title: 'OpenCode 代理池客户端接入指南',
            subtitle: '兼容 OpenCode CLI、Claude Code、Codex 与所有 OpenAI / Anthropic / Gemini SDK',
            tabs: [
              { id: 'opencode-cli', label: 'OpenCode CLI' },
              { id: 'claude-code', label: 'Claude Code' },
              { id: 'codex', label: 'Codex CLI' },
              { id: 'openai-curl', label: 'OpenAI cURL' },
              { id: 'anthropic-curl', label: 'Anthropic cURL' },
              { id: 'python', label: 'Python SDK' },
            ],
            getCode: getSnippet,
            onNotify: (m, lv) => emit('notify', m, lv),
          }),
          credModalMode.value && globalThis.__CPH_PRO__?.AccountCredentialModal
            ? h(globalThis.__CPH_PRO__.AccountCredentialModal, {
                mode: credModalMode.value,
                channelId: 'opencode',
                channelName: props.channelMeta?.name || 'OpenCode',
                account: credModalAccount.value,
                proxies: proxies.value,
                onClose: () => { credModalMode.value = ''; credModalAccount.value = null; },
                onImported: () => { loadAll(true); emit('refresh-sidebar'); },
                onNotify: (m, lv) => emit('notify', m, lv),
              })
            : null,
        ]);
      };
    },
  });
}

/* ============================================================================
 * 2. ModelScope Studio (modelscope-cn / modelscope-intl)
 *    Violet AI Model Gallery · Dual ms- SDK / Cookie Pool · 38+ Models & Async Image
 * ============================================================================ */
export function create_ModelScopePodView() {
  const R = getRuntime();
  const { defineComponent, ref, computed, watch, onMounted, createVNode: h, normalizeClass: wt } = R.vue;
  const api = R.apiFetch;
  const Icon = R.Icon;
  const copyText = R.copyToClipboard;
  const fmtNum = R.formatNumber || ((v) => String(v ?? '—'));
  const fmtTok = R.formatTokens || ((v) => String(v || 0));

  const VALID_TABS = ['accounts', 'login', 'models', 'activities', 'reports', 'logs'];

  function classifyModelScopeModel(m) {
    const id = String(m.modelId || '').toLowerCase();
    const c = m.capabilities || {};
    if (c.video || c.videoGeneration || /wan2\.[12]|cogvideo|video-gen|t2v|i2v/.test(id)) return 'video';
    if (c.image || c.imageGeneration || c.imageEditing || /image|flux|kontext|sdxl|kolors|cogview/.test(id)) return 'image';
    if (c.vision || /-vl\b|internvl|qvq|vision|multimodal|omni/.test(id)) return 'vision';
    if (c.reasoning || /r1\b|qwq|thinking|reasoner|deepseek-r/.test(id)) return 'reasoning';
    return 'chat';
  }
  function getProvider(modelId) {
    const idx = String(modelId || '').indexOf('/');
    return idx > 0 ? String(modelId).slice(0, idx) : 'ModelScope';
  }

  return defineComponent({
    __name: 'ModelScopeStudioView',
    props: { channelMeta: {}, initialConfig: {}, initialTab: {} },
    emits: ['notify', 'refresh-sidebar', 'open-global-proxies', 'open-global-import', 'open-global-settings', 'open-router', 'tab-change', 'back'],
    setup(props, { emit }) {
      const comps = R.components || {};
      const cid = computed(() => props.channelMeta?.id || 'modelscope-cn');
      const isIntl = computed(() => cid.value === 'modelscope-intl');
      const activeTab = ref(VALID_TABS.includes(props.initialTab) ? props.initialTab : 'accounts');
      if (props.initialTab && !VALID_TABS.includes(props.initialTab)) {
        emit('tab-change', 'accounts');
      }
      watch(() => props.initialTab, (v) => {
        if (VALID_TABS.includes(v)) {
          if (activeTab.value !== v) activeTab.value = v;
        } else if (v) {
          activeTab.value = 'accounts';
          emit('tab-change', 'accounts');
        }
      });
      function setTab(t) { activeTab.value = t; emit('tab-change', t); }

      const loading = ref(true);
      const config = ref({ ...(props.initialConfig || {}) });
      const accounts = ref([]);
      const proxies = ref([]);
      const models = ref([]);
      const rtSummary = ref({ summary: { todayRequests: 0, todayOk: 0, todaySuccessRate: 1, todayTokens: 0, avgLatencyMs: null }, accountStats: {}, linkedGlobalRoutes: [] });

      const busyMap = ref({});
      const setBusy = (k, v) => { busyMap.value = { ...busyMap.value, [k]: v }; };
      const isBusy = (k) => Boolean(busyMap.value[k]);
      const showPolicy = ref(false);
      const copiedKey = ref('');

      // Batch import / Add modal
      const importOpen = ref(false);
      const importBusy = ref(false);
      const importForm = ref({ accessToken: '', accountName: '', proxyMode: 'auto', proxyId: '' });
      const credModalMode = ref('');
      const credModalAccount = ref(null);
      const nextProxyHint = ref(null);
      function fmtAutoProxyOpt(hint, prefix = '首号') {
        if (globalThis.__CPH_PRO__?.formatAutoProxyLabel) return globalThis.__CPH_PRO__.formatAutoProxyLabel(hint, prefix);
        if (!hint) return '自动轮询代理（本反代独立轮询）';
        if (hint.capReached) return `自动轮询代理（已满 ${hint.maxAccountsPerProxy}/${hint.maxAccountsPerProxy}）`;
        const px = hint.nextProxy || (hint.label ? hint : null);
        if (!px) return '自动轮询代理（本反代独立轮询）';
        const cap = hint.maxAccountsPerProxy ? ` (${hint.proxyBoundInChannel ?? 0}/${hint.maxAccountsPerProxy})` : '';
        return `自动轮询代理 · ${px.label}${cap}`;
      }
      async function loadNextProxyHint() {
        try {
          const res = await api(`/api/proxies/next?channelId=${encodeURIComponent(cid.value)}`);
          nextProxyHint.value = res || null;
        } catch {
          nextProxyHint.value = null;
        }
      }
      function openImportModal() {
        const hasPx = Array.isArray(proxies.value) && proxies.value.length > 0;
        importForm.value = { accessToken: '', accountName: '', proxyMode: hasPx ? 'auto' : 'direct', proxyId: '' };
        if (hasPx) void loadNextProxyHint();
        importOpen.value = true;
      }

      // Model gallery filters + inline playground
      const modCat = ref('all');
      const modOrg = ref('all');
      const modSearch = ref('');
      const playgroundOpen = ref(false);
      const playgroundModelId = ref('');

      // Publish & Snippets
      const pubOpen = ref(false);
      const pubBusy = ref(false);
      const pubSearch = ref('');
      const pubMode = ref('create-or-append');
      const pubSelected = ref(new Set());
      const snipOpen = ref(false);
      const snipTab = ref('openai');
      const snipScope = ref('pod');

      const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3065';
      const routedSet = computed(() => buildRoutedModelSet(rtSummary.value.linkedGlobalRoutes));
      const totalQuota = computed(() => {
        const vals = accounts.value.filter((a) => typeof a.remainCredits === 'number' && Number.isFinite(a.remainCredits));
        return vals.length ? Math.round(vals.reduce((s, a) => s + Number(a.remainCredits || 0), 0) * 100) / 100 : null;
      });
      const catCounts = computed(() => {
        const cnt = { all: models.value.length, chat: 0, reasoning: 0, vision: 0, image: 0, video: 0 };
        for (const m of models.value) cnt[classifyModelScopeModel(m)]++;
        return cnt;
      });
      const orgList = computed(() => {
        const map = new Map();
        for (const m of models.value) {
          const p = getProvider(m.modelId);
          map.set(p, (map.get(p) || 0) + 1);
        }
        return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
      });
      const filteredModels = computed(() => {
        const q = modSearch.value.trim().toLowerCase();
        return models.value.filter((m) => {
          if (modCat.value !== 'all' && classifyModelScopeModel(m) !== modCat.value) return false;
          if (modOrg.value !== 'all' && getProvider(m.modelId) !== modOrg.value) return false;
          if (q && !String(m.modelId || '').toLowerCase().includes(q) && !String(m.displayName || '').toLowerCase().includes(q)) return false;
          return true;
        });
      });
      const selectedPlaygroundModel = computed(() => models.value.find((m) => m.modelId === playgroundModelId.value) || models.value[0] || null);

      async function loadAll(silent = false) {
        if (!silent) loading.value = true;
        try {
          const [accRes, pxRes, modRes, chRes, rtRes] = await Promise.all([
            api(`/api/channels/${cid.value}/accounts`),
            api('/api/proxies'),
            api(`/api/channels/${cid.value}/models`),
            api(`/api/channels/${cid.value}`),
            api(`/api/channels/${cid.value}/runtime-summary`).catch(() => null),
          ]);
          accounts.value = accRes.accounts || [];
          proxies.value = pxRes.proxies || [];
          models.value = modRes.models || [];
          config.value = chRes.config || config.value;
          if (rtRes) rtSummary.value = rtRes;
          if (!playgroundModelId.value && models.value.length > 0) {
            playgroundModelId.value = (models.value.find((m) => m.enabled) || models.value[0]).modelId;
          }
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', err.message || '加载 ModelScope 数据失败');
        } finally {
          loading.value = false;
        }
      }

      async function copyEndpoint(kind) {
        const url = kind === 'pod' ? `${origin}/${cid.value}/v1` : `${origin}/v1`;
        const ok = await copyText(url);
        emit('notify', ok ? `已复制 ${url}` : '复制失败');
        if (ok) { copiedKey.value = kind; setTimeout(() => { if (copiedKey.value === kind) copiedKey.value = ''; }, 1800); }
      }

      async function runActivity(actId, accountId = '') {
        const bk = `act:${actId}:${accountId || 'all'}`;
        setBusy(bk, true);
        try {
          const res = await api(`/api/channels/${cid.value}/activities/${actId}/run`, {
            method: 'POST',
            body: JSON.stringify(accountId ? { accountId } : {}),
            timeoutMs: 90000,
          });
          const list = res.results || (res.result ? [res.result] : []);
          const okN = list.filter((r) => r.success).length;
          emit('notify', list.length === 1 ? (list[0].message || (okN ? '执行成功' : '执行失败')) : `批量完成：成功 ${okN}/${list.length}`, okN > 0 ? 'success' : 'error');
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message || '操作失败');
        } finally {
          setBusy(bk, false);
        }
      }

      async function syncModels() {
        setBusy('syncModels', true);
        try {
          const res = await api(`/api/channels/${cid.value}/models/sync`, { method: 'POST', body: '{}' });
          emit('notify', `ModelScope 模型库已同步（共 ${res.models?.length ?? res.fetchedCount ?? 0} 个模型）`);
          await loadAll(true);
        } catch (err) {
          emit('notify', `同步模型失败：${err.message}`);
        } finally {
          setBusy('syncModels', false);
        }
      }

      async function submitImport() {
        if (!importForm.value.accessToken.trim() || importBusy.value) return;
        importBusy.value = true;
        try {
          const f = importForm.value;
          const res = await api(`/api/channels/${cid.value}/login/start`, {
            method: 'POST',
            body: JSON.stringify({
              mode: 'token',
              accessToken: f.accessToken.trim(),
              accountName: f.accountName.trim() || undefined,
              proxyMode: f.proxyMode === 'auto' ? 'auto' : (f.proxyMode === 'bound' && f.proxyId ? 'bound' : 'direct'),
              proxyId: f.proxyMode === 'bound' && f.proxyId ? f.proxyId : null,
            }),
            timeoutMs: 90000,
          });
          const count = Array.isArray(res.accounts) ? res.accounts.length : (res.account ? 1 : 0);
          emit('notify', res.message || `探活入库成功（共 ${count} 个令牌）`);
          importOpen.value = false;
          importForm.value.accessToken = '';
          importForm.value.accountName = '';
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message || '导入失败');
        } finally {
          importBusy.value = false;
        }
      }

      async function changeProxy(acc, val, selEl = null) {
        try {
          const proxyMode = val === '__direct__' ? 'direct' : 'bound';
          await api(`/api/channels/${cid.value}/accounts/${acc.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ proxyMode, proxyId: proxyMode === 'bound' ? val : null }),
          });
          emit('notify', `已更新 ${acc.name} 出口代理`);
          await loadAll(true);
        } catch (err) {
          if (selEl) selEl.value = acc.proxyMode === 'bound' && acc.proxyId ? acc.proxyId : '__direct__';
          emit('notify', err.message, 'error');
        }
      }

      async function toggleAccount(acc) {
        try {
          await api(`/api/channels/${cid.value}/accounts/${acc.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !acc.enabled }) });
          await loadAll(true);
        } catch (err) { emit('notify', err.message); }
      }

      async function deleteAccount(acc) {
        if (!window.confirm(`确定删除令牌「${acc.name}」吗？`)) return;
        try {
          await api(`/api/channels/${cid.value}/accounts/${acc.id}`, { method: 'DELETE' });
          emit('notify', `已删除 ${acc.name}`);
          await loadAll(true);
        } catch (err) { emit('notify', err.message); }
      }

      async function toggleAutoCheckin() {
        try {
          const next = !config.value.autoCheckinEnabled;
          const res = await api(`/api/channels/${cid.value}/config`, {
            method: 'PATCH',
            body: JSON.stringify({ autoCheckinEnabled: next }),
          });
          config.value = res.config || { ...config.value, autoCheckinEnabled: next };
          emit('notify', next ? '已开启每日魔粒自动签到' : '已关闭自动签到');
          emit('refresh-sidebar');
        } catch (err) { emit('notify', err.message); }
      }

      async function toggleModel(m) {
        setBusy(`mod:${m.modelId}`, true);
        try {
          await api(`/api/channels/${cid.value}/models`, { method: 'POST', body: JSON.stringify({ modelId: m.modelId, enabled: !m.enabled }) });
          await loadAll(true);
        } catch (err) { emit('notify', err.message); }
        finally { setBusy(`mod:${m.modelId}`, false); }
      }

      async function batchToggleModels(enabled) {
        const ids = filteredModels.value.map((m) => m.modelId);
        if (!ids.length) return;
        try {
          await api(`/api/channels/${cid.value}/models/batch-toggle`, { method: 'POST', body: JSON.stringify({ enabled, modelIds: ids }) });
          emit('notify', `已${enabled ? '启用' : '停用'} ${ids.length} 个模型`);
          await loadAll(true);
        } catch (err) { emit('notify', err.message); }
      }

      function openPublish(presetId = '') {
        pubSearch.value = '';
        const init = new Set();
        if (presetId) init.add(presetId);
        else {
          for (const m of filteredModels.value.slice(0, 25)) if (m.enabled) init.add(m.modelId);
        }
        pubSelected.value = init;
        pubOpen.value = true;
      }

      async function submitPublish() {
        const picked = Array.from(pubSelected.value);
        if (!picked.length || pubBusy.value) return;
        pubBusy.value = true;
        try {
          const res = await api(`/api/channels/${cid.value}/publish-to-router`, {
            method: 'POST',
            body: JSON.stringify({ models: picked, mode: pubMode.value }),
          });
          emit('notify', `已发布到 /v1 全局路由：新建 ${res.createdCount} · 追加 ${res.appendedCount} · 跳过 ${res.skippedCount}`);
          pubOpen.value = false;
          await loadAll(true);
        } catch (err) { emit('notify', `发布失败：${err.message}`); }
        finally { pubBusy.value = false; }
      }

      function getSnippet(tabId, scope) {
        const ep = scope === 'pod' ? `${origin}/${cid.value}/v1` : `${origin}/v1`;
        const chatMod = models.value.find((m) => m.enabled && classifyModelScopeModel(m) !== 'image')?.modelId || 'Qwen/Qwen3.5-397B-A17B';
        const imgMod = models.value.find((m) => m.enabled && classifyModelScopeModel(m) === 'image')?.modelId || 'Qwen/Qwen-Image-Edit';
        if (tabId === 'image') {
          return `curl -X POST "${ep}/images/generations" \\\n  -H "Authorization: Bearer <你的网关 API Key>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${imgMod}","prompt":"赛博朋克风格的中国古风书房，电影光效","size":"1024x1024"}'`;
        }
        if (tabId === 'python') {
          return `from openai import OpenAI\n\nclient = OpenAI(base_url="${ep}", api_key="<你的网关 API Key>")\nresp = client.chat.completions.create(\n    model="${chatMod}",\n    messages=[{"role": "user", "content": "你好，介绍一下 ModelScope"}],\n)\nprint(resp.choices[0].message.content)`;
        }
        return `curl -X POST "${ep}/chat/completions" \\\n  -H "Authorization: Bearer <你的网关 API Key>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${chatMod}","stream":true,"messages":[{"role":"user","content":"你好"}]}'`;
      }

      onMounted(() => { loadAll(); });

      return () => {
        const sum = rtSummary.value.summary || {};
        const accStats = rtSummary.value.accountStats || {};
        const linkedCount = (rtSummary.value.linkedGlobalRoutes || []).length;
        const PolicyPanel = globalThis.__CPH_PRO__ && globalThis.__CPH_PRO__.ChannelPolicyPanel;
        const ActPro = globalThis.__CPH_PRO__ && globalThis.__CPH_PRO__.ActivitiesTabPro;

        return h('div', { class: 'cph-st-root cph-st-ms' }, [
          /* ── Violet ModelScope Studio Header ── */
          h('header', { class: 'cph-st-hero cph-st-hero-ms' }, [
            h('div', { class: 'cph-st-hero-inner' }, [
              h('div', { class: 'cph-st-hero-top' }, [
                h('div', { class: 'cph-st-ident' }, [
                  h('button', { type: 'button', class: 'cph-st-back', title: '返回反代专区', onClick: () => emit('back') }, [h(Icon, { name: 'arrow-left', size: 14 })]),
                  h('div', { class: 'cph-st-emblem cph-st-emblem-ms' }, 'MS'),
                  h('div', { style: { 'min-width': '0', flex: '1' } }, [
                    h('div', { class: 'cph-st-title-row' }, [
                      h('h1', { class: 'cph-st-title' }, isIntl.value ? 'ModelScope 国际魔搭 Studio' : 'ModelScope 国内魔搭 Studio'),
                      h('span', { class: 'cph-st-chip mono' }, isIntl.value ? 'modelscope.ai' : 'modelscope.cn'),
                      totalQuota.value != null ? h('span', { class: 'cph-st-chip emerald tabular' }, `总余量 ${fmtNum(totalQuota.value)}`) : null,
                      h('button', { type: 'button', class: wt(['cph-st-chip clickable', linkedCount > 0 ? 'emerald' : 'amber']), onClick: () => emit('open-router') }, `/v1 路由 ${linkedCount} 条 →`),
                    ]),
                    h('p', { class: 'cph-st-subtitle', title: '开源大模型与异步生图推理画廊：支持 ms- SDK 推理令牌多行批量探活与 m_session_id 网页魔粒签到双模式' }, '开源大模型与异步生图推理画廊：支持 ms- SDK 推理令牌多行批量探活与 m_session_id 网页魔粒签到双模式'),
                  ]),
                ]),
                h('div', { class: 'cph-st-actions' }, [
                  h('button', { type: 'button', class: wt(['cph-st-ep-btn mono', { copied: copiedKey.value === 'pod' }]), onClick: () => copyEndpoint('pod') }, [
                    h('span', { class: 'k' }, '入口'), h('span', null, `/${cid.value}/v1`), h(Icon, { name: copiedKey.value === 'pod' ? 'check' : 'copy', size: 12 }),
                  ]),
                  h('button', { type: 'button', class: 'cph-st-btn primary', onClick: () => setTab('login') }, [h(Icon, { name: 'globe', size: 13 }), ' 云端浏览器登录']),
                  h('button', { type: 'button', class: 'cph-st-btn', onClick: openImportModal }, [h(Icon, { name: 'upload', size: 13 }), ' 批量导入令牌']),
                  h('button', { type: 'button', class: 'cph-st-btn', disabled: isBusy('act:checkin:all') || accounts.value.length === 0, onClick: () => runActivity('checkin') }, [h(Icon, { name: 'gift', size: 13 }), isBusy('act:checkin:all') ? ' 签到中' : ' 魔粒签到']),
                  h('button', { type: 'button', class: 'cph-st-btn', disabled: isBusy('act:probe_balance:all') || accounts.value.length === 0, onClick: () => runActivity('probe_balance') }, [h(Icon, { name: 'refresh', size: 13 }), ' 刷新余量']),
                  h('button', { type: 'button', class: 'cph-st-btn', onClick: () => openPublish('') }, [h(Icon, { name: 'route', size: 13 }), ' 发布 /v1']),
                  h('button', { type: 'button', class: 'cph-st-btn', onClick: () => { snipOpen.value = true; } }, [h(Icon, { name: 'code', size: 13 }), ' SDK 接入']),
                ]),
              ]),
              h('nav', { class: 'cph-st-tabs' }, [
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'accounts' }]), onClick: () => setTab('accounts') }, [
                  h(Icon, { name: 'key', size: 14 }), h('span', null, '令牌池与额度'), h('span', { class: 'cph-st-tab-cnt' }, String(accounts.value.length)),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'login' }]), onClick: () => setTab('login') }, [
                  h(Icon, { name: 'globe', size: 14 }), h('span', null, '云端浏览器登录'),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'models' }]), onClick: () => setTab('models') }, [
                  h(Icon, { name: 'cpu', size: 14 }), h('span', null, '模型画廊与生图实测'), h('span', { class: 'cph-st-tab-cnt' }, String(models.value.length)),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'activities' }]), onClick: () => setTab('activities') }, [
                  h(Icon, { name: 'gift', size: 14 }), h('span', null, '魔粒签到计划'),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'reports' }]), onClick: () => setTab('reports') }, [
                  h(Icon, { name: 'chart', size: 14 }), h('span', null, '流量报表'),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'logs' }]), onClick: () => setTab('logs') }, [
                  h(Icon, { name: 'log', size: 14 }), h('span', null, '运行日志'),
                ]),
              ]),
            ]),
          ]),

          /* ── Body ── */
          h('div', { class: 'workspace-body cph-st-body' }, [
            loading.value && accounts.value.length === 0
              ? h('div', { class: 'panel cph-st-loading' }, [h('span', { class: 'cph-spinner' }), h('span', { class: 'text-muted' }, '正在加载 ModelScope Studio…')])
              : activeTab.value === 'login'
                ? (comps.AccountsTab ? h(comps.AccountsTab, {
                    channelMeta: props.channelMeta,
                    accounts: accounts.value,
                    proxies: proxies.value,
                    onRefresh: () => { loadAll(true); emit('refresh-sidebar'); },
                    onNotify: (m, lv) => emit('notify', m, lv),
                    onOpenGlobalProxies: () => emit('open-global-proxies'),
                  }) : null)
              : activeTab.value === 'accounts'
                ? h('div', { class: 'cph-st-stack' }, [
                    /* Dual-Auth + Quota Summary Strip */
                    h('div', { class: 'cph-st-bento-2' }, [
                      h('section', { class: 'cph-st-card' }, [
                        h('div', { class: 'cph-st-card-head' }, [
                          h('div', null, [
                            h('div', { class: 'cph-st-card-title' }, '双凭据接入说明与自动签到'),
                            h('div', { class: 'cph-st-card-sub' }, 'ms- SDK 令牌侧重每日免费推理额度；m_session_id Cookie 额外支持每日魔粒签到'),
                          ]),
                          h('button', { type: 'button', class: wt(['btn sm', config.value.autoCheckinEnabled ? 'success' : '']), onClick: toggleAutoCheckin }, config.value.autoCheckinEnabled ? `✓ 自动签到 ${fmtCronShort(config.value.checkinCron || '25 9 * * *')}` : '开启自动签到'),
                        ]),
                        h('div', { class: 'cph-st-stat-row' }, [
                          h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '活跃令牌'), h('strong', { class: 'v tabular' }, `${accounts.value.filter((a) => a.enabled).length} / ${accounts.value.length}`)]),
                          h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '对话 / 推理模型'), h('strong', { class: 'v tabular text-accent' }, String(catCounts.value.chat + catCounts.value.reasoning))]),
                          h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '视觉 / 生图模型'), h('strong', { class: 'v tabular', style: { color: '#7c3aed' } }, `${catCounts.value.vision} / ${catCounts.value.image}`)]),
                          h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '今日调用 / Token'), h('strong', { class: 'v tabular' }, `${sum.todayRequests || 0} · ${fmtTok(sum.todayTokens)}`)]),
                        ]),
                      ]),
                      h('section', { class: 'cph-st-card' }, [
                        h('div', { class: 'cph-st-card-head' }, [
                          h('div', null, [
                            h('div', { class: 'cph-st-card-title' }, '开源模型生态分布'),
                            h('div', { class: 'cph-st-card-sub' }, `当前已同步 ${models.value.length} 个模型，点击组织直达筛选画廊`),
                          ]),
                          h('button', { type: 'button', class: 'btn sm', disabled: isBusy('syncModels'), onClick: syncModels }, [h(Icon, { name: 'refresh', size: 12 }), isBusy('syncModels') ? ' 同步中' : ' 同步模型库']),
                        ]),
                        h('div', { class: 'cph-st-org-chips' }, orgList.value.slice(0, 10).map(([org, cnt]) => h('button', {
                          key: org,
                          type: 'button',
                          class: 'cph-st-org-chip',
                          onClick: () => { modOrg.value = org; modCat.value = 'all'; setTab('models'); },
                        }, [h('span', null, org), h('strong', { class: 'tabular' }, String(cnt))]))),
                      ]),
                    ]),

                    h('div', { class: 'cph-st-section-bar' }, [
                      h('h2', { class: 'cph-st-section-title' }, `已接入推理令牌 (${accounts.value.length})`),
                      h('div', { class: 'row', style: { gap: '6px' } }, [
                        PolicyPanel ? h('button', { type: 'button', class: 'btn sm', onClick: () => { showPolicy.value = !showPolicy.value; } }, showPolicy.value ? '收起调度策略 ▴' : '调度策略 ▾') : null,
                        h('button', { type: 'button', class: 'btn sm', onClick: () => { credModalAccount.value = null; credModalMode.value = 'import'; } }, [h(Icon, { name: 'upload', size: 12 }), ' 导入凭证']),
                        h('button', { type: 'button', class: 'btn primary sm', onClick: openImportModal }, [h(Icon, { name: 'plus', size: 12 }), ' 导入令牌 / Cookie']),
                      ]),
                    ]),

                    showPolicy.value && PolicyPanel
                      ? h(PolicyPanel, { channelId: cid.value, config: config.value, onUpdated: (c) => { config.value = c; emit('refresh-sidebar'); }, onNotify: (m, lv) => emit('notify', m, lv) })
                      : null,

                    accounts.value.length === 0
                      ? h('div', { class: 'panel cph-st-empty-card' }, [
                          h('div', { class: 'empty-title' }, `尚未接入 ${isIntl.value ? 'modelscope.ai' : 'modelscope.cn'} 令牌`),
                          h('div', { class: 'empty-desc' }, '支持粘贴单条或多行 ms- SDK 推理令牌 / m_session_id Cookie，自动轮询分配代理探活入库。'),
                          h('button', { type: 'button', class: 'btn primary sm', style: { 'margin-top': '10px' }, onClick: openImportModal }, '立即导入令牌'),
                        ])
                      : h('div', { class: 'cph-st-node-grid' }, accounts.value.map((acc) => {
                          const st = accStats[acc.id] || {};
                          const cs = acc.credentialsSummary || {};
                          const authType = String(cs.authType || '').toLowerCase();
                          const isCookie = authType.includes('cookie') || authType.includes('session');
                          const remain = typeof acc.remainCredits === 'number' ? acc.remainCredits : null;
                          return h('article', { key: acc.id, class: wt(['cph-st-node-card mode-ms', { disabled: !acc.enabled }]) }, [
                            h('div', { class: 'cph-st-node-head' }, [
                              h('div', { style: { 'min-width': '0', flex: '1' } }, [
                                h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                                  h('span', { class: wt(['cph-st-mode-tag', isCookie ? 'amber' : 'violet']) }, isCookie ? '🍪 Cookie 会话' : '🔑 ms- SDK 令牌'),
                                  h('span', { class: wt(['pill', acc.enabled ? 'green' : '']) }, acc.enabled ? '启用' : '停用'),
                                ]),
                                h('h3', { class: 'cph-st-node-name' }, acc.name),
                              ]),
                              h('div', { class: 'cph-st-quota-pill tabular' }, [
                                h('span', { class: 'k' }, '剩余额度'),
                                h('strong', { class: remain != null && remain <= 0 ? 'text-rose' : 'text-emerald' }, remain != null ? fmtNum(remain) : '待探测'),
                              ]),
                            ]),
                            h('div', { class: 'cph-st-node-meta' }, [
                              h('div', { class: 'cph-st-kv' }, [
                                h('span', { class: 'k' }, '出口代理'),
                                h('select', {
                                  class: 'input cph-st-inline-sel',
                                  value: acc.proxyMode === 'bound' && acc.proxyId ? acc.proxyId : '__direct__',
                                  onChange: (e) => changeProxy(acc, e.target.value, e.target),
                                }, [
                                  h('option', { value: '__direct__' }, '服务端直连'),
                                  ...proxies.value.map((p) => h('option', { key: p.id, value: p.id }, `${p.label || p.host} (${p.protocol})`)),
                                ]),
                              ]),
                            ]),
                            h('div', { class: 'cph-st-node-stats tabular' }, [
                              h('span', null, `今日 ${st.todayRequests || 0} 次`),
                              h('span', { class: 'sep' }, '·'),
                              h('span', { class: 'text-emerald' }, `成功 ${fmtPct(st.todaySuccessRate ?? 1)}`),
                              h('span', { class: 'sep' }, '·'),
                              h('span', null, st.avgLatencyMs ? `${st.avgLatencyMs}ms` : '暂无延迟'),
                              h('span', { class: 'sep' }, '·'),
                              h('span', null, `并发 ${st.inFlight || 0}/${acc.maxConcurrency || 2}`),
                            ]),
                            acc.lastError ? h('div', { class: 'cph-st-err-bar', title: acc.lastError }, `最近异常：${acc.lastError}`) : null,
                            h('div', { class: 'cph-st-node-foot' }, [
                              h('div', { class: 'row', style: { gap: '5px' } }, [
                                h('button', { type: 'button', class: 'btn sm', disabled: isBusy(`act:probe_balance:${acc.id}`), onClick: () => runActivity('probe_balance', acc.id) }, [h(Icon, { name: 'refresh', size: 12 }), ' 查余量']),
                                h('button', { type: 'button', class: 'btn sm', disabled: isBusy(`act:checkin:${acc.id}`), onClick: () => runActivity('checkin', acc.id) }, [h(Icon, { name: 'gift', size: 12 }), ' 签到']),
                              ]),
                              h('div', { class: 'row', style: { gap: '4px' } }, [
                                h('button', { type: 'button', class: 'btn ghost sm', title: '单独导出该账号凭证', onClick: () => { credModalAccount.value = acc; credModalMode.value = 'export'; } }, '导出'),
                                h('button', { type: 'button', class: 'btn ghost sm', onClick: () => toggleAccount(acc) }, acc.enabled ? '停用' : '启用'),
                                h('button', { type: 'button', class: 'btn sm danger', title: '删除', onClick: () => deleteAccount(acc) }, [h(Icon, { name: 'trash', size: 12 }), ' 删除']),
                              ]),
                            ]),
                          ]);
                        })),
                  ])
                : activeTab.value === 'models'
                  ? h('div', { class: 'cph-st-stack' }, [
                      h('div', { class: 'cph-st-toolbar' }, [
                        h('div', { class: 'cph-seg-sm' }, [
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modCat.value === 'all' }]), onClick: () => { modCat.value = 'all'; } }, `全部 (${catCounts.value.all})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modCat.value === 'chat' }]), onClick: () => { modCat.value = 'chat'; } }, `对话 (${catCounts.value.chat})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modCat.value === 'reasoning' }]), onClick: () => { modCat.value = 'reasoning'; } }, `推理 (${catCounts.value.reasoning})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modCat.value === 'vision' }]), onClick: () => { modCat.value = 'vision'; } }, `视觉 (${catCounts.value.vision})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modCat.value === 'image' }]), onClick: () => { modCat.value = 'image'; } }, `生图/编辑 (${catCounts.value.image})`),
                          catCounts.value.video > 0 ? h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modCat.value === 'video' }]), onClick: () => { modCat.value = 'video'; } }, `生视频 (${catCounts.value.video})`) : null,
                        ]),
                        h('div', { class: 'row', style: { gap: '6px', flex: '1', 'justify-content': 'flex-end', 'flex-wrap': 'wrap' } }, [
                          h('select', { class: 'input', style: { width: '140px', height: '32px' }, value: modOrg.value, onChange: (e) => { modOrg.value = e.target.value; } }, [
                            h('option', { value: 'all' }, '全部开源组织'),
                            ...orgList.value.map(([org, cnt]) => h('option', { key: org, value: org }, `${org} (${cnt})`)),
                          ]),
                          h('div', { class: 'search-box', style: { width: '185px' } }, [
                            h(Icon, { name: 'search', size: 13, class: 'search-icon' }),
                            h('input', { class: 'input', placeholder: '筛选模型...', value: modSearch.value, onInput: (e) => { modSearch.value = e.target.value; } }),
                          ]),
                          h('button', { type: 'button', class: 'btn sm', onClick: () => batchToggleModels(true) }, '全开'),
                          h('button', { type: 'button', class: 'btn sm', disabled: isBusy('syncModels'), onClick: syncModels }, [h(Icon, { name: 'refresh', size: 12 }), ' 同步']),
                          h('button', { type: 'button', class: 'btn primary sm', onClick: () => { playgroundOpen.value = !playgroundOpen.value; } }, [h(Icon, { name: 'play', size: 12 }), playgroundOpen.value ? ' 收起实测台' : ' 对话/生图实测']),
                        ]),
                      ]),
                      playgroundOpen.value && comps.ModelPlayground
                        ? h('div', { class: 'cph-st-pg-wrap' }, [
                            h(comps.ModelPlayground, {
                              modelId: playgroundModelId.value,
                              selectedModel: selectedPlaygroundModel.value,
                              channelId: cid.value,
                              accounts: accounts.value,
                              modelOptions: models.value,
                              'onUpdate:modelId': (id) => { playgroundModelId.value = id; },
                              onTested: () => loadAll(true),
                            }),
                          ])
                        : null,
                      h('div', { class: 'cph-st-model-grid' }, filteredModels.value.map((m) => {
                        const cat = classifyModelScopeModel(m);
                        const org = getProvider(m.modelId);
                        const shortName = String(m.modelId).includes('/') ? String(m.modelId).split('/').slice(1).join('/') : m.modelId;
                        const isRouted = routedSet.value.has(String(m.modelId).toLowerCase());
                        return h('div', { key: m.modelId, class: wt(['cph-st-model-card', { off: !m.enabled }]) }, [
                          h('div', { class: 'cph-st-model-top' }, [
                            h('div', { style: { 'min-width': '0', flex: '1' } }, [
                              h('div', { class: 'row', style: { gap: '5px', 'margin-bottom': '4px' } }, [
                                h('span', { class: 'pill purple', style: { 'font-size': '10px' } }, org),
                                cat === 'image' ? h('span', { class: 'pill amber', style: { 'font-size': '10px' } }, '🎨 异步图像') : null,
                                cat === 'vision' ? h('span', { class: 'pill blue', style: { 'font-size': '10px' } }, '👁 多模态视觉') : null,
                                cat === 'reasoning' ? h('span', { class: 'pill green', style: { 'font-size': '10px' } }, '🧠 深度推理') : null,
                                isRouted ? h('span', { class: 'pill green', style: { 'font-size': '10px' } }, '/v1') : null,
                              ]),
                              h('button', {
                                type: 'button',
                                class: 'cph-st-model-id mono',
                                title: `点击复制 ${m.modelId}`,
                                onClick: async () => { const ok = await copyText(m.modelId); emit('notify', ok ? `已复制 ${m.modelId}` : '复制失败'); },
                              }, shortName),
                            ]),
                            h('label', { class: 'cph-st-switch' }, [
                              h('input', { type: 'checkbox', checked: Boolean(m.enabled), disabled: isBusy(`mod:${m.modelId}`), onChange: () => toggleModel(m) }),
                              h('span', { class: 'cph-st-slider' }),
                            ]),
                          ]),
                          h('div', { class: 'cph-st-model-foot' }, [
                            h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, (m.capabilities?.credits || '每日免费额度') + (Number(m.capabilities?.maxInputTokens) > 0 ? ` · ${Math.round(Number(m.capabilities.maxInputTokens) / 1000)}K` : '')),
                            h('div', { class: 'row', style: { gap: '4px', 'margin-left': 'auto' } }, [
                              h('button', { type: 'button', class: 'btn sm', onClick: () => { playgroundModelId.value = m.modelId; playgroundOpen.value = true; } }, [h(Icon, { name: 'play', size: 11 }), cat === 'image' ? ' 生图测' : ' 对话测']),
                              h(AddRoute, { channel: cid.value, model: m, onNotify: msg => emit('notify', msg), onRefresh: () => loadAll(true) }),
                            ]),
                          ]),
                        ]);
                      })),
                    ])
                  : activeTab.value === 'activities'
                    ? (ActPro ? h(ActPro, { channelMeta: props.channelMeta, accounts: accounts.value, config: config.value, onRefresh: () => loadAll(true), onNotify: (m, lv) => emit('notify', m, lv) }) : null)
                    : activeTab.value === 'reports'
                      ? (comps.ReportsTab ? h(comps.ReportsTab, { channelId: cid.value, onNotify: (m, lv) => emit('notify', m, lv) }) : null)
                      : (comps.LogsTab ? h(comps.LogsTab, { channelId: cid.value, onNotify: (m, lv) => emit('notify', m, lv) }) : null),
          ]),

          /* Batch Import Modal */
          importOpen.value
            ? h('div', { class: 'modal-mask', onClick: (e) => { if (e.target === e.currentTarget) importOpen.value = false; } }, [
                h('div', { class: 'modal-box cph-st-modal-lg' }, [
                  h('div', { class: 'cph-st-modal-head' }, [
                    h('div', null, [
                      h('h3', { class: 'cph-st-modal-title' }, `批量导入 ModelScope 令牌 (${isIntl.value ? '国际版' : '国内版'})`),
                      h('p', { class: 'cph-st-modal-sub' }, '每行一条 ms- SDK 推理令牌或 m_session_id Cookie，提交后自动走所选出口探活入库'),
                    ]),
                    h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { importOpen.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
                  ]),
                  h('div', { class: 'field' }, [
                    h('label', null, '令牌 / Cookie 列表（支持多行或逗号分隔）'),
                    h('textarea', {
                      class: 'input mono',
                      rows: 5,
                      value: importForm.value.accessToken,
                      onInput: (e) => { importForm.value.accessToken = e.target.value; },
                      placeholder: 'ms-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx\n或粘贴网页 m_session_id Cookie',
                    }),
                  ]),
                  h('div', { class: 'cph-st-form-grid' }, [
                    h('div', { class: 'field' }, [
                      h('label', null, '备注名前缀（可选，留空自动获取用户名）'),
                      h('input', { class: 'input', value: importForm.value.accountName, onInput: (e) => { importForm.value.accountName = e.target.value; }, placeholder: '例如：魔搭主力号' }),
                    ]),
                    h('div', { class: 'field' }, [
                      h('label', null, '绑定出口代理（多行令牌选自动轮询将依次分散至不同 IP）'),
                      h('select', {
                        class: 'input',
                        value: importForm.value.proxyMode === 'auto' ? '__auto__' : (importForm.value.proxyMode === 'bound' ? importForm.value.proxyId : '__direct__'),
                        onChange: (e) => {
                          const v = e.target.value;
                          if (v === '__auto__') { importForm.value.proxyMode = 'auto'; importForm.value.proxyId = ''; }
                          else if (v === '__direct__') { importForm.value.proxyMode = 'direct'; importForm.value.proxyId = ''; }
                          else { importForm.value.proxyMode = 'bound'; importForm.value.proxyId = v; }
                        },
                      }, [
                        proxies.value.length > 0 ? h('option', { value: '__auto__' }, fmtAutoProxyOpt(nextProxyHint.value, '首号')) : null,
                        h('option', { value: '__direct__' }, '服务端直连'),
                        ...proxies.value.map((p) => h('option', { key: p.id, value: p.id }, `${p.label || p.host} (${p.protocol}://${p.host}:${p.port})`)),
                      ]),
                    ]),
                  ]),
                  h('div', { class: 'cph-st-modal-foot' }, [
                    h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '探活通过后将自动读取 HavanaId、魔粒余额并同步模型目录'),
                    h('div', { class: 'row', style: { gap: '8px' } }, [
                      h('button', { type: 'button', class: 'btn sm', onClick: () => { importOpen.value = false; } }, '取消'),
                      h('button', { type: 'button', class: 'btn primary sm', disabled: importBusy.value || !importForm.value.accessToken.trim(), onClick: submitImport }, importBusy.value ? '探活入库中...' : '探活并入库'),
                    ]),
                  ]),
                ]),
              ])
            : null,

          renderPublishModal(R, { open: pubOpen, busy: pubBusy, search: pubSearch, mode: pubMode, selected: pubSelected, models, routedSet, title: props.channelMeta?.name || 'ModelScope', onSubmit: submitPublish }),
          renderSnippetsModal(R, {
            open: snipOpen,
            tab: snipTab,
            scope: snipScope,
            channelId: cid.value,
            title: 'ModelScope Studio 接入代码',
            subtitle: '同时支持 OpenAI 对话协议与 /images/generations 异步图像生成协议',
            tabs: [
              { id: 'openai', label: '对话 cURL' },
              { id: 'image', label: '异步生图 cURL' },
              { id: 'python', label: 'Python SDK' },
            ],
            getCode: getSnippet,
            onNotify: (m, lv) => emit('notify', m, lv),
          }),
          credModalMode.value && globalThis.__CPH_PRO__?.AccountCredentialModal
            ? h(globalThis.__CPH_PRO__.AccountCredentialModal, {
                mode: credModalMode.value,
                channelId: cid.value,
                channelName: props.channelMeta?.name || cid.value,
                account: credModalAccount.value,
                proxies: proxies.value,
                onClose: () => { credModalMode.value = ''; credModalAccount.value = null; },
                onImported: () => { loadAll(true); emit('refresh-sidebar'); },
                onNotify: (m, lv) => emit('notify', m, lv),
              })
            : null,
        ]);
      };
    },
  });
}

/* ============================================================================
 * 3. Huawei CodeArts Console (codearts)
 *    Obsidian-Crimson Cloud Engineering Console · FEFO Multi-Package Credits · 3-Mode Auth Wizard
 * ============================================================================ */
export function create_CodeArtsPodView() {
  const R = getRuntime();
  const { defineComponent, ref, computed, watch, onMounted, createVNode: h, normalizeClass: wt } = R.vue;
  const api = R.apiFetch;
  const Icon = R.Icon;
  const copyText = R.copyToClipboard;
  const fmtNum = R.formatNumber || ((v) => String(v ?? '—'));
  const fmtTok = R.formatTokens || ((v) => String(v || 0));
  const fmtExp = R.formatExpiryCountdown || (() => ({ text: '长期', urgent: false, expired: false }));

  const VALID_TABS = ['accounts', 'models', 'activities', 'reports', 'logs'];

  function parseCreditRatio(m) {
    const raw = String(m.capabilities?.creditRatio || m.capabilities?.credits || '');
    const match = raw.match(/([\d.]+)\s*x/i);
    return match ? Number(match[1]) : 1;
  }

  function previewSessionJson(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    try {
      const obj = JSON.parse(s);
      const ak = Boolean(obj.accessKey || obj.access_key || obj.access_key_id || obj.ak || obj.credential?.access);
      const sk = Boolean(obj.secretKey || obj.secret_key || obj.secret_access_key || obj.sk || obj.credential?.secret);
      const sts = Boolean(obj.securitytoken || obj.securityToken || obj.security_token || obj.credential?.securitytoken);
      const rt = Boolean(obj.refresh_token || obj.refreshToken || obj.loginContext?.refresh_token);
      const dpop = Boolean(obj.dpopPrivateKeyJwk || obj.loginContext?.dpopPrivateKeyJwk || obj.loginContext?.dpop);
      return { ok: ak && sk, ak, sk, sts, rt, dpop };
    } catch {
      return { ok: false, parseError: true };
    }
  }

  return defineComponent({
    __name: 'CodeArtsConsoleView',
    props: { channelMeta: {}, initialConfig: {}, initialTab: {} },
    emits: ['notify', 'refresh-sidebar', 'open-global-proxies', 'open-global-import', 'open-global-settings', 'open-router', 'tab-change', 'back'],
    setup(props, { emit }) {
      const comps = R.components || {};
      const activeTab = ref(VALID_TABS.includes(props.initialTab) ? props.initialTab : 'accounts');
      if (props.initialTab && !VALID_TABS.includes(props.initialTab)) {
        emit('tab-change', 'accounts');
      }
      watch(() => props.initialTab, (v) => {
        if (VALID_TABS.includes(v)) {
          if (activeTab.value !== v) activeTab.value = v;
        } else if (v) {
          activeTab.value = 'accounts';
          emit('tab-change', 'accounts');
        }
      });
      function setTab(t) { activeTab.value = t; emit('tab-change', t); }

      const loading = ref(true);
      const config = ref({ ...(props.initialConfig || {}) });
      const accounts = ref([]);
      const proxies = ref([]);
      const models = ref([]);
      const rtSummary = ref({ summary: { todayRequests: 0, todayOk: 0, todaySuccessRate: 1, todayTokens: 0, avgLatencyMs: null }, accountStats: {}, linkedGlobalRoutes: [] });

      const busyMap = ref({});
      const setBusy = (k, v) => { busyMap.value = { ...busyMap.value, [k]: v }; };
      const isBusy = (k) => Boolean(busyMap.value[k]);
      const showPolicy = ref(false);
      const copiedKey = ref('');

      // 3-Mode Credential Wizard Modal
      const wizOpen = ref(false);
      const wizMode = ref('session'); // 'oauth' | 'session' | 'aksk'
      const wizBusy = ref(false);
      const wizForm = ref({ name: '', sessionJson: '', accessKey: '', secretKey: '', securityToken: '', endpoint: '', proxyMode: 'auto', proxyId: '', maxConcurrency: 3 });
      const oauthState = ref({ loginId: '', authorizeUrl: '', callbackUrl: '', hint: '' });
      const credModalMode = ref('');
      const credModalAccount = ref(null);
      const nextProxyHint = ref(null);
      function fmtAutoProxyOpt(hint, prefix = '本次') {
        if (globalThis.__CPH_PRO__?.formatAutoProxyLabel) return globalThis.__CPH_PRO__.formatAutoProxyLabel(hint, prefix);
        if (!hint) return '自动轮询代理（本反代独立轮询）';
        if (hint.capReached) return `自动轮询代理（已满 ${hint.maxAccountsPerProxy}/${hint.maxAccountsPerProxy}）`;
        const px = hint.nextProxy || (hint.label ? hint : null);
        if (!px) return '自动轮询代理（本反代独立轮询）';
        const cap = hint.maxAccountsPerProxy ? ` (${hint.proxyBoundInChannel ?? 0}/${hint.maxAccountsPerProxy})` : '';
        return `自动轮询代理 · ${px.label}${cap}`;
      }
      async function loadNextProxyHint() {
        try {
          const res = await api('/api/proxies/next?channelId=codearts');
          nextProxyHint.value = res || null;
        } catch {
          nextProxyHint.value = null;
        }
      }
      function openWizardModal() {
        const hasPx = Array.isArray(proxies.value) && proxies.value.length > 0;
        wizForm.value = { name: '', sessionJson: '', accessKey: '', secretKey: '', securityToken: '', endpoint: '', proxyMode: hasPx ? 'auto' : 'direct', proxyId: '', maxConcurrency: 3 };
        if (hasPx) void loadNextProxyHint();
        wizOpen.value = true;
      }

      // Model Multiplier Matrix + Playground
      const modTier = ref('all'); // all | eco | balanced | flagship
      const modSearch = ref('');
      const playgroundOpen = ref(false);
      const playgroundModelId = ref('');

      // Publish & Snippets
      const pubOpen = ref(false);
      const pubBusy = ref(false);
      const pubSearch = ref('');
      const pubMode = ref('create-or-append');
      const pubSelected = ref(new Set());
      const snipOpen = ref(false);
      const snipTab = ref('openai');
      const snipScope = ref('pod');

      const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3065';
      const routedSet = computed(() => buildRoutedModelSet(rtSummary.value.linkedGlobalRoutes));
      const sessionPreview = computed(() => previewSessionJson(wizForm.value.sessionJson));

      const creditAgg = computed(() => {
        let totalRemain = 0;
        let baseRemain = 0;
        let bonusRemain = 0;
        let probed = 0;
        let nearest = null;
        for (const a of accounts.value) {
          if (typeof a.remainCredits === 'number' && Number.isFinite(a.remainCredits)) {
            totalRemain += Number(a.remainCredits);
            probed++;
          }
          if (a.nearestExpiryAt && (!nearest || a.nearestExpiryAt < nearest)) nearest = a.nearestExpiryAt;
          const pkgs = a.quotaDetail?.packages || [];
          for (const pk of pkgs) {
            if (String(pk.name || '').includes('基础')) baseRemain += Number(pk.remain || 0);
            else bonusRemain += Number(pk.remain || 0);
          }
        }
        return {
          totalRemain: Math.round(totalRemain * 100) / 100,
          baseRemain: Math.round(baseRemain * 100) / 100,
          bonusRemain: Math.round(bonusRemain * 100) / 100,
          probed,
          nearest,
        };
      });

      const sortedModels = computed(() => {
        const q = modSearch.value.trim().toLowerCase();
        return [...models.value]
          .sort((a, b) => parseCreditRatio(a) - parseCreditRatio(b))
          .filter((m) => {
            const ratio = parseCreditRatio(m);
            if (modTier.value === 'eco' && ratio > 0.25) return false;
            if (modTier.value === 'balanced' && (ratio <= 0.25 || ratio > 1.0)) return false;
            if (modTier.value === 'flagship' && ratio <= 1.0) return false;
            if (q && !String(m.modelId || '').toLowerCase().includes(q) && !String(m.displayName || '').toLowerCase().includes(q)) return false;
            return true;
          });
      });
      const selectedPlaygroundModel = computed(() => models.value.find((m) => m.modelId === playgroundModelId.value) || models.value[0] || null);

      async function loadAll(silent = false) {
        if (!silent) loading.value = true;
        try {
          const [accRes, pxRes, modRes, chRes, rtRes] = await Promise.all([
            api('/api/channels/codearts/accounts'),
            api('/api/proxies'),
            api('/api/channels/codearts/models'),
            api('/api/channels/codearts'),
            api('/api/channels/codearts/runtime-summary').catch(() => null),
          ]);
          accounts.value = accRes.accounts || [];
          proxies.value = pxRes.proxies || [];
          models.value = modRes.models || [];
          config.value = chRes.config || config.value;
          if (rtRes) rtSummary.value = rtRes;
          if (!playgroundModelId.value && models.value.length > 0) {
            playgroundModelId.value = (models.value.find((m) => m.enabled) || models.value[0]).modelId;
          }
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', err.message || '加载华为码道数据失败');
        } finally {
          loading.value = false;
        }
      }

      async function copyEndpoint(kind) {
        const url = kind === 'pod' ? `${origin}/codearts/v1` : `${origin}/v1`;
        const ok = await copyText(url);
        emit('notify', ok ? `已复制 ${url}` : '复制失败');
        if (ok) { copiedKey.value = kind; setTimeout(() => { if (copiedKey.value === kind) copiedKey.value = ''; }, 1800); }
      }

      async function runActivity(actId, accountId = '') {
        const bk = `act:${actId}:${accountId || 'all'}`;
        setBusy(bk, true);
        try {
          const res = await api(`/api/channels/codearts/activities/${actId}/run`, {
            method: 'POST',
            body: JSON.stringify(accountId ? { accountId } : {}),
            timeoutMs: 90000,
          });
          const list = res.results || (res.result ? [res.result] : []);
          const okN = list.filter((r) => r.success).length;
          emit('notify', list.length === 1 ? (list[0].message || (okN ? '执行成功' : '执行失败')) : `批量完成：成功 ${okN}/${list.length}`, okN > 0 ? 'success' : 'error');
          await loadAll(true);
        } catch (err) { emit('notify', err.message || '执行失败'); }
        finally { setBusy(bk, false); }
      }

      async function refreshToken(acc) {
        setBusy(`ref:${acc.id}`, true);
        try {
          const res = await api(`/api/channels/codearts/accounts/${acc.id}/refresh-token`, { method: 'POST', body: '{}' });
          emit('notify', res.message || `已刷新 ${acc.name} STS/DPoP 凭据`);
          await loadAll(true);
        } catch (err) { emit('notify', `续期失败：${err.message}`); }
        finally { setBusy(`ref:${acc.id}`, false); }
      }

      async function toggleAutoCheckin() {
        try {
          const next = !config.value.autoCheckinEnabled;
          const res = await api('/api/channels/codearts/config', { method: 'PATCH', body: JSON.stringify({ autoCheckinEnabled: next }) });
          config.value = res.config || { ...config.value, autoCheckinEnabled: next };
          emit('notify', next ? '已开启每日 1000 积分自动签到' : '已关闭自动签到');
          emit('refresh-sidebar');
        } catch (err) { emit('notify', err.message); }
      }

      async function startOAuth() {
        wizBusy.value = true;
        try {
          const f = wizForm.value;
          const res = await api('/api/channels/codearts/login/start', {
            method: 'POST',
            body: JSON.stringify({
              mode: 'paste_callback',
              accountName: f.name.trim() || undefined,
              proxyMode: f.proxyMode === 'auto' ? 'auto' : (f.proxyMode === 'bound' && f.proxyId ? 'bound' : 'direct'),
              proxyId: f.proxyMode === 'bound' && f.proxyId ? f.proxyId : null,
            }),
          });
          const ses = res.session || res;
          oauthState.value = {
            loginId: ses.loginId || ses.id || '',
            authorizeUrl: ses.authUrl || ses.authorizeUrl || ses.url || '',
            callbackUrl: '',
            hint: ses.hint || '请在浏览器打开授权链接完成登录，并将跳转后的 127.0.0.1 回调 URL 粘贴到下方。',
          };
        } catch (err) { emit('notify', err.message || '生成华为云 OAuth 授权链接失败'); }
        finally { wizBusy.value = false; }
      }

      async function submitOAuthCallback() {
        if (!oauthState.value.loginId || !oauthState.value.callbackUrl.trim() || wizBusy.value) return;
        wizBusy.value = true;
        try {
          await api('/api/channels/codearts/login/submit-callback', {
            method: 'POST',
            body: JSON.stringify({ loginId: oauthState.value.loginId, callbackUrl: oauthState.value.callbackUrl.trim() }),
            timeoutMs: 90000,
          });
          emit('notify', '华为云 OAuth + DPoP 凭据换证入库成功');
          wizOpen.value = false;
          oauthState.value = { loginId: '', authorizeUrl: '', callbackUrl: '', hint: '' };
          await loadAll(true);
        } catch (err) { emit('notify', err.message || '回调换证失败'); }
        finally { wizBusy.value = false; }
      }

      async function submitWizardAccount() {
        if (wizBusy.value) return;
        const f = wizForm.value;
        wizBusy.value = true;
        try {
          const creds = wizMode.value === 'session'
            ? { sessionJson: f.sessionJson.trim() }
            : {
                accessKey: f.accessKey.trim(),
                secretKey: f.secretKey.trim(),
                ...(f.securityToken.trim() ? { securityToken: f.securityToken.trim() } : {}),
                ...(f.endpoint.trim() ? { endpoint: f.endpoint.trim() } : {}),
              };
          await api('/api/channels/codearts/accounts', {
            method: 'POST',
            body: JSON.stringify({
              name: f.name.trim() || `华为码道-${Date.now().toString(36).slice(-4).toUpperCase()}`,
              proxyMode: f.proxyMode === 'auto' ? 'auto' : (f.proxyMode === 'bound' && f.proxyId ? 'bound' : 'direct'),
              proxyId: f.proxyMode === 'bound' && f.proxyId ? f.proxyId : null,
              maxConcurrency: Math.max(1, Number(f.maxConcurrency || 3)),
              credentials: creds,
            }),
          });
          emit('notify', '华为码道凭据已接入并触发套餐积分探测');
          wizOpen.value = false;
          wizForm.value.sessionJson = '';
          wizForm.value.accessKey = '';
          wizForm.value.secretKey = '';
          wizForm.value.securityToken = '';
          await loadAll(true);
        } catch (err) { emit('notify', err.message || '导入失败'); }
        finally { wizBusy.value = false; }
      }

      async function changeProxy(acc, val, selEl = null) {
        try {
          const proxyMode = val === '__direct__' ? 'direct' : 'bound';
          await api(`/api/channels/codearts/accounts/${acc.id}`, { method: 'PATCH', body: JSON.stringify({ proxyMode, proxyId: proxyMode === 'bound' ? val : null }) });
          emit('notify', `已更新 ${acc.name} 出口代理`);
          await loadAll(true);
        } catch (err) {
          if (selEl) selEl.value = acc.proxyMode === 'bound' && acc.proxyId ? acc.proxyId : '__direct__';
          emit('notify', err.message, 'error');
        }
      }

      async function toggleAccount(acc) {
        try {
          await api(`/api/channels/codearts/accounts/${acc.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !acc.enabled }) });
          await loadAll(true);
        } catch (err) { emit('notify', err.message); }
      }

      async function deleteAccount(acc) {
        if (!window.confirm(`确定删除华为码道账号「${acc.name}」吗？`)) return;
        try {
          await api(`/api/channels/codearts/accounts/${acc.id}`, { method: 'DELETE' });
          emit('notify', `已删除 ${acc.name}`);
          await loadAll(true);
        } catch (err) { emit('notify', err.message); }
      }

      async function syncModels() {
        setBusy('syncModels', true);
        try {
          const res = await api('/api/channels/codearts/models/sync', { method: 'POST', body: '{}' });
          emit('notify', `华为码道模型目录已同步（共 ${res.models?.length ?? 0} 个）`);
          await loadAll(true);
        } catch (err) { emit('notify', err.message); }
        finally { setBusy('syncModels', false); }
      }

      async function toggleModel(m) {
        setBusy(`mod:${m.modelId}`, true);
        try {
          await api('/api/channels/codearts/models', { method: 'POST', body: JSON.stringify({ modelId: m.modelId, enabled: !m.enabled }) });
          await loadAll(true);
        } catch (err) { emit('notify', err.message); }
        finally { setBusy(`mod:${m.modelId}`, false); }
      }

      function openPublish(presetId = '') {
        pubSearch.value = '';
        const init = new Set();
        if (presetId) init.add(presetId);
        else for (const m of models.value) if (m.enabled) init.add(m.modelId);
        pubSelected.value = init;
        pubOpen.value = true;
      }

      async function submitPublish() {
        const picked = Array.from(pubSelected.value);
        if (!picked.length || pubBusy.value) return;
        pubBusy.value = true;
        try {
          const res = await api('/api/channels/codearts/publish-to-router', {
            method: 'POST',
            body: JSON.stringify({ models: picked, mode: pubMode.value }),
          });
          emit('notify', `已发布到 /v1 全局路由：新建 ${res.createdCount} · 追加 ${res.appendedCount} · 跳过 ${res.skippedCount}`);
          pubOpen.value = false;
          await loadAll(true);
        } catch (err) { emit('notify', `发布失败：${err.message}`); }
        finally { pubBusy.value = false; }
      }

      function getSnippet(tabId, scope) {
        const ep = scope === 'pod' ? `${origin}/codearts/v1` : `${origin}/v1`;
        const sample = sortedModels.value.find((m) => m.enabled)?.modelId || 'deepseek-v4.1-flash';
        if (tabId === 'python') {
          return `from openai import OpenAI\n\nclient = OpenAI(base_url="${ep}", api_key="<你的网关 API Key>")\nresp = client.chat.completions.create(\n    model="${sample}",\n    messages=[{"role": "user", "content": "用 TypeScript 写一个快速排序"}],\n)\nprint(resp.choices[0].message.content)`;
        }
        return `curl -X POST "${ep}/chat/completions" \\\n  -H "Authorization: Bearer <你的网关 API Key>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${sample}","stream":true,"messages":[{"role":"user","content":"你好，华为码道"}]}'`;
      }

      onMounted(() => { loadAll(); });

      return () => {
        const sum = rtSummary.value.summary || {};
        const accStats = rtSummary.value.accountStats || {};
        const agg = creditAgg.value;
        const nearExp = fmtExp(agg.nearest);
        const linkedCount = (rtSummary.value.linkedGlobalRoutes || []).length;
        const PolicyPanel = globalThis.__CPH_PRO__ && globalThis.__CPH_PRO__.ChannelPolicyPanel;
        const ActPro = globalThis.__CPH_PRO__ && globalThis.__CPH_PRO__.ActivitiesTabPro;

        return h('div', { class: 'cph-st-root cph-st-ca' }, [
          /* ── Obsidian-Crimson Huawei Cloud Console Header ── */
          h('header', { class: 'cph-st-hero cph-st-hero-ca' }, [
            h('div', { class: 'cph-st-hero-inner' }, [
              h('div', { class: 'cph-st-hero-top' }, [
                h('div', { class: 'cph-st-ident' }, [
                  h('button', { type: 'button', class: 'cph-st-back', title: '返回反代专区', onClick: () => emit('back') }, [h(Icon, { name: 'arrow-left', size: 14 })]),
                  h('div', { class: 'cph-st-emblem cph-st-emblem-ca' }, '码'),
                  h('div', { style: { 'min-width': '0', flex: '1' } }, [
                    h('div', { class: 'cph-st-title-row' }, [
                      h('h1', { class: 'cph-st-title' }, '华为码道 CodeArts Console'),
                      h('span', { class: 'cph-st-chip mono' }, 'cn-north-4 · SDK-HMAC-SHA256'),
                      h('span', { class: 'cph-st-chip emerald tabular' }, `总余 ${fmtNum(agg.totalRemain)} 积分`),
                      h('button', { type: 'button', class: wt(['cph-st-chip clickable', linkedCount > 0 ? 'emerald' : 'amber']), onClick: () => emit('open-router') }, `/v1 路由 ${linkedCount} 条 →`),
                    ]),
                    h('p', { class: 'cph-st-subtitle', title: '华为云 CodeArts Agent 26.9 专属工程台：OAuth PKCE+DPoP 自动续期 · 多积分包 FEFO 到期可视化 · 0.07x~2.38x 倍率矩阵' }, '华为云 CodeArts Agent 26.9 专属工程台：OAuth PKCE+DPoP 自动续期 · 多积分包 FEFO 到期可视化 · 0.07x~2.38x 倍率矩阵'),
                  ]),
                ]),
                h('div', { class: 'cph-st-actions' }, [
                  h('button', { type: 'button', class: wt(['cph-st-ep-btn mono', { copied: copiedKey.value === 'pod' }]), onClick: () => copyEndpoint('pod') }, [
                    h('span', { class: 'k' }, '入口'), h('span', null, '/codearts/v1'), h(Icon, { name: copiedKey.value === 'pod' ? 'check' : 'copy', size: 12 }),
                  ]),
                  h('button', { type: 'button', class: 'cph-st-btn primary', disabled: isBusy('act:daily_checkin:all') || accounts.value.length === 0, onClick: () => runActivity('daily_checkin') }, [h(Icon, { name: 'gift', size: 13 }), isBusy('act:daily_checkin:all') ? ' 领取中' : ' 一键签到 +1000']),
                  h('button', { type: 'button', class: 'cph-st-btn', disabled: isBusy('act:get_balance:all') || accounts.value.length === 0, onClick: () => runActivity('get_balance') }, [h(Icon, { name: 'refresh', size: 13 }), ' 刷套餐积分']),
                  h('button', { type: 'button', class: 'cph-st-btn', onClick: openWizardModal }, [h(Icon, { name: 'plus', size: 13 }), ' 接入码道']),
                  h('button', { type: 'button', class: 'cph-st-btn', onClick: () => openPublish('') }, [h(Icon, { name: 'route', size: 13 }), ' 发布 /v1']),
                  h('button', { type: 'button', class: 'cph-st-btn', onClick: () => { snipOpen.value = true; } }, [h(Icon, { name: 'code', size: 13 }), ' 接入代码']),
                ]),
              ]),
              h('nav', { class: 'cph-st-tabs' }, [
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'accounts' }]), onClick: () => setTab('accounts') }, [
                  h(Icon, { name: 'shield', size: 14 }), h('span', null, '凭据与积分包'), h('span', { class: 'cph-st-tab-cnt' }, String(accounts.value.length)),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'models' }]), onClick: () => setTab('models') }, [
                  h(Icon, { name: 'cpu', size: 14 }), h('span', null, '倍率矩阵与实测'), h('span', { class: 'cph-st-tab-cnt' }, String(models.value.length)),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'activities' }]), onClick: () => setTab('activities') }, [
                  h(Icon, { name: 'gift', size: 14 }), h('span', null, '签到与定时任务'),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'reports' }]), onClick: () => setTab('reports') }, [
                  h(Icon, { name: 'chart', size: 14 }), h('span', null, '流量报表'),
                ]),
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'logs' }]), onClick: () => setTab('logs') }, [
                  h(Icon, { name: 'log', size: 14 }), h('span', null, '运行日志'),
                ]),
              ]),
            ]),
          ]),

          /* ── Body ── */
          h('div', { class: 'workspace-body cph-st-body' }, [
            loading.value && accounts.value.length === 0
              ? h('div', { class: 'panel cph-st-loading' }, [h('span', { class: 'cph-spinner' }), h('span', { class: 'text-muted' }, '正在加载华为码道控制台…')])
              : activeTab.value === 'accounts'
                ? h('div', { class: 'cph-st-stack' }, [
                    /* FEFO Multi-Package Overview Card */
                    h('section', { class: 'cph-st-card cph-st-fefo-card' }, [
                      h('div', { class: 'cph-st-card-head' }, [
                        h('div', null, [
                          h('div', { class: 'cph-st-card-title' }, 'FEFO 积分包总览与每日福利'),
                          h('div', { class: 'cph-st-card-sub' }, `已探活 ${agg.probed}/${accounts.value.length} 个华为云凭据 · 优先消耗最快到期积分包`),
                        ]),
                        h('div', { class: 'row', style: { gap: '6px' } }, [
                          h('button', { type: 'button', class: wt(['btn sm', config.value.autoCheckinEnabled ? 'success' : '']), onClick: toggleAutoCheckin }, config.value.autoCheckinEnabled ? `✓ 自动签到 ${fmtCronShort(config.value.checkinCron || '18 9 * * *')}` : '开启自动签到'),
                          h('button', { type: 'button', class: 'btn sm', disabled: isBusy('act:caller_identity:all'), onClick: () => runActivity('caller_identity') }, '全员身份校验'),
                        ]),
                      ]),
                      h('div', { class: 'cph-st-stat-row' }, [
                        h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '基础积分包合计'), h('strong', { class: 'v tabular' }, fmtNum(agg.baseRemain))]),
                        h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '赠送积分包合计'), h('strong', { class: 'v tabular text-emerald' }, fmtNum(agg.bonusRemain))]),
                        h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '最近到期预警'), h('strong', { class: wt(['v', nearExp.urgent ? 'text-rose' : 'text-accent']) }, nearExp.text)]),
                        h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '今日调用 / Token'), h('strong', { class: 'v tabular' }, `${sum.todayRequests || 0} · ${fmtTok(sum.todayTokens)}`)]),
                      ]),
                    ]),

                    h('div', { class: 'cph-st-section-bar' }, [
                      h('h2', { class: 'cph-st-section-title' }, `华为云凭据与套餐包明细 (${accounts.value.length})`),
                      h('div', { class: 'row', style: { gap: '6px' } }, [
                        PolicyPanel ? h('button', { type: 'button', class: 'btn sm', onClick: () => { showPolicy.value = !showPolicy.value; } }, showPolicy.value ? '收起调度策略 ▴' : '调度策略 ▾') : null,
                        h('button', { type: 'button', class: 'btn sm', onClick: () => { credModalAccount.value = null; credModalMode.value = 'import'; } }, [h(Icon, { name: 'upload', size: 12 }), ' 导入凭证']),
                        h('button', { type: 'button', class: 'btn primary sm', onClick: openWizardModal }, [h(Icon, { name: 'plus', size: 12 }), ' 三模式接入凭据']),
                      ]),
                    ]),

                    showPolicy.value && PolicyPanel
                      ? h(PolicyPanel, { channelId: 'codearts', config: config.value, onUpdated: (c) => { config.value = c; emit('refresh-sidebar'); }, onNotify: (m, lv) => emit('notify', m, lv) })
                      : null,

                    /* Account Engineering Cards with Per-Package Progress Bars */
                    h('div', { class: 'cph-st-node-grid' }, accounts.value.map((acc) => {
                      const st = accStats[acc.id] || {};
                      const qd = acc.quotaDetail || {};
                      const cs = acc.credentialsSummary || {};
                      const pkgs = Array.isArray(qd.packages) ? qd.packages : [];
                      const hasRefresh = Boolean(cs.refreshToken || acc.renewal?.renewable);
                      const hasSts = Boolean(cs.securityToken);
                      const authBadge = hasRefresh ? '🔐 OAuth + DPoP 自动续期' : hasSts ? '📄 STS 临时凭据' : '🔑 永久 AK/SK';
                      const exp = fmtExp(acc.nearestExpiryAt);
                      return h('article', { key: acc.id, class: wt(['cph-st-node-card mode-ca', { disabled: !acc.enabled }]) }, [
                        h('div', { class: 'cph-st-node-head' }, [
                          h('div', { style: { 'min-width': '0', flex: '1' } }, [
                            h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'wrap' } }, [
                              h('span', { class: wt(['cph-st-mode-tag', hasRefresh ? 'crimson' : 'dir']) }, authBadge),
                              qd.planName ? h('span', { class: 'pill', style: { 'font-size': '10px' } }, qd.planName) : null,
                              h('span', { class: wt(['pill', exp.urgent ? 'red' : 'blue']), style: { 'font-size': '10px' } }, exp.text),
                            ]),
                            h('h3', { class: 'cph-st-node-name' }, acc.name),
                          ]),
                          h('div', { class: 'cph-st-quota-pill tabular' }, [
                            h('span', { class: 'k' }, '总剩余'),
                            h('strong', { class: 'text-emerald' }, typeof acc.remainCredits === 'number' ? fmtNum(acc.remainCredits) : '待刷'),
                          ]),
                        ]),

                        /* Real Per-Package Credit Progress Bars */
                        pkgs.length > 0
                          ? h('div', { class: 'cph-st-pkg-list' }, pkgs.map((pk, idx) => {
                              const tot = Math.max(1, Number(pk.total || 0));
                              const rem = Number(pk.remain || 0);
                              const pct = Math.min(100, Math.max(2, Math.round((rem / tot) * 100)));
                              const pkExp = fmtExp(pk.expiresAt);
                              return h('div', { key: idx, class: 'cph-st-pkg-row' }, [
                                h('div', { class: 'cph-st-pkg-top tabular' }, [
                                  h('span', { class: 'n' }, pk.name || `积分包 #${idx + 1}`),
                                  h('span', { class: 'v' }, `${fmtNum(rem)} / ${fmtNum(pk.total)} · ${pkExp.text}`),
                                ]),
                                h('div', { class: 'cph-st-ctx-track' }, [
                                  h('div', { class: wt(['cph-st-ctx-fill', String(pk.name || '').includes('赠送') ? 'bonus' : 'crimson']), style: { width: `${pct}%` } }),
                                ]),
                              ]);
                            }))
                          : h('div', { class: 'cph-st-empty-mini' }, '尚未同步积分包明细，请点击「查积分」'),

                        h('div', { class: 'cph-st-node-meta' }, [
                          h('div', { class: 'cph-st-kv' }, [
                            h('span', { class: 'k' }, '出口代理'),
                            h('select', {
                              class: 'input cph-st-inline-sel',
                              value: acc.proxyMode === 'bound' && acc.proxyId ? acc.proxyId : '__direct__',
                              onChange: (e) => changeProxy(acc, e.target.value, e.target),
                            }, [
                              h('option', { value: '__direct__' }, '服务端直连'),
                              ...proxies.value.map((p) => h('option', { key: p.id, value: p.id }, `${p.label || p.host} (${p.protocol})`)),
                            ]),
                          ]),
                        ]),
                        h('div', { class: 'cph-st-node-stats tabular' }, [
                          h('span', null, `今日 ${st.todayRequests || 0} 次`),
                          h('span', { class: 'sep' }, '·'),
                          h('span', { class: 'text-emerald' }, `成功 ${fmtPct(st.todaySuccessRate ?? 1)}`),
                          h('span', { class: 'sep' }, '·'),
                          h('span', null, st.avgLatencyMs ? `${st.avgLatencyMs}ms` : '暂无延迟'),
                          h('span', { class: 'sep' }, '·'),
                          h('span', null, `并发 ${st.inFlight || 0}/${acc.maxConcurrency || 3}`),
                        ]),
                        acc.lastError ? h('div', { class: 'cph-st-err-bar', title: acc.lastError }, `最近异常：${acc.lastError}`) : null,
                        h('div', { class: 'cph-st-node-foot' }, [
                          h('div', { class: 'row', style: { gap: '4px', 'flex-wrap': 'wrap' } }, [
                            h('button', { type: 'button', class: 'btn sm', disabled: isBusy(`act:daily_checkin:${acc.id}`), onClick: () => runActivity('daily_checkin', acc.id) }, [h(Icon, { name: 'gift', size: 11 }), ' +1000']),
                            h('button', { type: 'button', class: 'btn sm', disabled: isBusy(`act:get_balance:${acc.id}`), onClick: () => runActivity('get_balance', acc.id) }, '查积分'),
                            hasRefresh ? h('button', { type: 'button', class: 'btn sm', disabled: isBusy(`ref:${acc.id}`), onClick: () => refreshToken(acc) }, '续期') : null,
                          ]),
                          h('div', { class: 'row', style: { gap: '4px' } }, [
                            h('button', { type: 'button', class: 'btn ghost sm', title: '单独导出该账号凭证', onClick: () => { credModalAccount.value = acc; credModalMode.value = 'export'; } }, '导出'),
                            h('button', { type: 'button', class: 'btn ghost sm', onClick: () => toggleAccount(acc) }, acc.enabled ? '停用' : '启用'),
                            h('button', { type: 'button', class: 'btn sm danger', title: '删除', onClick: () => deleteAccount(acc) }, [h(Icon, { name: 'trash', size: 12 }), ' 删除']),
                          ]),
                        ]),
                      ]);
                    })),
                  ])
                : activeTab.value === 'models'
                  ? h('div', { class: 'cph-st-stack' }, [
                      h('div', { class: 'cph-st-toolbar' }, [
                        h('div', { class: 'cph-seg-sm' }, [
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modTier.value === 'all' }]), onClick: () => { modTier.value = 'all'; } }, `全部 (${models.value.length})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modTier.value === 'eco' }]), onClick: () => { modTier.value = 'eco'; } }, '超省 ≤0.25x'),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modTier.value === 'balanced' }]), onClick: () => { modTier.value = 'balanced'; } }, '均衡 0.3x~1x'),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modTier.value === 'flagship' }]), onClick: () => { modTier.value = 'flagship'; } }, '旗舰 >1x'),
                        ]),
                        h('div', { class: 'row', style: { gap: '6px', flex: '1', 'justify-content': 'flex-end', 'flex-wrap': 'wrap' } }, [
                          h('div', { class: 'search-box', style: { width: '190px' } }, [
                            h(Icon, { name: 'search', size: 13, class: 'search-icon' }),
                            h('input', { class: 'input', placeholder: '筛选模型...', value: modSearch.value, onInput: (e) => { modSearch.value = e.target.value; } }),
                          ]),
                          h('button', { type: 'button', class: 'btn sm', disabled: isBusy('syncModels'), onClick: syncModels }, [h(Icon, { name: 'refresh', size: 12 }), ' 同步内置目录']),
                          h('button', { type: 'button', class: 'btn primary sm', onClick: () => { playgroundOpen.value = !playgroundOpen.value; } }, [h(Icon, { name: 'play', size: 12 }), playgroundOpen.value ? ' 收起实测台' : ' 打开流式实测']),
                        ]),
                      ]),
                      playgroundOpen.value && comps.ModelPlayground
                        ? h('div', { class: 'cph-st-pg-wrap' }, [
                            h(comps.ModelPlayground, {
                              modelId: playgroundModelId.value,
                              selectedModel: selectedPlaygroundModel.value,
                              channelId: 'codearts',
                              accounts: accounts.value,
                              modelOptions: models.value,
                              'onUpdate:modelId': (id) => { playgroundModelId.value = id; },
                              onTested: () => loadAll(true),
                            }),
                          ])
                        : null,
                      h('div', { class: 'cph-st-model-grid' }, sortedModels.value.map((m) => {
                        const ratio = parseCreditRatio(m);
                        const ratioCls = ratio <= 0.25 ? 'green' : ratio <= 1.0 ? 'blue' : 'red';
                        const c = m.capabilities || {};
                        const maxIn = Number(c.maxInputTokens || 0);
                        const ctxPct = Math.min(100, Math.max(10, Math.round((maxIn / 1_000_000) * 100)));
                        const isRouted = routedSet.value.has(String(m.modelId).toLowerCase());
                        return h('div', { key: m.modelId, class: wt(['cph-st-model-card', { off: !m.enabled }]) }, [
                          h('div', { class: 'cph-st-model-top' }, [
                            h('div', { style: { 'min-width': '0', flex: '1' } }, [
                              h('div', { class: 'row', style: { gap: '5px', 'margin-bottom': '4px', 'flex-wrap': 'wrap' } }, [
                                h('span', { class: wt(['pill mono', ratioCls]), style: { 'font-size': '10.5px', 'font-weight': '700' } }, `${c.creditRatio || ratio + 'x'} 积分`),
                                c.vision ? h('span', { class: 'pill purple', style: { 'font-size': '10px' } }, '视觉') : null,
                                c.reasoning ? h('span', { class: 'pill blue', style: { 'font-size': '10px' } }, '推理') : null,
                                isRouted ? h('span', { class: 'pill green', style: { 'font-size': '10px' } }, '/v1') : null,
                              ]),
                              h('button', {
                                type: 'button',
                                class: 'cph-st-model-id mono',
                                title: `点击复制 ${m.modelId}`,
                                onClick: async () => { const ok = await copyText(m.modelId); emit('notify', ok ? `已复制 ${m.modelId}` : '复制失败'); },
                              }, m.modelId),
                              h('div', { class: 'text-muted', style: { 'font-size': '11px', 'margin-top': '2px' } }, m.displayName),
                            ]),
                            h('label', { class: 'cph-st-switch' }, [
                              h('input', { type: 'checkbox', checked: Boolean(m.enabled), disabled: isBusy(`mod:${m.modelId}`), onChange: () => toggleModel(m) }),
                              h('span', { class: 'cph-st-slider' }),
                            ]),
                          ]),
                          maxIn > 0
                            ? h('div', { class: 'cph-st-ctx-meter' }, [
                                h('div', { class: 'cph-st-ctx-labels tabular' }, [h('span', null, `上下文 ${fmtCtx(maxIn)}`), h('span', null, `输出 ${fmtCtx(c.maxOutputTokens)}`)]),
                                h('div', { class: 'cph-st-ctx-track' }, [h('div', { class: wt(['cph-st-ctx-fill', maxIn >= 900000 ? 'crimson' : '']), style: { width: `${ctxPct}%` } })]),
                              ])
                            : null,
                          h('div', { class: 'cph-st-model-foot' }, [
                            h('button', { type: 'button', class: 'btn sm', onClick: () => { playgroundModelId.value = m.modelId; playgroundOpen.value = true; } }, [h(Icon, { name: 'play', size: 11 }), ' 流式实测']),
                            h(AddRoute, { channel: 'codearts', model: m, onNotify: msg => emit('notify', msg), onRefresh: () => loadAll(true) }),
                          ]),
                        ]);
                      })),
                    ])
                  : activeTab.value === 'activities'
                    ? (ActPro ? h(ActPro, { channelMeta: props.channelMeta, accounts: accounts.value, config: config.value, onRefresh: () => loadAll(true), onNotify: (m, lv) => emit('notify', m, lv) }) : null)
                    : activeTab.value === 'reports'
                      ? (comps.ReportsTab ? h(comps.ReportsTab, { channelId: 'codearts', onNotify: (m, lv) => emit('notify', m, lv) }) : null)
                      : (comps.LogsTab ? h(comps.LogsTab, { channelId: 'codearts', onNotify: (m, lv) => emit('notify', m, lv) }) : null),
          ]),

          /* ── 3-Mode CodeArts Credential Wizard Modal ── */
          wizOpen.value
            ? h('div', { class: 'modal-mask', onClick: (e) => { if (e.target === e.currentTarget) wizOpen.value = false; } }, [
                h('div', { class: 'modal-box cph-st-modal-lg' }, [
                  h('div', { class: 'cph-st-modal-head' }, [
                    h('div', null, [
                      h('h3', { class: 'cph-st-modal-title' }, '接入华为码道 (CodeArts) 凭据'),
                      h('p', { class: 'cph-st-modal-sub' }, '按凭据形态分流引导，告别 6 格堆叠表单'),
                    ]),
                    h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { wizOpen.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
                  ]),
                  h('div', { class: 'cph-st-mode-picker cols-3' }, [
                    h('button', { type: 'button', class: wt(['cph-st-mode-opt', { active: wizMode.value === 'session' }]), onClick: () => { wizMode.value = 'session'; } }, [
                      h('strong', null, '📋 桌面 Session JSON'),
                      h('span', null, '一键解析 AK/SK/STS + DPoP 自动续期'),
                    ]),
                    h('button', { type: 'button', class: wt(['cph-st-mode-opt', { active: wizMode.value === 'oauth' }]), onClick: () => { wizMode.value = 'oauth'; } }, [
                      h('strong', null, '🌐 华为云 OAuth'),
                      h('span', null, 'PKCE + DPoP ES256 回调换证'),
                    ]),
                    h('button', { type: 'button', class: wt(['cph-st-mode-opt', { active: wizMode.value === 'aksk' }]), onClick: () => { wizMode.value = 'aksk'; } }, [
                      h('strong', null, '🔑 永久 AK/SK 直签'),
                      h('span', null, '标准 SDK-HMAC-SHA256 长期签名'),
                    ]),
                  ]),
                  h('div', { class: 'cph-st-form-grid' }, [
                    h('div', { class: 'field' }, [
                      h('label', null, '账号备注名（可选）'),
                      h('input', { class: 'input', value: wizForm.value.name, onInput: (e) => { wizForm.value.name = e.target.value; }, placeholder: '例如：华为码道-主力号' }),
                    ]),
                    h('div', { class: 'field' }, [
                      h('label', null, '出口代理'),
                      h('select', {
                        class: 'input',
                        value: wizForm.value.proxyMode === 'auto' ? '__auto__' : (wizForm.value.proxyMode === 'bound' ? wizForm.value.proxyId : '__direct__'),
                        onChange: (e) => {
                          const v = e.target.value;
                          if (v === '__auto__') { wizForm.value.proxyMode = 'auto'; wizForm.value.proxyId = ''; }
                          else if (v === '__direct__') { wizForm.value.proxyMode = 'direct'; wizForm.value.proxyId = ''; }
                          else { wizForm.value.proxyMode = 'bound'; wizForm.value.proxyId = v; }
                        },
                      }, [
                        proxies.value.length > 0 ? h('option', { value: '__auto__' }, fmtAutoProxyOpt(nextProxyHint.value)) : null,
                        h('option', { value: '__direct__' }, '服务端直连'),
                        ...proxies.value.map((p) => h('option', { key: p.id, value: p.id }, `${p.label || p.host} (${p.protocol})`)),
                      ]),
                    ]),
                  ]),
                  wizMode.value === 'session'
                    ? h('div', { class: 'field' }, [
                        h('label', null, '粘贴 CodeArts Agent 桌面端 Session JSON'),
                        h('textarea', {
                          class: 'input mono',
                          rows: 5,
                          value: wizForm.value.sessionJson,
                          onInput: (e) => { wizForm.value.sessionJson = e.target.value; },
                          placeholder: '{"accessKey":"...","secretKey":"...","securitytoken":"...","refresh_token":"...","loginContext":{...}}',
                        }),
                        sessionPreview.value
                          ? h('div', { class: wt(['cph-st-json-preview', sessionPreview.value.ok ? 'ok' : 'err']) }, sessionPreview.value.parseError
                              ? 'JSON 格式不完整，请粘贴完整的 Session 对象'
                              : `${sessionPreview.value.ok ? '✓ 解析就绪：' : '缺少 AK/SK：'}AK ${sessionPreview.value.ak ? '✓' : '✕'} · SK ${sessionPreview.value.sk ? '✓' : '✕'} · STS ${sessionPreview.value.sts ? '✓' : '—'} · RefreshToken ${sessionPreview.value.rt ? '✓' : '—'} · DPoP ${sessionPreview.value.dpop ? '✓' : '—'}`)
                          : null,
                      ])
                    : wizMode.value === 'oauth'
                      ? h('div', { class: 'cph-st-oauth-box' }, [
                          !oauthState.value.loginId
                            ? h('div', { class: 'row', style: { 'justify-content': 'space-between', gap: '10px', 'flex-wrap': 'wrap' } }, [
                                h('span', { class: 'text-muted', style: { 'font-size': '12.5px' } }, '点击生成本次 PKCE + DPoP ES256 授权会话链接'),
                                h('button', { type: 'button', class: 'btn primary sm', disabled: wizBusy.value, onClick: startOAuth }, wizBusy.value ? '生成中...' : '生成华为云授权链接'),
                              ])
                            : h('div', { class: 'cph-st-stack', style: { gap: '8px' } }, [
                                h('div', { class: 'text-muted', style: { 'font-size': '12px' } }, oauthState.value.hint),
                                h('div', { class: 'row', style: { gap: '6px' } }, [
                                  h('a', { class: 'btn primary sm', href: oauthState.value.authorizeUrl, target: '_blank', rel: 'noopener noreferrer' }, [h(Icon, { name: 'external', size: 12 }), ' 打开华为云登录页']),
                                  h('button', { type: 'button', class: 'btn sm', onClick: async () => { const ok = await copyText(oauthState.value.authorizeUrl); emit('notify', ok ? '已复制授权链接' : '复制失败'); } }, '复制链接'),
                                ]),
                                h('div', { class: 'field', style: { 'margin-bottom': '0' } }, [
                                  h('label', null, '粘贴登录跳转后的 127.0.0.1 回调完整 URL'),
                                  h('input', { class: 'input mono', value: oauthState.value.callbackUrl, onInput: (e) => { oauthState.value.callbackUrl = e.target.value; }, placeholder: 'http://127.0.0.1:.../callback?code=...&state=...' }),
                                ]),
                              ]),
                        ])
                      : h('div', { class: 'cph-st-form-grid' }, [
                          h('div', { class: 'field' }, [h('label', null, 'Access Key (AK)'), h('input', { class: 'input mono', value: wizForm.value.accessKey, onInput: (e) => { wizForm.value.accessKey = e.target.value; }, placeholder: '华为云 AK' })]),
                          h('div', { class: 'field' }, [h('label', null, 'Secret Key (SK)'), h('input', { type: 'password', class: 'input mono', value: wizForm.value.secretKey, onInput: (e) => { wizForm.value.secretKey = e.target.value; }, placeholder: '华为云 SK' })]),
                          h('div', { class: 'field' }, [h('label', null, 'Security Token（STS 可选）'), h('input', { type: 'password', class: 'input mono', value: wizForm.value.securityToken, onInput: (e) => { wizForm.value.securityToken = e.target.value; }, placeholder: '永久 AK/SK 留空' })]),
                          h('div', { class: 'field' }, [h('label', null, '自定义网关地址（可选）'), h('input', { class: 'input mono', value: wizForm.value.endpoint, onInput: (e) => { wizForm.value.endpoint = e.target.value; }, placeholder: '默认华为云北京四官方节点' })]),
                        ]),
                  h('div', { class: 'cph-st-modal-foot' }, [
                    h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '入库后自动探测套餐积分与有效期'),
                    h('div', { class: 'row', style: { gap: '8px' } }, [
                      h('button', { type: 'button', class: 'btn sm', onClick: () => { wizOpen.value = false; } }, '取消'),
                      wizMode.value === 'oauth'
                        ? h('button', { type: 'button', class: 'btn primary sm', disabled: wizBusy.value || !oauthState.value.callbackUrl.trim(), onClick: submitOAuthCallback }, wizBusy.value ? '换证中...' : '提交回调换证')
                        : h('button', { type: 'button', class: 'btn primary sm', disabled: wizBusy.value, onClick: submitWizardAccount }, wizBusy.value ? '入库中...' : '保存并入库'),
                    ]),
                  ]),
                ]),
              ])
            : null,

          renderPublishModal(R, { open: pubOpen, busy: pubBusy, search: pubSearch, mode: pubMode, selected: pubSelected, models, routedSet, title: '华为码道 CodeArts', onSubmit: submitPublish }),
          renderSnippetsModal(R, {
            open: snipOpen,
            tab: snipTab,
            scope: snipScope,
            channelId: 'codearts',
            title: '华为码道 CodeArts 接入代码',
            subtitle: '通过 ZYAPI 自动完成 SDK-HMAC-SHA256 签名与 FEFO 积分包轮询',
            tabs: [
              { id: 'openai', label: 'OpenAI cURL' },
              { id: 'python', label: 'Python SDK' },
            ],
            getCode: getSnippet,
            onNotify: (m, lv) => emit('notify', m, lv),
          }),
          credModalMode.value && globalThis.__CPH_PRO__?.AccountCredentialModal
            ? h(globalThis.__CPH_PRO__.AccountCredentialModal, {
                mode: credModalMode.value,
                channelId: 'codearts',
                channelName: props.channelMeta?.name || '华为码道 CodeArts',
                account: credModalAccount.value,
                proxies: proxies.value,
                onClose: () => { credModalMode.value = ''; credModalAccount.value = null; },
                onImported: () => { loadAll(true); emit('refresh-sidebar'); },
                onNotify: (m, lv) => emit('notify', m, lv),
              })
            : null,
        ]);
      };
    },
  });
}

/* Registry dispatcher for bespoke pod frontends */
export function createPodStudioRegistry() {
  const oc = create_OpenCodePodView();
  const ms = create_ModelScopePodView();
  const ca = create_CodeArtsPodView();
  const map = {
    opencode: oc,
    'modelscope-cn': ms,
    'modelscope-intl': ms,
    codearts: ca,
  };
  return {
    views: map,
    studioIds: Object.keys(map),
    getPodView(channelId) {
      return map[channelId] || null;
    },
  };
}
