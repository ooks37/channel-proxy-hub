import { AddRoute } from './cph-add-route.js?v=1.41.0';
/* ZYAPI Bespoke Pod Studio Views (ModelScope Studio) */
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
 * 1. ModelScope Studio (modelscope-cn)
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
          const capTasks = typeof R.extractCaptchaTasks === 'function'
            ? R.extractCaptchaTasks(res, { channelId: cid.value, activityId: actId, accountId: accountId || '' })
            : [];
          const list = res.results || (res.result ? [res.result] : []);
          let okN = list.filter((r) => r.success && !r.skipped).length;
          if (capTasks.length > 0 && typeof R.resolveCheckinCaptchas === 'function') {
            const capOut = await R.resolveCheckinCaptchas(capTasks, { notify: (m, l) => emit('notify', m, l) });
            okN += capOut.succeeded;
            emit('notify', `签到与滑块核验完成：成功 ${okN}/${Math.max(list.length, capTasks.length)}`, okN > 0 ? 'success' : 'warn');
          } else {
            emit('notify', list.length === 1 ? (list[0].message || (okN ? '执行成功' : '执行失败')) : `批量完成：成功 ${okN}/${list.length}`, okN > 0 ? 'success' : 'error');
          }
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
                      h('h1', { class: 'cph-st-title' }, 'ModelScope 国内魔搭 Studio'),
                      h('span', { class: 'cph-st-chip mono' }, 'modelscope.cn'),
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
                          h('div', { class: 'empty-title' }, '尚未接入 modelscope.cn 令牌'),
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
                      h('h3', { class: 'cph-st-modal-title' }, '批量导入 ModelScope 令牌 (国内版)'),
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

/* Registry dispatcher for bespoke pod frontends */
export function createPodStudioRegistry() {
  const ms = create_ModelScopePodView();
  const map = {
    'modelscope-cn': ms,
  };
  return {
    views: map,
    studioIds: Object.keys(map),
    getPodView(channelId) {
      return map[channelId] || null;
    },
  };
}
