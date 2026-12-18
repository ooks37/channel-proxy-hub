import { createVisibility } from './cph-visibility.js?v=1.16.1';
// Same card anatomy as PodsDirectoryView. Catalog membership is not runtime
// availability. Every non-agent entry can add and manage accounts through the
// loopback Magpie web API (proxied by /api/magpie/console).
const podIds = {
  codex: ['codex'], workbuddy: ['workbuddy-cn'], 'workbuddy-ai': ['workbuddy-intl'],
  zcode: ['zcode-cn', 'zcode-intl'], qoder: ['qoder-intl'], 'qoder-cn': ['qoder-cn'],
  'gemini-web': ['gemini'], 'trae-cn': ['trae'], 'trae-global': ['trae'],
  autoclaw: ['autoclaw-intl'], 'autoclaw-cn': ['autoclaw-cn'], 'doubao-work': ['doubao-work'],
  'kimi-work': ['kimi-work'], stepcode: ['stepcode'], kiro: ['kiro'], raccoon: ['raccoon'],
  loomy: ['loomy'], codearts: ['codearts'], officeace: ['officeace'], 'aws-quick': ['aws-quick'],
  bohrium: ['bohrium'], antigravity: ['antigravity'], modelscope: ['modelscope-cn', 'modelscope-intl'],
  'opencode-zen': ['opencode'],
};
const kinds = { sub: '订阅', plugin: '社区插件', api: 'API 供应商', local: '本地与远程', agent: '使用端', live: '网关账号' };
const aliases = { codex: 'Codex / ChatGPT', 'workbuddy-ai': 'WorkBuddy 国际版', 'qoder-cn': 'Qoder 国内版', 'qoder': 'Qoder 国际版', claude: 'Claude Code', copilot: 'GitHub Copilot' };
const BUILTIN_SUBS = ['claude', 'codex', 'chatgpt-api', 'copilot', 'gemini'];
const LOCAL_PRESETS = ['ollama', 'lmstudio', 'omlx', 'mlx-serve', 'llamacpp', 'gpustack'];
const OPTIONAL_KEY_PRESETS = ['opencode-zen', 'kilo', 'ollama', 'lmstudio', 'omlx', 'mlx-serve', 'llamacpp', 'gpustack', 'google-vertex'];
const BAILIAN_REGIONS = [
  ['cn-beijing', '北京'], ['ap-southeast-1', '新加坡'], ['us-east-1', '弗吉尼亚'],
  ['eu-central-1', '法兰克福'], ['ap-northeast-1', '东京'], ['cn-hongkong', '香港'], ['token-plan', 'Token Plan · 北京'],
];
const methodName = (m) => (m.labels && (m.labels.zh || m.labels['zh-CN'] || m.labels['zh-TW'])) || m.label || (m.type === 'api' ? 'API Key' : '浏览器授权');

export function directoryRows(data, accounts, models) {
  const entries = [
    ...data.subscriptions.map(([id, name, desc, risk]) => ({ kind: 'sub', name: aliases[id] || name, ids: [id], desc, risk })),
    ...data.plugins.map(([pkg, name, ids]) => ({ kind: 'plugin', name, ids, pkg, desc: ids.join(' · ') })),
    ...data.vendors.map(([id, name, group, direct]) => ({ kind: ['vendors', 'relays'].includes(group) ? 'api' : 'local', name, ids: [id], direct,
      desc: group === 'relays' ? '聚合网关' : group === 'vendors' ? '官方预设' : group === 'local' ? '本地推理服务' : '远程 Magpie' })),
    ...data.agents.map(name => ({ kind: 'agent', name, ids: [], desc: '调用网关的客户端，不提供上游模型' })),
  ];
  const known = new Set(entries.flatMap(e => e.ids));
  // Magpie numbers additional providers (openai-2, newres-openai-azure) and
  // names plugin providers (zcode-plugin). Explicit IDs win, then the preset
  // the provider was created from, then the base ID.
  const parent = (id, preset) => {
    const raw = String(id || '');
    if (known.has(raw)) return raw;
    if (preset && known.has(String(preset))) return String(preset);
    for (const re of [/-\d+$/, /-plugin$/]) {
      const base = raw.replace(re, '');
      if (known.has(base)) return base;
    }
    return raw;
  };
  for (const a of accounts) {
    if (!a.provider || known.has(parent(a.provider, a.preset))) continue;
    known.add(a.provider);
    entries.unshift({ kind: 'live', name: a.providerName || a.provider, ids: [a.provider], desc: '当前网关中的其他供应商' });
  }
  return entries.map(e => {
    const rows = accounts.filter(a => e.ids.includes(parent(a.provider, a.preset)));
    const available = models.filter(m => e.ids.includes(parent(m.id.includes('/') ? m.id.split('/')[0] : m.provider)));
    const pods = [...new Set(e.ids.flatMap(id => podIds[id] || []))];
    return { ...e, key: `${e.kind}:${e.pkg || e.ids[0] || e.name}`, rows, pods, available,
      enabled: rows.filter(a => a.on).length, search: [e.name, e.pkg, ...e.ids, ...pods, e.desc].join(' ').toLowerCase() };
  }).sort((a,b) => Number(!!b.rows.length) - Number(!!a.rows.length));
}

