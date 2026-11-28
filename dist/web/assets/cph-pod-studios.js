/* ZYAPI Bespoke Pod Studio Views (OpenCode Zen / ModelScope Studio / Huawei CodeArts Console) */
/* Breaks out of the legacy ChannelPodView template with domain-native architectures */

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
 * 1. OpenCode Zen Studio (opencode)
 *    Obsidian Terminal Studio · Dual-Mode (opencode2api Engine + Official Direct)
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
    { id: 'tls', label: 'Bun / BoringSSL TLS 指纹' },
    { id: 'ua', label: 'OpenCode 1.x / 2.x UA' },
    { id: 'ses', label: 'x-opencode-* 会话亲和' },
    { id: 'prompt', label: '官方 System + Toolset 注入' },
    { id: 'mcp', label: 'mcp_* 工具名改写与还原' },
  ];

  return defineComponent({
    __name: 'OpenCodeStudioView',
    props: { channelMeta: {}, initialConfig: {}, initialTab: {} },
    emits: ['notify', 'refresh-sidebar', 'open-global-proxies', 'open-global-import', 'open-global-settings', 'open-router', 'tab-change', 'back'],
    setup(props, { emit }) {
      const comps = R.components || {};
      const activeTab = ref(VALID_TABS.includes(props.initialTab) ? props.initialTab : 'accounts');
      watch(() => props.initialTab, (v) => {
        if (VALID_TABS.includes(v) && activeTab.value !== v) activeTab.value = v;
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
        summary: { todayRequests: 0, todayOk: 0, todaySuccessRate: 1, todayTokens: 0, avgLatencyMs: null, avgTtftMs: null, engineCount: 0, directCount: 0, enabledCount: 0, totalCount: 0 },
        linkedGlobalRoutes: [],
      });

      const modeFilter = ref('all');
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

      // Mode-aware Add/Edit Channel Modal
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

      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://zy.alove.top';
      const setBusy = (k, v) => { busyMap.value = { ...busyMap.value, [k]: v }; };
      const isBusy = (k) => Boolean(busyMap.value[k]);

      const routedSet = computed(() => buildRoutedModelSet(runtime.value.linkedGlobalRoutes));
      const availMap = computed(() => {
        const m = new Map();
        for (const a of runtime.value.availability || []) {
          if (a && a.model) m.set(String(a.model).toLowerCase(), a);
        }
        return m;
      });
      const filteredAccounts = computed(() => {
        if (modeFilter.value === 'all') return accounts.value;
        return accounts.value.filter((a) => a.mode === modeFilter.value);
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
          if (!playgroundModelId.value && models.value.length > 0) {
            playgroundModelId.value = (models.value.find((m) => m.enabled) || models.value[0]).modelId;
          }
          emit('refresh-sidebar');
        } catch (err) {
          emit('notify', err.message || '加载 OpenCode Zen 数据失败');
        } finally {
          loading.value = false;
        }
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

      function openAddModal(defaultMode = 'engine') {
        accModalEditingId.value = '';
        accForm.value = {
          mode: defaultMode,
          name: defaultMode === 'engine' ? 'OpenCode 引擎（本地伪装）' : 'OpenCode Zen 官方直连',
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
        };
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
            proxyMode: f.mode === 'engine' ? 'direct' : (f.proxyMode === 'bound' && f.proxyId ? 'bound' : 'direct'),
            proxyId: f.mode === 'engine' ? null : (f.proxyMode === 'bound' && f.proxyId ? f.proxyId : null),
            maxConcurrency: Math.max(1, Number(f.maxConcurrency || 5)),
            priority: Number(f.priority || 100),
            credentials: creds,
            ...(isEdit && f.mode === 'direct' && !f.orgId.trim() ? { clearCredentialKeys: ['orgId'] } : {}),
          };
          if (isEdit) {
            await api(`/api/channels/opencode/accounts/${accModalEditingId.value}`, { method: 'PATCH', body: JSON.stringify(payload) });
            emit('notify', f.apiKey.trim() ? '通道配置与密钥已更新' : '通道配置已更新（保留原密钥）');
          } else {
            await api('/api/channels/opencode/accounts', { method: 'POST', body: JSON.stringify(payload) });
            emit('notify', f.mode === 'engine' ? '已接入本地 opencode2api 引擎通道并触发模型同步' : '已接入官方 OpenCode Zen API Key 并触发模型同步');
          }
          accModalOpen.value = false;
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message || '保存失败');
        } finally {
          accModalBusy.value = false;
        }
      }

      async function probeAccount(acc) {
        setBusy(`probe:${acc.id}`, true);
        try {
          const res = await api('/api/channels/opencode/activities/probe_balance/run', {
            method: 'POST',
            body: JSON.stringify({ accountId: acc.id }),
          });
          const item = (res.results && res.results[0]) || res;
          emit('notify', item.message || (item.success ? '通道连通正常' : '通道探活失败'), item.success ? 'success' : 'error');
          await loadAll(true);
        } catch (err) {
          emit('notify', `探活失败：${err.message}`);
        } finally {
          setBusy(`probe:${acc.id}`, false);
        }
      }

      async function toggleAccount(acc) {
        setBusy(`tog:${acc.id}`, true);
        try {
          await api(`/api/channels/opencode/accounts/${acc.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !acc.enabled }),
          });
          emit('notify', !acc.enabled ? `已启用 ${acc.name}` : `已暂停 ${acc.name}`);
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message);
        } finally {
          setBusy(`tog:${acc.id}`, false);
        }
      }

      async function clearCooldown(acc) {
        setBusy(`cd:${acc.id}`, true);
        try {
          await api(`/api/channels/opencode/accounts/${acc.id}/clear-cooldown`, { method: 'POST', body: '{}' });
          emit('notify', `已解除 ${acc.name} 冷却状态`);
          await loadAll(true);
        } catch (err) {
          emit('notify', err.message);
        } finally {
          setBusy(`cd:${acc.id}`, false);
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
          model: modelId || models.value.find((m) => m.enabled)?.modelId || models.value[0]?.modelId || 'big-pickle',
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
          await api('/api/channels/opencode/models', {
            method: 'POST',
            body: JSON.stringify({ modelId: m.modelId, enabled: !m.enabled }),
          });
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
          await api('/api/channels/opencode/models/batch-toggle', {
            method: 'POST',
            body: JSON.stringify({ enabled, modelIds: ids }),
          });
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
          return `// ~/.config/opencode/opencode.json\n{\n  "$schema": "https://opencode.ai/config.json",\n  "provider": {\n    "zyapi-opencode": {\n      "npm": "@ai-sdk/openai-compatible",\n      "name": "ZYAPI OpenCode Zen",\n      "options": {\n        "baseURL": "${ep}",\n        "apiKey": "<你的网关 API Key>"\n      },\n      "models": {\n        "${sample}": { "name": "${sample}" }\n      }\n    }\n  }\n}`;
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
        const pxTotal = Number(eng.proxies?.total || 0);
        const pxHealthy = Number(eng.proxies?.healthy || 0);
        const pxUnhealthy = Number(eng.proxies?.unhealthy || 0);
        const linkedCount = (runtime.value.linkedGlobalRoutes || []).length;
        const PolicyPanel = globalThis.__CPH_PRO__ && globalThis.__CPH_PRO__.ChannelPolicyPanel;

        return h('div', { class: 'cph-st-root cph-st-oc' }, [
          /* ── Bespoke Obsidian Zen Studio Header ── */
          h('header', { class: 'cph-st-hero cph-st-hero-oc' }, [
            h('div', { class: 'cph-st-hero-inner' }, [
              h('div', { class: 'cph-st-hero-top' }, [
                h('div', { class: 'cph-st-ident' }, [
                  h('button', { type: 'button', class: 'cph-st-back', title: '返回反代专区', onClick: () => emit('back') }, [h(Icon, { name: 'arrow-left', size: 14 })]),
                  h('div', { class: 'cph-st-emblem cph-st-emblem-oc mono' }, '>_'),
                  h('div', { style: { 'min-width': '0', flex: '1' } }, [
                    h('div', { class: 'cph-st-title-row' }, [
                      h('h1', { class: 'cph-st-title' }, 'OpenCode Zen Studio'),
                      h('span', { class: wt(['cph-st-beacon', eng.online ? 'live' : 'down']) }, [
                        h('span', { class: 'cph-st-dot' }),
                        eng.online ? `opencode2api ${eng.version || ''} · ${eng.latencyMs ?? 1}ms` : '本地引擎未连接',
                      ]),
                      h('span', { class: 'cph-st-chip mono' }, `引擎 ${sum.engineCount || 0} · 直连 ${sum.directCount || 0}`),
                      h('button', {
                        type: 'button',
                        class: wt(['cph-st-chip clickable', linkedCount > 0 ? 'emerald' : 'amber']),
                        onClick: () => emit('open-router'),
                      }, `/v1 路由 ${linkedCount} 条 →`),
                    ]),
                    h('p', { class: 'cph-st-subtitle' }, '双模架构工作台：本机 opencode2api 引擎（Bun/BoringSSL 1:1 伪装 + 多出口匿名免费池）与官方 Console API Key 直连（4 协议原生转换）'),
                  ]),
                ]),
                h('div', { class: 'cph-st-actions' }, [
                  h('button', { type: 'button', class: wt(['cph-st-ep-btn mono', { copied: copiedKey.value === 'pod' }]), title: `复制独立入口：${origin}/opencode/v1`, onClick: () => copyEndpoint('pod') }, [
                    h('span', { class: 'k' }, '独立'), h('span', null, '/opencode/v1'), h(Icon, { name: copiedKey.value === 'pod' ? 'check' : 'copy', size: 12 }),
                  ]),
                  h('button', { type: 'button', class: wt(['cph-st-ep-btn mono', { copied: copiedKey.value === 'global' }]), title: `复制全局入口：${origin}/v1`, onClick: () => copyEndpoint('global') }, [
                    h('span', { class: 'k' }, '全局'), h('span', null, '/v1'), h(Icon, { name: copiedKey.value === 'global' ? 'check' : 'copy', size: 12 }),
                  ]),
                  h('button', { type: 'button', class: 'cph-st-btn primary', onClick: () => openAddModal('engine') }, [h(Icon, { name: 'plus', size: 13 }), ' 接入引擎 / Key']),
                  h('button', { type: 'button', class: 'cph-st-btn', disabled: syncingModels.value, onClick: syncModels }, [h(Icon, { name: 'refresh', size: 13 }), syncingModels.value ? ' 同步中...' : ' 同步模型']),
                  h('button', { type: 'button', class: 'cph-st-btn', onClick: () => openPublish('') }, [h(Icon, { name: 'route', size: 13 }), ' 发布 /v1']),
                  h('button', { type: 'button', class: 'cph-st-btn', onClick: () => { snipOpen.value = true; } }, [h(Icon, { name: 'code', size: 13 }), ' 接入代码']),
                ]),
              ]),
              /* Tailored 4-tab bar — NO legacy "签到与活动" tab */
              h('nav', { class: 'cph-st-tabs' }, [
                h('button', { type: 'button', class: wt(['cph-st-tab', { active: activeTab.value === 'accounts' }]), onClick: () => setTab('accounts') }, [
                  h(Icon, { name: 'server', size: 14 }), h('span', null, '引擎与通道'), h('span', { class: 'cph-st-tab-cnt' }, String(accounts.value.length)),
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
            loading.value && accounts.value.length === 0
              ? h('div', { class: 'panel cph-st-loading' }, [h('span', { class: 'cph-spinner' }), h('span', { class: 'text-muted' }, '正在探测 OpenCode Zen 引擎与通道状态…')])
              : activeTab.value === 'accounts'
                ? h('div', { class: 'cph-st-stack' }, [
                    /* Top Bento Deck: Engine Radar + Rotation & Traffic Telemetry */
                    h('div', { class: 'cph-st-bento-2' }, [
                      /* Left: Local opencode2api Engine Radar */
                      h('section', { class: 'cph-st-card cph-st-radar' }, [
                        h('div', { class: 'cph-st-card-head' }, [
                          h('div', { class: 'row', style: { gap: '8px' } }, [
                            h('span', { class: wt(['cph-st-pulse-dot', eng.online ? 'ok' : 'err']) }),
                            h('div', null, [
                              h('div', { class: 'cph-st-card-title' }, '本地 opencode2api 伪装引擎'),
                              h('div', { class: 'cph-st-card-sub mono' }, `${eng.origin || 'http://127.0.0.1:18080'} · ${eng.online ? (eng.ready ? 'READY' : 'STARTING') : (eng.error || 'OFFLINE')}`),
                            ]),
                          ]),
                          h('div', { class: 'row', style: { gap: '6px' } }, [
                            eng.version ? h('span', { class: 'pill blue mono' }, eng.version) : null,
                            h('button', { type: 'button', class: 'btn ghost sm', title: '重新探测引擎', onClick: () => loadAll(true) }, [h(Icon, { name: 'refresh', size: 12 })]),
                          ]),
                        ]),
                        h('div', { class: 'cph-st-radar-metrics' }, [
                          h('div', { class: 'cph-st-metric-tile' }, [
                            h('span', { class: 'k' }, '目录 / 暴露模型'),
                            h('strong', { class: 'v tabular' }, eng.models ? `${eng.models.exposed ?? 0} / ${eng.models.total ?? 0}` : `${models.value.length}`),
                            h('span', { class: 's' }, eng.models ? `源: ${eng.models.cache_source || 'live'} · ${fmtRelTime(eng.models.last_refresh)}` : '等待引擎数据'),
                          ]),
                          h('div', { class: 'cph-st-metric-tile' }, [
                            h('span', { class: 'k' }, '出口代理健康度'),
                            h('strong', { class: wt(['v tabular', pxUnhealthy > 0 ? 'text-amber' : 'text-emerald']) }, pxTotal > 0 ? `${pxHealthy} / ${pxTotal}` : '—'),
                            h('div', { class: 'cph-st-leds', title: `健康 ${pxHealthy} / 异常 ${pxUnhealthy}` }, Array.from({ length: Math.min(16, Math.max(pxTotal, 1)) }, (_, idx) =>
                              h('span', { key: idx, class: wt(['cph-st-led', pxTotal === 0 ? 'idle' : idx < pxHealthy ? 'ok' : 'err']) })
                            )),
                          ]),
                          h('div', { class: 'cph-st-metric-tile' }, [
                            h('span', { class: 'k' }, '引擎凭据层'),
                            h('strong', { class: 'v tabular' }, eng.keys?.anonymous ? '匿名免费开启' : `Zen ${eng.keys?.zen || 0}`),
                            h('span', { class: 's' }, eng.keys ? `Zen Key ${eng.keys.zen || 0} · Go Key ${eng.keys.go || 0}` : '未上报'),
                          ]),
                        ]),
                        h('div', { class: 'cph-st-camo-strip' }, [
                          h('span', { class: 'cph-st-camo-label' }, '1:1 伪装栈'),
                          ...CAMOUFLAGE_LAYERS.map((l) => h('span', { key: l.id, class: 'cph-st-camo-chip' }, l.label)),
                        ]),
                      ]),

                      /* Right: Rotation Pipeline + Live Traffic & Availability */
                      h('section', { class: 'cph-st-card' }, [
                        h('div', { class: 'cph-st-card-head' }, [
                          h('div', null, [
                            h('div', { class: 'cph-st-card-title' }, '轮换管线与实时遥测'),
                            h('div', { class: 'cph-st-card-sub' }, 'SOTA 模型故障转移链 · 被动可用性探针 · 今日调用水位'),
                          ]),
                          h('button', { type: 'button', class: 'btn primary sm', disabled: accounts.value.length === 0, onClick: () => openTestModal('', '') }, [h(Icon, { name: 'zap', size: 12 }), ' 极速对话实测']),
                        ]),
                        /* Today Traffic Mini Strip */
                        h('div', { class: 'cph-st-stat-row' }, [
                          h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '今日请求'), h('strong', { class: 'v tabular' }, String(sum.todayRequests || 0))]),
                          h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '成功率'), h('strong', { class: 'v tabular text-emerald' }, fmtPct(sum.todaySuccessRate))]),
                          h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '今日 Token'), h('strong', { class: 'v tabular' }, fmtTok(sum.todayTokens))]),
                          h('div', { class: 'cph-st-stat-cell' }, [h('span', { class: 'k' }, '均延迟 / TTFT'), h('strong', { class: 'v tabular text-accent' }, sum.avgLatencyMs ? `${sum.avgLatencyMs}ms` : '—')]),
                        ]),
                        /* Rotation Groups */
                        rot && (rot.groups || []).some((g) => g.order && g.order.length > 0)
                          ? h('div', { class: 'cph-st-rot-box' }, (rot.groups || []).filter((g) => g.order && g.order.length > 0).map((g) =>
                              h('div', { key: g.id, class: 'cph-st-rot-group' }, [
                                h('div', { class: 'cph-st-rot-head' }, [
                                  h('span', { class: 'pill blue mono' }, `alias: ${g.alias}`),
                                  h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, `Gen #${g.generation} · 首包超时 ${rot.firstOutputSeconds}s`),
                                ]),
                                h('div', { class: 'cph-st-rot-chain' }, g.order.flatMap((mName, idx) => {
                                  const isCur = mName === g.current;
                                  const nodes = [
                                    h('span', { key: mName, class: wt(['cph-st-rot-node mono', { current: isCur }]) }, [
                                      isCur ? h('span', { class: 'cph-st-rot-dot' }) : null,
                                      mName,
                                    ]),
                                  ];
                                  if (idx < g.order.length - 1) nodes.push(h('span', { key: `arr-${idx}`, class: 'cph-st-rot-arr' }, '→'));
                                  return nodes;
                                })),
                              ])
                            ))
                          : h('div', { class: 'cph-st-empty-mini' }, '未检测到本地引擎轮换组配置（直连模式下由 ZYAPI 全局智能路由接管容灾）'),
                        /* Passive Availability Chips */
                        avails.length > 0
                          ? h('div', { class: 'cph-st-avail-strip' }, [
                              h('span', { class: 'cph-st-camo-label' }, '引擎探活快照'),
                              ...avails.slice(0, 6).map((a) => h('span', {
                                key: a.model,
                                class: wt(['cph-st-avail-chip mono', a.disabled ? 'err' : 'ok']),
                                title: `原因: ${a.reason || 'ok'} · 通道: ${a.channel || '-'} · 检查: ${fmtRelTime(a.checkedAt)}`,
                              }, `${a.disabled ? '✕' : '✓'} ${a.model}`)),
                            ])
                          : null,
                      ]),
                    ]),

                    /* Channel Policy Strip + Filter Bar */
                    h('div', { class: 'cph-st-section-bar' }, [
                      h('div', { class: 'row', style: { gap: '8px', 'flex-wrap': 'wrap' } }, [
                        h('h2', { class: 'cph-st-section-title' }, '已接入通道节点'),
                        h('div', { class: 'cph-seg-sm' }, [
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modeFilter.value === 'all' }]), onClick: () => { modeFilter.value = 'all'; } }, `全部 (${accounts.value.length})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modeFilter.value === 'engine' }]), onClick: () => { modeFilter.value = 'engine'; } }, `本地引擎 (${sum.engineCount || 0})`),
                          h('button', { type: 'button', class: wt(['cph-seg-sm-btn', { active: modeFilter.value === 'direct' }]), onClick: () => { modeFilter.value = 'direct'; } }, `官方直连 (${sum.directCount || 0})`),
                        ]),
                      ]),
                      h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                        PolicyPanel ? h('button', { type: 'button', class: 'btn sm', onClick: () => { showPolicy.value = !showPolicy.value; } }, showPolicy.value ? '收起调度策略 ▴' : '舱内调度策略 ▾') : null,
                        h('button', { type: 'button', class: 'btn sm', onClick: () => openAddModal('direct') }, [h(Icon, { name: 'key', size: 12 }), ' + 官方 Console Key']),
                        h('button', { type: 'button', class: 'btn primary sm', onClick: () => openAddModal('engine') }, [h(Icon, { name: 'zap', size: 12 }), ' + 本地引擎节点']),
                      ]),
                    ]),

                    showPolicy.value && PolicyPanel
                      ? h(PolicyPanel, { channelId: 'opencode', config: config.value, onUpdated: (c) => { config.value = c; emit('refresh-sidebar'); }, onNotify: (m, lv) => emit('notify', m, lv) })
                      : null,

                    /* Channel Cards Grid */
                    filteredAccounts.value.length === 0
                      ? h('div', { class: 'panel cph-st-empty-card' }, [
                          h('div', { class: 'empty-icon' }, [h(Icon, { name: 'server', size: 20 })]),
                          h('div', { class: 'empty-title' }, '尚未接入 OpenCode 通道'),
                          h('div', { class: 'empty-desc' }, '你可以接入本机运行的 opencode2api 匿名免费伪装引擎，也可以直接填入 OpenCode Console 官方 API Key。'),
                          h('div', { class: 'row', style: { gap: '8px', 'margin-top': '10px' } }, [
                            h('button', { type: 'button', class: 'btn primary sm', onClick: () => openAddModal('engine') }, '接入本地 opencode2api 引擎'),
                            h('button', { type: 'button', class: 'btn sm', onClick: () => openAddModal('direct') }, '接入官方 Console API Key'),
                          ]),
                        ])
                      : h('div', { class: 'cph-st-node-grid' }, filteredAccounts.value.map((acc) => {
                          const isEng = acc.mode === 'engine';
                          const st = acc.stats || {};
                          const proto = fmtProto(acc.upstreamProtocol);
                          const cds = st.cooldowns || [];
                          const pxObj = acc.proxyId ? proxies.value.find((p) => p.id === acc.proxyId) : null;
                          return h('article', { key: acc.id, class: wt(['cph-st-node-card', isEng ? 'mode-engine' : 'mode-direct', { disabled: !acc.enabled }]) }, [
                            h('div', { class: 'cph-st-node-head' }, [
                              h('div', { style: { 'min-width': '0', flex: '1' } }, [
                                h('div', { class: 'row', style: { gap: '6px', 'flex-wrap': 'wrap' } }, [
                                  h('span', { class: wt(['cph-st-mode-tag', isEng ? 'eng' : 'dir']) }, isEng ? '⚡ opencode2api 本地引擎' : '🔑 官方 Console 直连'),
                                  h('span', { class: wt(['pill', acc.enabled ? 'green' : '']) }, acc.enabled ? '运行中' : '已暂停'),
                                  cds.length > 0 ? h('span', { class: 'pill red' }, `❄ 冷却 ${cds.length}`) : null,
                                ]),
                                h('h3', { class: 'cph-st-node-name' }, acc.name),
                              ]),
                              h('span', { class: 'cph-st-prio mono' }, `P${acc.priority ?? 100}`),
                            ]),

                            h('div', { class: 'cph-st-node-meta mono' }, [
                              h('div', { class: 'cph-st-kv' }, [h('span', { class: 'k' }, '上游端点'), h('span', { class: 'v', title: acc.baseUrl }, acc.baseUrl)]),
                              h('div', { class: 'cph-st-kv' }, [h('span', { class: 'k' }, '协议 / 伪装'), h('span', { class: 'v' }, isEng ? 'Go Engine (Bun TLS + 4 协议)' : `${proto.label} · CLI 1.19.3`)]),
                              h('div', { class: 'cph-st-kv' }, [h('span', { class: 'k' }, '出口策略'), h('span', { class: 'v' }, isEng ? '本机回环直连 (由引擎管理 10 出口)' : (acc.proxyMode === 'bound' && pxObj ? `强绑代理 · ${pxObj.label || pxObj.host}` : '服务端直连'))]),
                              acc.orgId ? h('div', { class: 'cph-st-kv' }, [h('span', { class: 'k' }, 'Org ID'), h('span', { class: 'v' }, acc.orgId)]) : null,
                            ]),

                            h('div', { class: 'cph-st-node-stats tabular' }, [
                              h('span', null, `今日 ${st.todayRequests || 0} 次`),
                              h('span', { class: 'sep' }, '·'),
                              h('span', { class: 'text-emerald' }, `成功 ${fmtPct(st.todaySuccessRate ?? 1)}`),
                              h('span', { class: 'sep' }, '·'),
                              h('span', null, st.avgLatencyMs ? `${st.avgLatencyMs}ms` : '暂无延迟'),
                              h('span', { class: 'sep' }, '·'),
                              h('span', null, `并发 ${st.inFlight || 0}/${acc.maxConcurrency || 5}`),
                            ]),

                            acc.lastError
                              ? h('div', { class: 'cph-st-err-bar', title: acc.lastError }, `最近异常：${acc.lastError}`)
                              : null,

                            h('div', { class: 'cph-st-node-foot' }, [
                              h('div', { class: 'row', style: { gap: '5px', 'flex-wrap': 'wrap' } }, [
                                h('button', { type: 'button', class: 'btn sm', disabled: isBusy(`probe:${acc.id}`), onClick: () => probeAccount(acc) }, [h(Icon, { name: 'refresh', size: 12 }), isBusy(`probe:${acc.id}`) ? ' 探活中' : ' 探活']),
                                h('button', { type: 'button', class: 'btn sm', onClick: () => openTestModal(acc.id, '') }, [h(Icon, { name: 'play', size: 12 }), ' 测对话']),
                                cds.length > 0 ? h('button', { type: 'button', class: 'btn sm', disabled: isBusy(`cd:${acc.id}`), onClick: () => clearCooldown(acc) }, '解冷却') : null,
                              ]),
                              h('div', { class: 'row', style: { gap: '4px' } }, [
                                h('button', { type: 'button', class: 'btn ghost sm', onClick: () => openEditModal(acc) }, [h(Icon, { name: 'edit', size: 12 }), ' 编辑']),
                                h('button', { type: 'button', class: 'btn ghost sm', disabled: isBusy(`tog:${acc.id}`), onClick: () => toggleAccount(acc) }, acc.enabled ? '停用' : '启用'),
                                h('button', { type: 'button', class: 'btn ghost sm text-rose', disabled: isBusy(`del:${acc.id}`), onClick: () => deleteAccount(acc) }, [h(Icon, { name: 'trash', size: 12 })]),
                              ]),
                            ]),
                          ]);
                        })),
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
                          h('button', { type: 'button', class: 'btn primary sm', onClick: () => { playgroundOpen.value = !playgroundOpen.value; } }, [h(Icon, { name: 'play', size: 12 }), playgroundOpen.value ? ' 收起流式实测台' : ' 打开流式实测台']),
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
                            h('div', { class: 'empty-desc' }, '点击上方「同步目录」自动从引擎或官方 Zen API 拉取最新可用模型与上下文元数据。'),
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
                                    c.free ? h('span', { class: 'pill green', style: { 'font-size': '10px' } }, 'FREE 免费') : h('span', { class: 'pill', style: { 'font-size': '10px' } }, 'Zen 计费'),
                                    h('span', { class: wt(['pill', proto.cls]), style: { 'font-size': '10px' } }, proto.short),
                                    c.vision ? h('span', { class: 'pill purple', style: { 'font-size': '10px' } }, 'Vision 视觉') : null,
                                    c.reasoning ? h('span', { class: 'pill blue', style: { 'font-size': '10px' } }, 'Reasoning 推理') : null,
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
                                  onClick: () => {
                                    playgroundModelId.value = m.modelId;
                                    playgroundOpen.value = true;
                                  },
                                }, [h(Icon, { name: 'play', size: 11 }), ' 流式实测']),
                                h('button', { type: 'button', class: 'btn ghost sm', onClick: () => openTestModal('', m.modelId) }, [h(Icon, { name: 'zap', size: 11 }), ' 快测']),
                                h('button', { type: 'button', class: 'btn ghost sm', onClick: () => openPublish(m.modelId) }, [h(Icon, { name: 'route', size: 11 }), ' /v1']),
                                h('button', { type: 'button', class: 'btn ghost sm text-rose', style: { 'margin-left': 'auto' }, onClick: () => deleteModel(m) }, [h(Icon, { name: 'trash', size: 11 })]),
                              ]),
                            ]);
                          })),
                    ])
                  : activeTab.value === 'reports'
                    ? (comps.ReportsTab ? h(comps.ReportsTab, { channelId: 'opencode', onNotify: (m) => emit('notify', m) }) : null)
                    : (comps.LogsTab ? h(comps.LogsTab, { channelId: 'opencode', onNotify: (m) => emit('notify', m) }) : null),
          ]),

          /* ── Mode-Aware Add / Edit Channel Modal ── */
          accModalOpen.value
            ? h('div', { class: 'modal-mask', onClick: (e) => { if (e.target === e.currentTarget) accModalOpen.value = false; } }, [
                h('div', { class: 'modal-box cph-st-modal-lg' }, [
                  h('div', { class: 'cph-st-modal-head' }, [
                    h('div', null, [
                      h('h3', { class: 'cph-st-modal-title' }, accModalEditingId.value ? '编辑 OpenCode 通道' : '接入 OpenCode 通道'),
                      h('p', { class: 'cph-st-modal-sub' }, '选择接入架构，界面仅展示该模式所需的真实参数'),
                    ]),
                    h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { accModalOpen.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
                  ]),
                  /* Visual 2-Card Mode Switcher */
                  h('div', { class: 'cph-st-mode-picker' }, [
                    h('button', {
                      type: 'button',
                      class: wt(['cph-st-mode-opt', { active: accForm.value.mode === 'engine' }]),
                      onClick: () => {
                        accForm.value.mode = 'engine';
                        if (!accModalEditingId.value && (!accForm.value.name || accForm.value.name.includes('直连'))) accForm.value.name = 'OpenCode 引擎（本地伪装）';
                      },
                    }, [
                      h('strong', null, '⚡ 本地 opencode2api 引擎'),
                      h('span', null, 'Go 引擎 1:1 Bun/TLS 伪装 · 匿名免费模型池 · 10 出口代理轮换'),
                    ]),
                    h('button', {
                      type: 'button',
                      class: wt(['cph-st-mode-opt', { active: accForm.value.mode === 'direct' }]),
                      onClick: () => {
                        accForm.value.mode = 'direct';
                        if (!accModalEditingId.value && (!accForm.value.name || accForm.value.name.includes('引擎'))) accForm.value.name = 'OpenCode Zen 官方直连';
                      },
                    }, [
                      h('strong', null, '🔑 官方 Console API Key 直连'),
                      h('span', null, '直连 opencode.ai/zen/v1 · 4 协议原生互转 · CLI 1.19.3 身份头'),
                    ]),
                  ]),
                  h('div', { class: 'cph-st-form-grid' }, [
                    h('div', { class: 'field' }, [
                      h('label', null, '通道显示名称'),
                      h('input', { class: 'input', value: accForm.value.name, onInput: (e) => { accForm.value.name = e.target.value; }, placeholder: '例如：OpenCode 本地免费引擎' }),
                    ]),
                    accForm.value.mode === 'engine'
                      ? h('div', { class: 'field' }, [
                          h('label', null, '本地引擎地址 (Engine Base URL)'),
                          h('input', { class: 'input mono', value: accForm.value.engineBaseUrl, onInput: (e) => { accForm.value.engineBaseUrl = e.target.value; }, placeholder: 'http://127.0.0.1:18080/v1' }),
                        ])
                      : h('div', { class: 'field' }, [
                          h('label', null, 'Zen Base URL'),
                          h('input', { class: 'input mono', value: accForm.value.baseUrl, onInput: (e) => { accForm.value.baseUrl = e.target.value; }, placeholder: 'https://opencode.ai/zen/v1' }),
                        ]),
                    h('div', { class: 'field cph-st-col-2' }, [
                      h('label', null, accForm.value.mode === 'engine' ? `引擎 server_key${accModalEditingId.value ? '（留空保持原密钥不变）' : ''}` : `官方 Console API Key${accModalEditingId.value ? '（留空保持原密钥不变）' : ''}`),
                      h('input', {
                        type: 'password',
                        class: 'input mono',
                        value: accForm.value.apiKey,
                        onInput: (e) => { accForm.value.apiKey = e.target.value; },
                        placeholder: accForm.value.mode === 'engine' ? '填写 opencode2api config.json 中的 server_keys' : '粘贴从 https://opencode.ai/console 创建的 API Key',
                      }),
                    ]),
                    accForm.value.mode === 'direct'
                      ? h('div', { class: 'field' }, [
                          h('label', null, '上游协议适配'),
                          h('select', { class: 'input', value: accForm.value.upstreamProtocol, onChange: (e) => { accForm.value.upstreamProtocol = e.target.value; } }, [
                            h('option', { value: 'auto' }, '自动按模型适配（推荐，支持 4 协议）'),
                            h('option', { value: 'openai-chat' }, '固定 OpenAI Chat (/chat/completions)'),
                            h('option', { value: 'anthropic-messages' }, '固定 Anthropic Messages (/messages)'),
                            h('option', { value: 'openai-responses' }, '固定 OpenAI Responses (/responses)'),
                            h('option', { value: 'google-gemini' }, '固定 Google Gemini SSE'),
                          ]),
                        ])
                      : null,
                    accForm.value.mode === 'direct'
                      ? h('div', { class: 'field' }, [
                          h('label', null, 'Workspace / Org ID（可选）'),
                          h('input', { class: 'input mono', value: accForm.value.orgId, onInput: (e) => { accForm.value.orgId = e.target.value; }, placeholder: '多工作区账号填写 x-opencode-org-id' }),
                        ])
                      : null,
                    accForm.value.mode === 'direct'
                      ? h('div', { class: 'field cph-st-col-2' }, [
                          h('label', null, '出口代理（官方直连可选绑定全局代理池）'),
                          h('select', {
                            class: 'input',
                            value: accForm.value.proxyMode === 'bound' ? accForm.value.proxyId : '__direct__',
                            onChange: (e) => {
                              const v = e.target.value;
                              if (v === '__direct__') { accForm.value.proxyMode = 'direct'; accForm.value.proxyId = ''; }
                              else { accForm.value.proxyMode = 'bound'; accForm.value.proxyId = v; }
                            },
                          }, [
                            h('option', { value: '__direct__' }, '服务端直连（默认）'),
                            ...proxies.value.map((p) => h('option', { key: p.id, value: p.id }, `${p.label || p.host} (${p.protocol}://${p.host}:${p.port})`)),
                          ]),
                        ])
                      : null,
                    h('div', { class: 'field' }, [
                      h('label', null, '最大并发数'),
                      h('input', { type: 'number', min: 1, max: 100, class: 'input', value: accForm.value.maxConcurrency, onInput: (e) => { accForm.value.maxConcurrency = Number(e.target.value || 5); } }),
                    ]),
                    h('div', { class: 'field' }, [
                      h('label', null, '调度优先级（越小越优先）'),
                      h('input', { type: 'number', class: 'input', value: accForm.value.priority, onInput: (e) => { accForm.value.priority = Number(e.target.value || 100); } }),
                    ]),
                  ]),
                  h('div', { class: 'cph-st-modal-foot' }, [
                    h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, accForm.value.mode === 'engine' ? '引擎模式固定走本机回环直连，不会误走外部代理池' : '保存后将自动触发模型目录同步与探活'),
                    h('div', { class: 'row', style: { gap: '8px' } }, [
                      h('button', { type: 'button', class: 'btn sm', onClick: () => { accModalOpen.value = false; } }, '取消'),
                      h('button', { type: 'button', class: 'btn primary sm', disabled: accModalBusy.value, onClick: saveAccount }, accModalBusy.value ? '保存中...' : '保存通道'),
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
                      h('h3', { class: 'cph-st-modal-title' }, 'OpenCode Zen 极速对话测活'),
                      h('p', { class: 'cph-st-modal-sub' }, '指定通道与协议直发单轮探活，即时验证链路延迟与伪装回复'),
                    ]),
                    h('button', { type: 'button', class: 'btn ghost icon-only', onClick: () => { testOpen.value = false; } }, [h(Icon, { name: 'close', size: 16 })]),
                  ]),
                  h('div', { class: 'cph-st-form-grid' }, [
                    h('div', { class: 'field' }, [
                      h('label', null, '测试通道'),
                      h('select', { class: 'input', value: testForm.value.accountId, onChange: (e) => { testForm.value.accountId = e.target.value; } },
                        accounts.value.map((a) => h('option', { key: a.id, value: a.id }, `${a.name} (${a.mode === 'engine' ? '引擎' : '直连'})`))),
                    ]),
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
                    h('div', { class: 'field' }, [
                      h('label', null, 'Max Tokens'),
                      h('input', { type: 'number', class: 'input', value: testForm.value.maxTokens, onInput: (e) => { testForm.value.maxTokens = Number(e.target.value || 128); } }),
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
                    h('span', { class: 'text-muted', style: { 'font-size': '11.5px' } }, '测活请求标记为 is_test，不污染正式流量统计'),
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
                      h('input', { class: 'input mono', value: addModelForm.value.modelId, onInput: (e) => { addModelForm.value.modelId = e.target.value; }, placeholder: '例如：claude-sonnet-4-5 或 big-pickle' }),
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

          renderPublishModal(R, { open: pubOpen, busy: pubBusy, search: pubSearch, mode: pubMode, selected: pubSelected, models, routedSet, title: 'OpenCode Zen', onSubmit: submitPublish }),
          renderSnippetsModal(R, {
            open: snipOpen,
            tab: snipTab,
            scope: snipScope,
            channelId: 'opencode',
            title: 'OpenCode Zen 客户端接入指南',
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
            onNotify: (m) => emit('notify', m),
          }),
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

  const VALID_TABS = ['accounts', 'models', 'activities', 'reports', 'logs'];

  function classifyModelScopeModel(m) {
    const id = String(m.modelId || '').toLowerCase();
    const c = m.capabilities || {};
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
      watch(() => props.initialTab, (v) => {
        if (VALID_TABS.includes(v) && activeTab.value !== v) activeTab.value = v;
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
      const importForm = ref({ accessToken: '', accountName: '', proxyMode: 'direct', proxyId: '' });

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

      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://zy.alove.top';
      const routedSet = computed(() => buildRoutedModelSet(rtSummary.value.linkedGlobalRoutes));
      const totalQuota = computed(() => {
        const vals = accounts.value.filter((a) => typeof a.remainCredits === 'number' && Number.isFinite(a.remainCredits));
        return vals.length ? Math.round(vals.reduce((s, a) => s + Number(a.remainCredits || 0), 0) * 100) / 100 : null;
      });
      const catCounts = computed(() => {
        const cnt = { all: models.value.length, chat: 0, reasoning: 0, vision: 0, image: 0 };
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
              proxyMode: f.proxyMode === 'bound' && f.proxyId ? 'bound' : 'direct',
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

      async function changeProxy(acc, val) {
        try {
          const proxyMode = val === '__direct__' ? 'direct' : 'bound';
          await api(`/api/channels/${cid.value}/accounts/${acc.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ proxyMode, proxyId: proxyMode === 'bound' ? val : null }),
          });
          emit('notify', `已更新 ${acc.name} 出口代理`);
          await loadAll(true);
        } catch (err) { emit('notify', err.message); }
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
                    h('p', { class: 'cph-st-subtitle' }, '开源大模型与异步生图推理画廊：支持 ms- SDK 推理令牌多行批量探活与 m_session_id 网页魔粒签到双模式'),
                  ]),
                ]),
                h('div', { class: 'cph-st-actions' }, [
                  h('button', { type: 'button', class: wt(['cph-st-ep-btn mono', { copied: copiedKey.value === 'pod' }]), onClick: () => copyEndpoint('pod') }, [
                    h('span', { class: 'k' }, '入口'), h('span', null, `/${cid.value}/v1`), h(Icon, { name: copiedKey.value === 'pod' ? 'check' : 'copy', size: 12 }),
                  ]),
                  h('button', { type: 'button', class: 'cph-st-btn primary', onClick: () => { importOpen.value = true; } }, [h(Icon, { name: 'upload', size: 13 }), ' 批量导入令牌']),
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
                          h('button', { type: 'button', class: wt(['btn sm', config.value.autoCheckinEnabled ? 'success' : '']), onClick: toggleAutoCheckin }, config.value.autoCheckinEnabled ? `✓ 自动签到 ${config.value.checkinCron || '09:25'}` : '开启自动签到'),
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
                        h('button', { type: 'button', class: 'btn primary sm', onClick: () => { importOpen.value = true; } }, [h(Icon, { name: 'plus', size: 12 }), ' 导入令牌 / Cookie']),
                      ]),
                    ]),

                    showPolicy.value && PolicyPanel
                      ? h(PolicyPanel, { channelId: cid.value, config: config.value, onUpdated: (c) => { config.value = c; emit('refresh-sidebar'); }, onNotify: (m, lv) => emit('notify', m, lv) })
                      : null,

                    accounts.value.length === 0
                      ? h('div', { class: 'panel cph-st-empty-card' }, [
                          h('div', { class: 'empty-title' }, `尚未接入 ${isIntl.value ? 'modelscope.ai' : 'modelscope.cn'} 令牌`),
                          h('div', { class: 'empty-desc' }, '支持粘贴单条或多行 ms- SDK 推理令牌 / m_session_id Cookie，自动走代理探活入库。'),
                          h('button', { type: 'button', class: 'btn primary sm', style: { 'margin-top': '10px' }, onClick: () => { importOpen.value = true; } }, '立即导入令牌'),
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
                                  onChange: (e) => changeProxy(acc, e.target.value),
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
                                h('button', { type: 'button', class: 'btn ghost sm', onClick: () => toggleAccount(acc) }, acc.enabled ? '停用' : '启用'),
                                h('button', { type: 'button', class: 'btn ghost sm text-rose', onClick: () => deleteAccount(acc) }, [h(Icon, { name: 'trash', size: 12 })]),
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
                            h('span', { class: 'text-muted', style: { 'font-size': '11px' } }, m.capabilities?.credits || '每日免费额度'),
                            h('div', { class: 'row', style: { gap: '4px', 'margin-left': 'auto' } }, [
                              h('button', { type: 'button', class: 'btn sm', onClick: () => { playgroundModelId.value = m.modelId; playgroundOpen.value = true; } }, [h(Icon, { name: 'play', size: 11 }), cat === 'image' ? ' 生图测' : ' 对话测']),
                              h('button', { type: 'button', class: 'btn ghost sm', onClick: () => openPublish(m.modelId) }, [h(Icon, { name: 'route', size: 11 }), ' /v1']),
                            ]),
                          ]),
                        ]);
                      })),
                    ])
                  : activeTab.value === 'activities'
                    ? (ActPro ? h(ActPro, { channelMeta: props.channelMeta, accounts: accounts.value, config: config.value, onRefresh: () => loadAll(true), onNotify: (m) => emit('notify', m) }) : null)
                    : activeTab.value === 'reports'
                      ? (comps.ReportsTab ? h(comps.ReportsTab, { channelId: cid.value, onNotify: (m) => emit('notify', m) }) : null)
                      : (comps.LogsTab ? h(comps.LogsTab, { channelId: cid.value, onNotify: (m) => emit('notify', m) }) : null),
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
                      h('label', null, '绑定出口代理'),
                      h('select', {
                        class: 'input',
                        value: importForm.value.proxyMode === 'bound' ? importForm.value.proxyId : '__direct__',
                        onChange: (e) => {
                          const v = e.target.value;
                          if (v === '__direct__') { importForm.value.proxyMode = 'direct'; importForm.value.proxyId = ''; }
                          else { importForm.value.proxyMode = 'bound'; importForm.value.proxyId = v; }
                        },
                      }, [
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
            onNotify: (m) => emit('notify', m),
          }),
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
      watch(() => props.initialTab, (v) => {
        if (VALID_TABS.includes(v) && activeTab.value !== v) activeTab.value = v;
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
      const wizForm = ref({ name: '', sessionJson: '', accessKey: '', secretKey: '', securityToken: '', endpoint: '', proxyMode: 'direct', proxyId: '', maxConcurrency: 3 });
      const oauthState = ref({ loginId: '', authorizeUrl: '', callbackUrl: '', hint: '' });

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

      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://zy.alove.top';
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
              proxyMode: f.proxyMode === 'bound' && f.proxyId ? 'bound' : 'direct',
              proxyId: f.proxyMode === 'bound' && f.proxyId ? f.proxyId : null,
            }),
          });
          const ses = res.session || res;
          oauthState.value = {
            loginId: ses.loginId || ses.id || '',
            authorizeUrl: ses.authorizeUrl || ses.url || '',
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
              proxyMode: f.proxyMode === 'bound' && f.proxyId ? 'bound' : 'direct',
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

      async function changeProxy(acc, val) {
        try {
          const proxyMode = val === '__direct__' ? 'direct' : 'bound';
          await api(`/api/channels/codearts/accounts/${acc.id}`, { method: 'PATCH', body: JSON.stringify({ proxyMode, proxyId: proxyMode === 'bound' ? val : null }) });
          emit('notify', `已更新 ${acc.name} 出口代理`);
          await loadAll(true);
        } catch (err) { emit('notify', err.message); }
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
                    h('p', { class: 'cph-st-subtitle' }, '华为云 CodeArts Agent 26.9 专属工程台：OAuth PKCE+DPoP 自动续期 · 多积分包 FEFO 到期可视化 · 0.07x~2.38x 倍率矩阵'),
                  ]),
                ]),
                h('div', { class: 'cph-st-actions' }, [
                  h('button', { type: 'button', class: wt(['cph-st-ep-btn mono', { copied: copiedKey.value === 'pod' }]), onClick: () => copyEndpoint('pod') }, [
                    h('span', { class: 'k' }, '入口'), h('span', null, '/codearts/v1'), h(Icon, { name: copiedKey.value === 'pod' ? 'check' : 'copy', size: 12 }),
                  ]),
                  h('button', { type: 'button', class: 'cph-st-btn primary', disabled: isBusy('act:daily_checkin:all') || accounts.value.length === 0, onClick: () => runActivity('daily_checkin') }, [h(Icon, { name: 'gift', size: 13 }), isBusy('act:daily_checkin:all') ? ' 领取中' : ' 一键签到 +1000']),
                  h('button', { type: 'button', class: 'cph-st-btn', disabled: isBusy('act:get_balance:all') || accounts.value.length === 0, onClick: () => runActivity('get_balance') }, [h(Icon, { name: 'refresh', size: 13 }), ' 刷套餐积分']),
                  h('button', { type: 'button', class: 'cph-st-btn', onClick: () => { wizOpen.value = true; } }, [h(Icon, { name: 'plus', size: 13 }), ' 接入码道']),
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
                          h('button', { type: 'button', class: wt(['btn sm', config.value.autoCheckinEnabled ? 'success' : '']), onClick: toggleAutoCheckin }, config.value.autoCheckinEnabled ? `✓ 自动签到 ${config.value.checkinCron || '09:18'}` : '开启自动签到'),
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
                        h('button', { type: 'button', class: 'btn primary sm', onClick: () => { wizOpen.value = true; } }, [h(Icon, { name: 'plus', size: 12 }), ' 三模式接入凭据']),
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
                              onChange: (e) => changeProxy(acc, e.target.value),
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
                            h('button', { type: 'button', class: 'btn ghost sm', onClick: () => toggleAccount(acc) }, acc.enabled ? '停用' : '启用'),
                            h('button', { type: 'button', class: 'btn ghost sm text-rose', onClick: () => deleteAccount(acc) }, [h(Icon, { name: 'trash', size: 12 })]),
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
                            h('button', { type: 'button', class: 'btn ghost sm', onClick: () => openPublish(m.modelId) }, [h(Icon, { name: 'route', size: 11 }), ' 发布 /v1']),
                          ]),
                        ]);
                      })),
                    ])
                  : activeTab.value === 'activities'
                    ? (ActPro ? h(ActPro, { channelMeta: props.channelMeta, accounts: accounts.value, config: config.value, onRefresh: () => loadAll(true), onNotify: (m) => emit('notify', m) }) : null)
                    : activeTab.value === 'reports'
                      ? (comps.ReportsTab ? h(comps.ReportsTab, { channelId: 'codearts', onNotify: (m) => emit('notify', m) }) : null)
                      : (comps.LogsTab ? h(comps.LogsTab, { channelId: 'codearts', onNotify: (m) => emit('notify', m) }) : null),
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
                        value: wizForm.value.proxyMode === 'bound' ? wizForm.value.proxyId : '__direct__',
                        onChange: (e) => {
                          const v = e.target.value;
                          if (v === '__direct__') { wizForm.value.proxyMode = 'direct'; wizForm.value.proxyId = ''; }
                          else { wizForm.value.proxyMode = 'bound'; wizForm.value.proxyId = v; }
                        },
                      }, [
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
            onNotify: (m) => emit('notify', m),
          }),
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