/** Flatten the live console providers into the shape directoryRows expects. */
export function providersToAccounts(live) {
  const out = [];
  for (const p of live?.providers || []) {
    const providerName = p.name || p.id;
    const modelsCount = Number(p.modelsCount || 0) || 0;
    const account = p.account;
    const logins = account && Array.isArray(account.logins) ? account.logins : [];
    const preset = p.preset || '';
    if (logins.length) {
      for (const l of logins) out.push({ provider: p.id, providerName, preset, on: !p.off && l.on, kind: 'account', modelsCount,
        label: l.user || account.user || '', user: l.user || account.user || '', agent: l.agent || account.agent || '', plan: l.plan || account.plan || '' });
    } else if (account && account.user) {
      out.push({ provider: p.id, providerName, preset, on: !p.off, kind: 'account', modelsCount, label: account.user, user: account.user, agent: account.agent || '', plan: account.plan || '' });
    } else if (p.keys && p.keys.length) {
      for (const k of p.keys) out.push({ provider: p.id, providerName, preset, on: !p.off && k.on, kind: 'key', modelsCount, label: k.name || k.masked || '', ref: k.id });
    } else if (p.ready || p.key?.set) {
      out.push({ provider: p.id, providerName, preset, on: !p.off && p.ready, kind: 'key', modelsCount, label: p.key?.masked || '' });
    }
  }
  return out;
}

export function createDirectory(R, emit, bridge, ctx) {
  const { ref, computed, createVNode: h, onMounted, nextTick } = R.vue;
  const data = ref(null), error = ref(''), group = ref('all'), search = ref(''), current = ref('');
  const form = ref(blankForm()), keyInputs = ref({}), flow = ref(null), flowValue = ref('');
  const tokenOpen = ref(false), tokenValue = ref(''), localBusy = ref(false), heldDismissed = ref('');
  let timer = null, position;
  const live = ctx.live, state = ctx.state;
  const online = computed(() => !!live.value?.available);
  const busy = () => !!(ctx.busy?.() || localBusy.value);

  function blankForm() {
    return { key: '', endpoint: '', workspace: '', region: 'cn-beijing', project: '', location: 'global', credentials: '', decide: '', address: '' };
  }
  async function load() {
    error.value = '';
    try { data.value = await R.apiFetch('/api/magpie/directory'); }
    catch (err) { error.value = err.message || '目录读取失败'; }
  }
  onMounted(load);

  const entries = computed(() => {
    if (!data.value) return [];
    const accounts = online.value ? providersToAccounts(live.value) : (state.value?.accounts || []);
    return directoryRows(data.value, accounts, state.value?.models || []);
  });
  const visibility = createVisibility(R.vue, 'magpie');
  const query = computed(() => entries.value.filter(e => visibility.visible(e.key) && e.search.includes(search.value.trim().toLowerCase())));

  function select(id) {
    const page = document.querySelector('.magpie-page');
    if (id) position = [window.scrollY, page?.scrollTop, page?.querySelector('.workspace-body')?.scrollTop];
    clearFlow(true);
    current.value = id;
    form.value = blankForm();
    keyInputs.value = {};
    tokenOpen.value = false;
    tokenValue.value = '';
    R.vue.nextTick(() => {
      const root = document.querySelector('.magpie-page');
      window.scrollTo(0, id ? 0 : position?.[0] || 0);
      root?.scrollTo(0, id ? 0 : position?.[1] || 0);
      root?.querySelector('.workspace-body')?.scrollTo(0, id ? 0 : position?.[2] || 0);
    });
  }

  const btn = (label, fn, disabled = false, primary = false) => h('button', { type: 'button', class: 'btn sm' + (primary ? ' primary' : ''), onClick: fn, disabled }, label);
  const muted = label => h('div', { class: 'panel-subtitle' }, label);
  const line = children => h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap', alignItems: 'center' } }, children.filter(Boolean));
  const code = text => h('code', null, String(text ?? ''));
  const link = (label, href) => h('a', { class: 'btn sm', href, target: '_blank', rel: 'noreferrer noopener' }, label);
  const info = (label, children) => h('section', { class: 'panel', style: { display: 'grid', gap: '10px', minWidth: 0 } }, [h('div', { class: 'panel-title' }, label), ...children.filter(Boolean)]);
  const input = (value, placeholder, opts = {}) => h('input', {
    class: 'input', type: opts.type || 'text', autocomplete: opts.autocomplete || 'off', value: value ?? '',
    placeholder: placeholder || '', 'aria-label': opts.label || placeholder || '', style: { flex: '1 1 220px', minWidth: 0 },
    onInput: ev => opts.onInput?.(ev.target.value),
  });
  const status = (on, onLabel = '启用', offLabel = '停用') => h('span', { class: on ? 'text-emerald' : 'text-muted' }, on ? onLabel : offLabel);
  const field = (label, node, hint) => h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap', alignItems: 'center' } }, [
    h('span', { class: 'text-muted', style: { flex: '0 0 96px', fontSize: '12.5px' } }, label), node,
    hint ? h('span', { class: 'text-muted', style: { flexBasis: '100%', fontSize: '12px' } }, hint) : null,
  ]);
  const samePkg = (spec, pkg) => { const s = String(spec || ''); return s === pkg || s.startsWith(pkg + '@'); };

  function liveProviders(e) {
    const ids = e.ids || [];
    const base = id => {
      const raw = String(id || '');
      if (ids.includes(raw)) return raw;
      for (const re of [/-\d+$/, /-plugin$/]) {
        const stripped = raw.replace(re, '');
        if (ids.includes(stripped)) return stripped;
      }
      return raw;
    };
    return (live.value?.providers || []).filter(p => ids.includes(base(p.id)) || (p.preset && ids.includes(p.preset)));
  }
  function pluginProvidersFor(e) {
    const list = live.value?.pluginProviders || [];
    return list.filter(pp => {
      const pid = String(pp.id || '').replace(/-plugin$/, '');
      const wanted = e.pkg || specFor(e);
      return (pp.id && e.ids.includes(pp.id)) || (pp.pid && e.ids.includes(pp.pid)) || e.ids.includes(pid)
        || (wanted && samePkg(pp.spec, wanted));
    });
  }
  const catalogSpecs = () => new Set((data.value?.plugins || []).map(([pkg]) => pkg));
  // Magpie withdrew antigravity's dedicated plugin and points users at the
  // agy plugins instead; they are the ones present in the community catalog.
  const ALTERNATE_SPECS = { antigravity: ['@magpie-community/opencode-agy-tui-auth', '@magpie-community/opencode-agy-cli-auth'] };
  function specFor(e) {
    if (e.pkg) return e.pkg;
    const id = e.ids[0];
    const known = catalogSpecs();
    const moved = live.value?.movesTo?.[id];
    if (moved && known.has(moved)) return moved;
    const found = (data.value?.plugins || []).find(([, , ids]) => ids.includes(id));
    if (found) return found[0];
    return '';
  }
  function alternatePlugins(e) {
    const id = e.ids[0];
    if (specFor(e)) return [];
    const known = catalogSpecs();
    const names = ALTERNATE_SPECS[id] || [];
    return (data.value?.plugins || []).filter(([pkg, , ids]) => names.includes(pkg) || ids.some(x => x.startsWith(id + '-')));
  }
  function installedFor(spec) {
    if (!spec) return null;
    return (live.value?.installed || []).find(p => samePkg(p.spec, spec)) || null;
  }
  function installedForEntry(e) { return installedFor(specFor(e)); }
  function isBuiltinSub(e) {
    return e.kind === 'sub' && BUILTIN_SUBS.includes(e.ids[0]) && !pluginProvidersFor(e).length && !live.value?.movesTo?.[e.ids[0]];
  }
  function accountProvider(p) { return Boolean(p.account) || ['claude', 'codex', 'chatgpt-api', 'copilot', 'gemini'].includes(p.id); }

  const presetOf = id => (live.value?.presets || []).find(p => p.id === id) || {};
  function presetKind(e) {
    if (e.direct && !['azure', 'remote-magpie', 'bailian-decision', 'cloudflare-jev', 'google-vertex'].includes(e.ids[0])) return 'key';
    return 'special';
  }

  async function act(body, okText) {
    try {
      const res = await ctx.act(body);
      if (okText) emit('notify', okText);
      return res;
    }
    catch (err) {
      emit('notify', err.message || '操作未完成', 'error');
      throw err;
    }
  }
  function removeProvider(p) {
    if (!window.confirm(`移除供应商「${p.name || p.id}」？正在使用它的请求可能中断。`)) return;
    act({ action: 'provider.delete', provider: p.id }, '已移除供应商').catch(() => {});
  }
  function removeKey(p, k) {
    if (!window.confirm(`移除该 Key（${k.masked || k.name || k.id}）？`)) return;
    act({ action: 'key.remove', provider: p.id, ref: k.id }, '已移除 Key').catch(() => {});
  }
  function forgetLogin(agent, user) {
    if (!window.confirm(`退出账号「${user}」？该账号的登录会从 Magpie 中移除。`)) return;
    act({ action: 'account.forget', agent, user }, '已退出账号').catch(() => {});
  }
  function addKey(p) {
    const secret = String(keyInputs.value[p.id] || '').trim();
    if (!secret) return;
    act({ action: 'key.add', provider: p.id, apiKey: secret }, '已添加 Key').then(() => {
      keyInputs.value = { ...keyInputs.value, [p.id]: '' };
    }).catch(() => {});
  }

  function flowPanel() {
    const f = flow.value;
    if (!f) return null;
    const title = f.kind === 'plugin' ? `插件登录 · ${f.methodLabel || ''}` : `订阅登录 · ${f.agent || ''}`;
    const children = [];
    if (f.step === 'starting') children.push(muted('正在启动登录…'));
    if (f.error) children.push(h('div', { role: 'alert', class: 'text-muted' }, f.error));
    if (f.step === 'prompt' && f.prompt) {
      children.push(muted(f.prompt.message || '请输入插件要求的信息'));
      if (f.prompt.type === 'select') {
        children.push(line((f.prompt.options || []).map(o => btn(
          (o.labels && (o.labels.zh || o.labels['zh-CN'])) || o.label || o.value,
          () => answerPrompt(o.value), busy()))));
      } else {
        children.push(line([
          input(flowValue.value, f.prompt.placeholder || '', { type: f.prompt.type === 'password' ? 'password' : 'text', onInput: v => flowValue.value = v }),
          btn('继续', () => answerPrompt(flowValue.value), busy() || !String(flowValue.value || '').trim(), true),
        ]));
      }
    } else if (f.step === 'key') {
      children.push(line([
        input(flowValue.value, f.methodPlaceholder || 'API Key', { type: 'password', autocomplete: 'new-password', onInput: v => flowValue.value = v }),
        btn('保存 API Key', () => submitPluginKey(), busy() || !String(flowValue.value || '').trim(), true),
      ]));
    } else if (f.step === 'waiting' && f.signin) {
      const s = f.signin;
      if (s.instructions) children.push(muted(s.instructions));
      if (s.installing) children.push(muted(`正在安装登录所需 CLI：${s.installing}`));
      if (s.code) children.push(line([h('strong', { class: 'mono' }, s.code), btn('复制验证码', () => bridge.copy(s.code, '验证码'))]));
      if (s.url) children.push(line([
        h('code', { class: 'mono', style: { flex: '1 1 240px', overflowWrap: 'anywhere' } }, s.url),
        btn('复制链接', () => bridge.copy(s.url, '登录链接')),
        h('a', { class: 'btn sm', href: s.url, target: '_blank', rel: 'noreferrer noopener' }, '打开链接'),
      ]));
      if (s.keysURL) children.push(line([link('打开密钥页', s.keysURL)]));
      if (s.pasteCallback || s.pasteCode || s.pasteKey) {
        const label = s.pasteCode ? '粘贴授权码' : s.pasteKey ? '粘贴 API Key' : '粘贴回调地址或授权码';
        children.push(line([
          input(flowValue.value, label, { type: s.pasteKey ? 'password' : 'text', onInput: v => flowValue.value = v }),
          btn('完成登录', () => submitCallback(), busy() || !String(flowValue.value || '').trim(), true),
        ]));
      }
      if (s.callbackBlocked) children.push(muted('服务器无法打开登录回调端口，请复制浏览器最终地址并粘贴到上方完成登录。'));
      children.push(line([btn('取消登录', () => clearFlow(true))]));
    } else if (f.step === 'failed') {
      children.push(line([btn('重试', () => retryFlow(), busy(), true), btn('关闭', () => clearFlow(true))]));
    } else if (f.step === 'promptError') {
      children.push(line([btn('关闭', () => clearFlow(true))]));
    } else if (f.step === 'done') {
      children.push(muted('登录完成，正在刷新账号…'));
    }
    if (!children.length) children.push(muted('等待登录状态…'));
    return h('section', { class: 'panel', style: { display: 'grid', gap: '10px', borderColor: 'var(--border)' } }, [
      h('div', { class: 'panel-title' }, title), ...children,
    ]);
  }
  function clearFlow(cancelServer) {
    clearTimeout(timer);
    timer = null;
    const f = flow.value;
    flow.value = null;
    flowValue.value = '';
    if (cancelServer && f?.signin?.id) ctx.request({ action: 'signin.cancel', id: f.signin.id }).catch(() => {});
  }
  function pollFlow() {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const f = flow.value;
      if (!f?.signin?.id) return;
      if (f.signin.state !== 'waiting' && f.signin.state !== 'installing') return;
      try {
        const res = await ctx.request({ action: 'signin.status', id: f.signin.id });
        if (flow.value !== f) return;
        f.misses = 0;
        if (res.signin) {
          f.signin = res.signin;
          if (res.signin.state === 'done') {
            emit('notify', '账号已添加');
            clearFlow(false);
            await ctx.refresh();
            return;
          }
          if (res.signin.state === 'failed' || res.signin.state === 'canceled') {
            f.step = 'failed';
            f.error = res.signin.error || (res.signin.state === 'canceled' ? '登录已取消' : '登录未完成');
            return;
          }
        }
      }
      catch (err) {
        if (flow.value !== f) return;
        // A finished sign-in disappears from Magpie once its account is saved.
        if (/没有该对象/.test(err.message || '')) {
          emit('notify', '登录会话已结束，正在刷新账号');
          clearFlow(false);
          await ctx.refresh();
          return;
        }
        f.misses = (f.misses || 0) + 1;
        if (f.misses >= 3) {
          f.step = 'failed';
          f.error = err.message || '无法读取登录状态';
          return;
        }
      }
      if (flow.value === f) pollFlow();
    }, 1500);
  }
  async function startBuiltin(agent, site) {
    clearFlow(true);
    flowValue.value = '';
    flow.value = { kind: 'builtin', agent, site: site || '', step: 'starting', signin: null, error: '' };
    try {
      const res = await ctx.request({ action: 'signin.start', agent, site });
      if (!flow.value) return;
      flow.value.signin = res.signin;
      flow.value.step = 'waiting';
      pollFlow();
    }
    catch (err) {
      if (flow.value) { flow.value.step = 'failed'; flow.value.error = err.message || '无法启动登录'; }
    }
  }
  function retryFlow() {
    const f = flow.value;
    if (!f) return;
    if (f.kind === 'builtin') startBuiltin(f.agent, f.site);
    else if (f.provider && Number.isInteger(f.method)) startPlugin(f.provider, f.method, f.methodLabel);
  }
  async function startPlugin(pp, index, label) {
    clearFlow(true);
    flowValue.value = '';
    const m = (pp.methods || [])[index] || {};
    const f = { kind: 'plugin', provider: pp, pid: pp.pid, spec: pp.spec, method: index, methodType: m.type,
      methodLabel: label || methodName(m), methodPlaceholder: m.placeholder || '', keyless: !!m.keyless, keyAsked: !!m.keyAsked,
      inputs: {}, step: 'starting', prompt: null, signin: null, error: '' };
    flow.value = f;
    try {
      const res = await ctx.request({ action: 'plugin.prompt', pid: pp.pid, method: index, inputs: {} });
      if (flow.value !== f) return;
      if (res.error) { f.step = 'promptError'; f.error = res.error; return; }
      if (res.prompt) { f.prompt = res.prompt; f.inputs = res.inputs || {}; f.step = 'prompt'; return; }
      if (m.type === 'api' && !m.keyless && !m.keyAsked) { f.step = 'key'; return; }
      await pluginSignin(f, '');
    }
    catch (err) { if (flow.value === f) { f.step = 'failed'; f.error = err.message || '无法启动插件登录'; } }
  }
  async function answerPrompt(value) {
    const f = flow.value;
    if (!f?.prompt) return;
    const v = String(value ?? '').trim();
    if (!v) return;
    try {
      const res = await ctx.request({ action: 'plugin.prompt', pid: f.pid, method: f.method, inputs: f.inputs, key: f.prompt.key, value: v });
      if (flow.value !== f) return;
      if (res.error) { f.error = res.error; return; }
      f.inputs = res.inputs || f.inputs;
      flowValue.value = '';
      if (res.prompt) { f.prompt = res.prompt; f.step = 'prompt'; return; }
      f.prompt = null;
      if (f.methodType === 'api' && !f.keyless && !f.keyAsked) { f.step = 'key'; return; }
      await pluginSignin(f, '');
    }
    catch (err) { if (flow.value === f) f.error = err.message || '回答未提交'; }
  }
  async function submitPluginKey() {
    const f = flow.value;
    if (!f) return;
    const key = String(flowValue.value || '').trim();
    if (!key) return;
    flowValue.value = '';
    await pluginSignin(f, key);
  }
  async function pluginSignin(f, key) {
    f.step = 'starting';
    f.error = '';
    try {
      const payload = { action: 'plugin.signin', pid: f.pid, method: f.method, inputs: f.inputs };
      if (key) payload.key = key;
      const res = await ctx.request(payload);
      if (flow.value !== f) return;
      if (res.done) {
        emit('notify', '账号已添加');
        clearFlow(false);
        await ctx.refresh();
        return;
      }
      f.signin = res.signin;
      if (res.signin?.state === 'failed' || res.signin?.state === 'canceled') {
        f.step = 'failed';
        f.error = res.signin.error || '插件登录未完成';
        return;
      }
      f.step = 'waiting';
      pollFlow();
    }
    catch (err) { if (flow.value === f) { f.step = 'failed'; f.error = err.message || '插件登录未完成'; } }
  }
  async function submitCallback() {
    const f = flow.value;
    if (!f?.signin?.id) return;
    const value = String(flowValue.value || '').trim();
    if (!value) return;
    try {
      await ctx.request({ action: 'signin.callback', id: f.signin.id, url: value });
      if (flow.value === f) { flowValue.value = ''; f.error = ''; }
    }
    catch (err) { if (flow.value === f) f.error = err.message || '授权码未提交'; }
  }

  function vendorAddPanel(e) {
    if (!online.value || e.kind === 'live') return null;
    const id = e.ids[0];
    const preset = presetOf(id);
    const formPanel = [];
    const keyField = (required = true, placeholder) => field('API Key', input(form.value.key, placeholder || '供应商 API Key', {
      type: 'password', autocomplete: 'new-password', onInput: v => form.value.key = v,
    }), required ? null : '可选：免费或本地模型可留空');
    if (id === 'azure') {
      formPanel.push(field('端点', input(form.value.endpoint, preset.endpoint || 'https://<resource>.openai.azure.com', { onInput: v => form.value.endpoint = v }), preset.endpointHint || 'Azure 门户的资源端点'));
      formPanel.push(keyField(true));
    } else if (id === 'remote-magpie') {
      formPanel.push(field('地址', input(form.value.endpoint, preset.endpoint || 'http://192.168.1.20:3425', { onInput: v => form.value.endpoint = v }), '另一台电脑上 Magpie 的局域网共享地址和网关 Key'));
      formPanel.push(keyField(true));
    } else if (id === 'bailian-decision') {
      formPanel.push(field('区域', h('select', { class: 'select', onChange: ev => form.value.region = ev.target.value }, BAILIAN_REGIONS.map(([rid, name]) => h('option', { value: rid, selected: form.value.region === rid }, name))), '百炼工作空间所在区域'));
      if (form.value.region !== 'token-plan') formPanel.push(field('Workspace', input(form.value.workspace, 'ws-…，百炼控制台', { onInput: v => form.value.workspace = v }), '该 API Key 所属的 Workspace ID'));
      formPanel.push(keyField(true));
    } else if (id === 'cloudflare-jev') {
      formPanel.push(field('Jev 地址', input(form.value.decide, preset.decide || 'https://api.cloudflare.com/client/v4/accounts/<id>/ai/run', { onInput: v => form.value.decide = v }), '留空使用预设地址'));
      formPanel.push(keyField(true));
    } else if (id === 'google-vertex') {
      formPanel.push(field('项目 ID', input(form.value.project, 'my-gcp-project', { onInput: v => form.value.project = v }), 'Google Cloud 项目 ID；只填 API Key 时可留空'));
      formPanel.push(field('区域', input(form.value.location, 'global', { onInput: v => form.value.location = v })));
      formPanel.push(field('凭据文件', input(form.value.credentials, '/var/lib/zyapi-magpie/vertex.json（可选）', { onInput: v => form.value.credentials = v }), '服务账号 JSON 的服务器绝对路径'));
      formPanel.push(keyField(false, 'Vertex API Key（可选）'));
    } else if (LOCAL_PRESETS.includes(id)) {
      formPanel.push(field('服务地址', input(form.value.address, preset.chat ? preset.chat.replace(/\/v1\/?$/, '') : 'http://localhost', { onInput: v => form.value.address = v }), '留空使用预设的本机地址'));
      formPanel.push(keyField(false, '本地服务 API Key（可留空）'));
    } else {
      formPanel.push(keyField(!OPTIONAL_KEY_PRESETS.includes(id), OPTIONAL_KEY_PRESETS.includes(id) ? 'API Key（可留空）' : undefined));
    }
    const submit = () => act({
      action: 'provider.save', preset: id, apiKey: form.value.key,
      endpoint: id === 'cloudflare-jev' ? form.value.decide : form.value.endpoint,
      workspace: form.value.workspace, region: form.value.region, project: form.value.project,
      location: form.value.location, credentials: form.value.credentials, decide: form.value.decide,
      address: form.value.address,
    }, '已添加账号').then(() => { form.value = blankForm(); }).catch(() => {});
    return info(`添加 ${e.name} 账号`, [
      ...formPanel,
      line([btn('添加账号', submit, busy() || (id === 'azure' && !form.value.endpoint.trim()) || (id === 'remote-magpie' && !form.value.endpoint.trim()) || (id === 'bailian-decision' && form.value.region !== 'token-plan' && !form.value.workspace.trim()) || (id === 'google-vertex' && !form.value.project.trim() && !form.value.key.trim()) || (!OPTIONAL_KEY_PRESETS.includes(id) && !form.value.key.trim()), true)]),
      preset.website || preset.keysUrl ? line([preset.website && link('供应商文档', preset.website), preset.keysUrl && link('获取 API Key', preset.keysUrl)]) : null,
    ]);
  }

  function providerManagement(e) {
    const rows = liveProviders(e);
    if (!rows.length) return [];
    return rows.map(p => {
      const keyRows = (p.keys || []).map(k => line([
        code(k.masked), k.name, status(k.on), k.active ? h('span', { class: 'text-muted' }, '当前') : null,
        btn(k.on ? '停用' : '启用', () => act({ action: 'key.toggle', provider: p.id, ref: k.id, on: !k.on }, '已更新 Key').catch(() => {}), busy()),
        btn('移除', () => removeKey(p, k), busy()),
      ]));
      const logins = p.account ? (p.account.logins && p.account.logins.length ? p.account.logins : [{ agent: p.account.agent, user: p.account.user, plan: p.account.plan, on: true, active: true }]) : [];
      const accountRows = logins.filter(l => l.user).map(l => {
        const agent = l.agent || p.account.agent;
        const apiKeyLogin = /^API key /.test(l.user);
        return line([
          h('strong', null, l.user), code(agent), l.plan || '', status(!p.off && l.on), l.active ? h('span', { class: 'text-muted' }, '当前') : null,
          !l.active ? btn('设为当前', () => act({ action: 'account.switch', agent, user: l.user }, '已切换账号').catch(() => {}), busy()) : null,
          btn(l.on ? '停用' : '启用', () => act({ action: 'account.toggle', agent, user: l.user, on: !l.on }, '已更新账号').catch(() => {}), busy()),
          btn(apiKeyLogin ? '移除 Key' : '退出登录', () => forgetLogin(agent, l.user), busy()),
        ]);
      });
      const keyInput = !p.account
        ? line([
          input(keyInputs.value[p.id] || '', '再添加一个 Key', { type: 'password', autocomplete: 'new-password', onInput: v => keyInputs.value = { ...keyInputs.value, [p.id]: v } }),
          btn('添加 Key', () => addKey(p), busy() || !String(keyInputs.value[p.id] || '').trim()),
        ])
        : null;
      return info(p.name || p.id, [
        line([code(p.id), p.preset ? h('span', { class: 'text-muted' }, p.preset) : null,
          status(!p.off), muted(`${p.modelsCount} 个模型`),
          btn(p.off ? '启用供应商' : '停用供应商', () => act({ action: 'provider.toggle', provider: p.id, on: p.off }, '已更新供应商').catch(() => {}), busy()),
          btn('刷新模型', () => act({ action: 'provider.refresh', provider: p.id }, '正在刷新模型').catch(() => {}), busy()),
          !accountProvider(p) ? btn('移除供应商', () => removeProvider(p), busy()) : null]),
        ...keyRows,
        ...accountRows,
        keyInput,
        p.account && !logins.length ? muted('已登录，但 Magpie 没有列出账号名。') : null,
        p.account ? null : muted(p.key?.set ? `已保存 Key ${p.key.masked || ''}` : (p.key?.optional ? '该供应商可不使用 Key。' : '尚未保存 Key。')),
      ]);
    });
  }

  function builtinSignInPanel(e) {
    const id = e.ids[0];
    const children = [muted('使用供应商官方页面授权，账号保存在服务器上的 Magpie 中。服务器不会打开浏览器，请复制链接到本机完成。')];
    if (e.risk) children.push(muted('官方标注该订阅存在账号限制风险，请先核对服务条款。'));
    if (id === 'codex') {
      children.push(line([
        btn('浏览器授权', () => startBuiltin('codex', ''), busy(), true),
        btn('设备码登录', () => startBuiltin('codex', 'device'), busy()),
      ]));
    } else if (id === 'claude') {
      children.push(line([btn('开始授权', () => startBuiltin('claude', ''), busy(), true), btn(tokenOpen.value ? '收起 Setup Token' : '使用 Setup Token', () => { tokenOpen.value = !tokenOpen.value; }, busy())]));
      if (tokenOpen.value) children.push(line([
        input(tokenValue.value, 'sk-ant-oat…', { type: 'password', autocomplete: 'new-password', onInput: v => tokenValue.value = v }),
        btn('保存 Token', () => act({ action: 'signin.claudeToken', token: tokenValue.value.trim() }, '账号已添加').then(() => { tokenOpen.value = false; tokenValue.value = ''; }).catch(() => {}), busy() || !tokenValue.value.trim(), true),
      ]));
    } else {
      children.push(line([btn('开始授权', () => startBuiltin(id, ''), busy(), true)]));
    }
    if (flow.value?.kind === 'builtin' && flow.value.agent === id) children.push(flowPanel());
    return info('订阅授权', children);
  }

  function installControls(spec, e) {
    const installed = installedFor(spec);
    if (installed) return [];
    const held = (() => {
      if (heldDismissed.value === spec) return null;
      const last = live.value?.history?.[0];
      return last?.held && samePkg(last.held.spec, spec) ? last.held : null;
    })();
    const children = [
      line([h('span', { class: 'text-muted' }, '插件包'), code(spec), link('资料', 'https://www.npmjs.com/package/' + spec)]),
      muted('此服务来自社区插件目录，需在服务器的 Magpie 环境安装后按其要求授权。安装的是固定目录中的包，不会执行任意地址的代码。'),
    ];
    if (live.value?.job) children.push(muted(`${live.value.job.label}进行中…`));
    if (held) {
      children.push(muted(`插件检查发现 ${held.report.warns} 项告警，请确认后继续：`));
      children.push(h('div', { style: { display: 'grid', gap: '4px', maxHeight: '220px', overflow: 'auto' } },
        (held.report.findings || []).slice(0, 12).map(f => h('div', { class: 'text-muted', style: { fontSize: '12px', overflowWrap: 'anywhere' } },
          `${f.level === 'warn' ? '告警' : '提示'} · ${f.file || ''}${f.line ? ':' + f.line : ''} · ${f.text || ''}`))));
      children.push(line([btn('仍然安装', () => { heldDismissed.value = ''; act({ action: 'plugin.add', spec, seen: held.report.warns }, '正在安装插件').catch(() => {}); }, busy(), true),
        btn('取消', () => { heldDismissed.value = spec; }, busy())]));
    } else {
      children.push(line([btn(e.kind === 'plugin' ? '安装插件' : '安装配套插件', () => act({ action: 'plugin.add', spec, seen: 0 }, '正在安装插件').catch(() => {}), busy(), true)]));
    }
    return [info(e.kind === 'plugin' ? '安装社区插件' : '配套插件', children)];
  }

  function pluginMethods(pp) {
    const rows = [];
    rows.push(h('div', { class: 'panel-title' }, pp.name || pp.spec));
    if (pp.signedIn) rows.push(muted('该插件已有账号登录。'));
    if (pp.riskNote) rows.push(muted(pp.riskNote));
    const methods = pp.methods || [];
    rows.push(line(methods.map((m, i) => btn(methodName(m), () => startPlugin(pp, i), busy()))));
    if (!methods.length) rows.push(muted('该插件没有提供可用的登录方式。'));
    if (flow.value?.kind === 'plugin' && flow.value.pid === pp.pid) rows.push(flowPanel());
    return h('section', { class: 'panel', style: { display: 'grid', gap: '8px' } }, rows);
  }

  function subscriptionPanel(e) {
    if (isBuiltinSub(e)) return [builtinSignInPanel(e)];
    const spec = specFor(e);
    const installed = installedFor(spec);
    const pps = pluginProvidersFor(e);
    const children = [];
    if (e.risk) children.push(muted('官方标注该订阅存在账号限制风险，请先核对服务条款。'));
    if (installed) {
      children.push(line([muted(`已安装 ${spec}`), btn('卸载插件', () => { if (window.confirm(`卸载插件「${spec}」？`)) act({ action: 'plugin.remove', spec }, '正在卸载插件').catch(() => {}); }, busy())]));
    } else if (spec) {
      children.push(...installControls(spec, e));
    } else {
      children.push(muted('该订阅在此 Magpie 版本中由插件提供，但目录里没有找到可用插件包。'));
    }
    if (pps.length) children.push(...pps.map(pp => pluginMethods(pp)));
    const alternates = alternatePlugins(e);
    if (alternates.length) {
      children.push(muted('Magpie 已撤回该订阅的旧配套插件，改由以下插件接入：'));
      for (const [pkg, name, ids] of alternates) {
        children.push(...pluginPanel({ ...e, kind: 'plugin', name, ids, pkg, desc: ids.join(' · ') }, pkg));
      }
    }
    if (flow.value?.kind === 'plugin' && !pps.some(pp => pp.pid === flow.value.pid)) children.push(flowPanel());
    return [info('订阅授权', children), ...providerManagement(e)];
  }

  function pluginPanel(e, pkg) {
    const spec = pkg || e.pkg;
    const installed = installedFor(spec);
    const ref = installed?.spec || spec;
    const pps = pluginProvidersFor(e);
    const children = [
      line([h('span', { class: 'text-muted' }, '插件包'), code(spec), link('npm 资料', 'https://www.npmjs.com/package/' + spec)]),
    ];
    if (installed) {
      children.push(line([status(!installed.off, '已安装', '已停用'), installed.version ? code('v' + installed.version) : null,
        installed.latest && installed.latest !== installed.version ? muted(`可更新 ${installed.latest}`) : null,
        btn(installed.off ? '启用插件' : '停用插件', () => act({ action: 'plugin.toggle', spec: ref, off: !installed.off }, '插件状态已更新').catch(() => {}), busy()),
        btn('卸载插件', () => { if (window.confirm(`卸载插件「${spec}」？其账号登录也会停止。`)) act({ action: 'plugin.remove', spec: ref }, '正在卸载插件').catch(() => {}); }, busy())]));
      if (installed.error) children.push(muted('插件加载失败：' + installed.error));
    } else {
      children.push(...installControls(spec, e));
    }
    if (pps.length) children.push(...pps.map(pp => pluginMethods(pp)));
    else if (installed?.off) children.push(muted('插件已停用，启用后即可添加账号。'));
    else if (installed && !installed.error) children.push(muted('该插件不提供独立的账号登录入口；安装后它会作为网关组件生效。'));
    const sections = [info('社区插件', children)];
    if (e.pkg) sections.push(...providerManagement(e));
    return sections;
  }

  function agentInfo(e) {
    const base = location.origin;
    return info('使用 ZYAPI 网关', [
      muted('这是调用模型的客户端，不是上游账号。根据客户端支持的协议配置地址，使用 ZYAPI 网关密钥，而非后台密码。'),
      line([h('span', { class: 'text-muted' }, 'OpenAI 兼容地址'), code(base + '/v1'), btn('复制', () => bridge.copy(base + '/v1', '地址'))]),
      line([h('span', { class: 'text-muted' }, 'Anthropic 兼容根地址'), code(base), btn('复制', () => bridge.copy(base, '地址'))]),
      line([h('a', { class: 'btn sm', href: '#settings/keys' }, '管理网关密钥'), link('官方客户端文档', 'https://usemagpie.ai/docs/zh/start')]),
    ]);
  }

  function detail(e) {
    const back = line([btn('返回反代专区', () => select('')), h('strong', null, e.name), muted(kinds[e.kind] || '网关账号')]);
    if (e.kind === 'agent') return [back, agentInfo(e)];
    const sections = [];
    if (e.kind === 'sub') sections.push(...subscriptionPanel(e));
    else if (e.kind === 'plugin') sections.push(...pluginPanel(e));
    else if (e.kind === 'api' || e.kind === 'local') {
      if (online.value) sections.push(vendorAddPanel(e));
      const managed = providerManagement(e);
      sections.push(...managed);
      if (!managed.length) sections.push(info('当前账号', [muted(online.value ? '当前网关没有该供应商的账号。' : 'Magpie 账号接口未连接，无法读取账号。')]));
    } else {
      sections.push(...providerManagement(e));
    }
    if (e.pods.length) sections.push(info('ZYAPI 原生分舱', [muted('与 Magpie 账号分开管理，不会自动迁移。'), line(e.pods.map(id => btn('进入 ' + id, () => emit('open-channel', id, 'accounts'))))]));
    return [back, ...sections.filter(Boolean)];
  }

  function card(e) {
    const agent = e.kind === 'agent';
    const brand = e.pods.length ? R.getChannelBrand(e.pods[0]) : null;
    const installed = e.kind === 'plugin' ? installedForEntry(e) : null;
    const statusText = agent ? '使用端' : e.rows.length ? e.enabled ? '已启用' : '已停用' : !online.value ? '状态未知' : e.kind === 'plugin' ? (installed ? '已安装' : '未安装') : '未接入';
    const action = agent ? '接入说明' : e.rows.length ? '管理账号' : e.kind === 'plugin' ? (installed ? '管理插件' : '安装插件') : e.kind === 'sub' ? '授权登录' : '添加账号';
    const color = brand?.color || ({ sub: '#475569', plugin: '#0f766e', api: '#245d92', local: '#76512b', agent: '#526377', live: '#526377' }[e.kind] || '#475569');
    return h('button', { key: e.key, type: 'button', class: 'pod-tile', style: { '--tile-accent': color }, onClick: () => select(e.key), title: e.name }, [
      h('div', { class: 'pod-tile-head' }, [h('div', { class: 'pod-tile-id' }, [
        h('div', { class: 'ch-badge', style: { color, background: brand?.bg || 'var(--surface-subtle)', borderColor: brand?.border || 'var(--border)', flexShrink: 0 } }, brand?.icon || Array.from(e.name).slice(0,2).join('').toUpperCase()),
        h('div', null, [h('div', { class: 'pod-tile-name' }, e.name), h('div', { class: 'pod-tile-domain mono' }, agent ? 'Agent' : e.ids[0])])]),
        h('span', { class: 'text-muted', style: { fontSize: '11px', flexShrink: 0 } }, kinds[e.kind] || '其他')]),
      h('div', { class: 'pod-tile-desc' }, e.desc),
      !agent && h('div', { class: 'pod-tile-metrics' }, [['启用账号', online.value ? `${e.enabled}/${e.rows.length}` : '—'], ['网关模型', online.value ? e.available.length : '—'], ['接入方式', e.kind === 'sub' ? '授权' : e.kind === 'plugin' ? '插件' : e.direct ? 'Key' : '配置']].map(([label, value]) => h('div', { class: 'pod-metric' }, [h('span', { class: 'pod-metric-k' }, label), h('span', { class: 'pod-metric-v' }, String(value))]))),
      h('div', { class: 'pod-tile-foot' }, [h('span', { class: e.enabled ? 'text-emerald' : 'text-muted' }, statusText), h('span', { class: 'pod-tile-enter' }, [action, h(R.Icon, { name: 'arrow-right', size: 12 })])]),
    ]);
  }

  function render() {
    if (!data.value) return [line([muted(error.value || '正在加载客户端目录…'), error.value && btn('重试', load)])];
    const st = state.value || {};
    const lv = live.value || {};
    const item = entries.value.find(e => e.key === current.value);
    const summary = line([
      muted(lv.available ? `账号接口在线 · ${(lv.providers || []).length} 个供应商 · ${(lv.installed || []).length} 个插件` : (lv.error || '账号接口未连接 · 浏览支持目录')),
      h(visibility.Manager, { items: entries.value.filter(e => (group.value === 'agent') === (e.kind === 'agent')).map(e => ({id: e.key, name: e.name, note: [kinds[e.kind], ...e.ids].join(' · ')})) }),
      btn('刷新状态', ctx.refresh, busy()), btn('服务管理', () => bridge.tab.value = 'service'),
    ]);
    const last = (lv.history || [])[0];
    const notice = lv.job ? muted(lv.job.label + '进行中…') : last ? muted(`${last.label} · ${last.detail}`) : (!lv.available && lv.error ? muted(lv.error) : null);
    if (item) return [summary, notice, ...detail(item)];
    const tabs = [['all', '全部反代'], ['connected', '已接入'], ...Object.entries(kinds)];
    const matches = id => query.value.filter(e => id === 'all' ? e.kind !== 'agent' : id === 'connected' ? !!e.rows.length : e.kind === id);
    const list = matches(group.value);
    return [summary, notice,
      muted(group.value === 'agent' ? '使用端调用网关，不提供模型。列表不代表服务器安装了这些客户端。' : '按接入方式列出，同一平台可能有多种入口。账号与模型数来自服务器上的 Magpie，未接入的条目仅表示目录支持。'),
      h('div', { class: 'row', style: { justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } }, [
        h('div', { class: 'segmented', style: { maxWidth: '100%', flexWrap: 'wrap', height: 'auto' } }, tabs.map(([id, label]) => h('button', {
          type: 'button', class: 'seg-btn' + (group.value === id ? ' active' : ''), 'aria-pressed': group.value === id, onClick: () => { group.value = id; },
        }, [label, h('span', { class: 'seg-count' }, String(matches(id).length))]))),
        h('div', { class: 'search-box', style: { maxWidth: '100%' } }, [h(R.Icon, { name: 'search', size: 14, class: 'search-icon' }), h('input', { type: 'search', class: 'input', value: search.value, placeholder: '搜索名称、标识或插件包', 'aria-label': '搜索反代项目', onInput: ev => { search.value = ev.target.value; } })]),
      ]),
      list.length ? h('div', { class: 'pod-grid' }, list.map(e => card(e))) : muted('本分类没有匹配项。请清除搜索或在「管理显示」中恢复项目。'),
    ];
  }
  return { render, clear: () => { clearFlow(true); current.value = ''; form.value = blankForm(); keyInputs.value = {}; } };
}
