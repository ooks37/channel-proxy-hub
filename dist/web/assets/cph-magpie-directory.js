// Same card anatomy as PodsDirectoryView. Catalog membership is not runtime availability.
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
const kinds = { sub: '订阅', plugin: '社区插件', api: 'API 供应商', local: '本地与远程', agent: '使用端' };
const aliases = { codex: 'Codex / ChatGPT', 'workbuddy-ai': 'WorkBuddy 国际版', 'qoder-cn': 'Qoder 国内版', 'qoder': 'Qoder 国际版', claude: 'Claude Code', copilot: 'GitHub Copilot' };

export function directoryRows(data, accounts, models) {
  const entries = [
    ...data.subscriptions.map(([id, name, desc, risk]) => ({ kind: 'sub', name: aliases[id] || name, ids: [id], desc, risk })),
    ...data.plugins.map(([pkg, name, ids]) => ({ kind: 'plugin', name, ids, pkg, desc: ids.join(' · ') })),
    ...data.vendors.map(([id, name, group, direct]) => ({ kind: ['vendors', 'relays'].includes(group) ? 'api' : 'local', name, ids: [id], direct,
      desc: group === 'relays' ? '聚合网关' : group === 'vendors' ? '官方预设' : group === 'local' ? '本地推理服务' : '远程 Magpie' })),
    ...data.agents.map(name => ({ kind: 'agent', name, ids: [], desc: '调用网关的客户端，不提供上游模型' })),
  ];
  const known = new Set(entries.flatMap(e => e.ids));
  // Magpie numbers additional keys, e.g. openai-2. Preserve explicit IDs first.
  const parent = id => {
    if (known.has(id)) return id;
    const base = String(id || '').replace(/-\d+$/, '');
    return known.has(base) ? base : id;
  };
  for (const a of accounts) {
    if (!a.provider || known.has(parent(a.provider))) continue;
    known.add(a.provider);
    entries.unshift({ kind: 'live', name: a.providerName || a.provider, ids: [a.provider], desc: '当前网关中的其他供应商' });
  }
  return entries.map(e => {
    const rows = accounts.filter(a => e.ids.includes(parent(a.provider)));
    const available = models.filter(m => e.ids.includes(parent(m.id.includes('/') ? m.id.split('/')[0] : m.provider)));
    const pods = [...new Set(e.ids.flatMap(id => podIds[id] || []))];
    return { ...e, key: `${e.kind}:${e.pkg || e.ids[0] || e.name}`, rows, pods, available,
      enabled: rows.filter(a => a.on).length, search: [e.name, e.pkg, ...e.ids, ...pods, e.desc].join(' ').toLowerCase() };
  }).sort((a,b) => Number(!!b.rows.length) - Number(!!a.rows.length));
}

export function createDirectory(R, emit, bridge, state, refresh, execute, key, busy) {
  const { ref, computed, createVNode: h, onMounted } = R.vue;
  const data = ref(null), error = ref(''), group = ref('all'), search = ref(''), current = ref('');
  async function load() {
    error.value = '';
    try { data.value = await R.apiFetch('/api/magpie/directory'); }
    catch (err) { error.value = err.message || '目录读取失败'; }
  }
  onMounted(load);
  const entries = computed(() => data.value ? directoryRows(data.value, state.value?.accounts || [], state.value?.models || []) : []);
  const query = computed(() => entries.value.filter(e => e.search.includes(search.value.trim().toLowerCase())));
  let position;
  function select(id) {
    const page = document.querySelector('.magpie-page');
    if (id) position = [window.scrollY, page?.scrollTop, page?.querySelector('.workspace-body')?.scrollTop];
    current.value = id;
    key.value = '';
    R.vue.nextTick(() => {
      const root = document.querySelector('.magpie-page');
      window.scrollTo(0, id ? 0 : position?.[0] || 0);
      root?.scrollTo(0, id ? 0 : position?.[1] || 0);
      root?.querySelector('.workspace-body')?.scrollTo(0, id ? 0 : position?.[2] || 0);
    });
  }
  const btn = (label, fn, disabled = false, primary = false) => h('button', { type: 'button', class: 'btn sm' + (primary ? ' primary' : ''), onClick: fn, disabled }, label);
  const muted = label => h('div', { class: 'panel-subtitle' }, label);
  const line = children => h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap' } }, children);
  const link = (label, href) => h('a', { class: 'btn sm', href, target: '_blank', rel: 'noreferrer noopener' }, label);
  const info = (label, children) => h('section', { class: 'panel', style: { display: 'grid', gap: '12px' } }, [h('div', { class: 'panel-title' }, label), ...children]);
  function detail(e, st) {
    const back = line([btn('返回反代专区', () => select('')), h('strong', null, e.name), muted(kinds[e.kind] || '网关账号')]);
    if (e.kind === 'agent') return [back, info('使用 ZYAPI 网关', [muted('这是调用模型的客户端，不是上游账号。根据客户端支持的协议配置地址，使用 ZYAPI 网关密钥，而非后台密码。'),
      ...[['OpenAI 兼容地址', '/v1'], ['Anthropic 兼容根地址', '']].map(([label, suffix]) => line([label, h('code', null, location.origin + suffix), btn('复制', () => bridge.copy(location.origin + suffix, '地址'))])),
      line([h('a', { class: 'btn sm', href: '#settings/keys' }, '管理网关密钥'), link('官方客户端文档', 'https://usemagpie.ai/docs/zh/start')])])];
    const notices = [];
    if (e.direct) {
      notices.push(info('使用供应商 API Key', [muted('密钥交给服务器上的 Magpie 保存。添加后请查看模型列表，再按需同步到 ZYAPI。'),
        line([h('input', { type: 'password', autocomplete: 'new-password', class: 'input', style: { flex: '1 1 200px' }, 'aria-label': '供应商 API Key', placeholder: e.name + ' API Key', value: key.value, onInput: ev => { key.value = ev.target.value; } }),
          btn('添加账号', () => execute('add', e.ids[0]), busy() || !st.online || !key.value.trim(), true)]),
        !st.online && muted('请先在服务管理中启动网关。')]));
    } else if (e.kind !== 'live') {
      const packages = e.pkg ? [e.pkg] : data.value.plugins.filter(([, , ids]) => ids.some(id => e.ids.includes(id))).map(([pkg]) => pkg);
      notices.push(info(e.kind === 'plugin' ? '提供者插件' : e.kind === 'sub' ? '订阅接入' : '专用配置', [
        muted(e.kind === 'plugin' ? '此项来自社区目录，需在服务器的 Magpie 环境安装并按插件要求授权。这里不会自动安装第三方代码。' : e.kind === 'sub' ? '订阅需要在服务器端的 Magpie 授权，部分订阅需要配套插件。此处不读取其他分舱的登录信息。' : '此预设需要额外地址、项目或本地服务，请在 Magpie 中完成配置。'),
        e.risk && muted('官方标注该订阅存在账号限制风险，请先核对服务条款。'),
        ...packages.map(pkg => line([h('code', null, pkg), btn('复制包名', () => bridge.copy(pkg, '插件包名')), link('插件资料', 'https://www.npmjs.com/package/' + pkg)])),
        line([link('Magpie 文档', 'https://usemagpie.ai/docs/zh/start'), packages.length > 0 && link('社区目录', 'https://github.com/magpie-community/plugins')]),
      ]));
    }
    if (e.pods.length) notices.push(info('ZYAPI 原生分舱', [muted('与 Magpie 账号分开管理，不会自动迁移。'), line(e.pods.map(id => btn('进入 ' + id, () => emit('open-channel', id, 'accounts'))))]));
    notices.push(info('Magpie 网关账号', e.rows.length ? e.rows.map(a => line([h('strong', null, a.providerName || a.provider), h('code', null, a.provider), `${a.on ? '启用' : '停用'} · ${a.modelsCount} 个模型`,
      btn(a.on ? '停用供应商' : '启用供应商', () => execute(a.on ? 'off' : 'on', a.provider), busy()), btn('刷新模型', () => execute('refresh', a.provider), busy() || !a.on)])) : [muted(st.online ? '当前网关没有匹配账号。' : '网关未连接，无法读取账号。')]));
    if (e.available.length) notices.push(info('网关模型', [line([btn('分舱同步', () => bridge.tab.value = 'models'), h('a', { class: 'btn sm', href: '#router' }, '全局路由')]), ...e.available.map(m => line([h('code', null, m.id), btn('复制', () => bridge.copy(m.id, '模型 ID'))]))]));
    return [back, ...notices];
  }
  function card(e, st) {
    const agent = e.kind === 'agent';
    const brand = e.pods.length ? R.getChannelBrand(e.pods[0]) : null;
    const status = agent ? '使用端' : e.rows.length ? e.enabled ? '已启用' : '已停用' : !st.online ? '状态未知' : '未接入';
    const action = agent ? '接入说明' : e.rows.length ? '管理账号' : e.direct ? '添加账号' : '查看接入';
    const color = brand?.color || ({ sub: '#475569', plugin: '#0f766e', api: '#245d92', local: '#76512b', agent: '#526377' }[e.kind] || '#475569');
    return h('button', { key: e.key, type: 'button', class: 'pod-tile', style: { '--tile-accent': color }, onClick: () => select(e.key), title: e.name }, [
      h('div', { class: 'pod-tile-head' }, [h('div', { class: 'pod-tile-id' }, [
        h('div', { class: 'ch-badge', style: { color, background: brand?.bg || 'var(--surface-subtle)', borderColor: brand?.border || 'var(--border)', flexShrink: 0 } }, brand?.icon || Array.from(e.name).slice(0,2).join('').toUpperCase()),
        h('div', null, [h('div', { class: 'pod-tile-name' }, e.name), h('div', { class: 'pod-tile-domain mono' }, agent ? 'Agent' : e.ids[0])])]),
        h('span', { class: 'text-muted', style: { fontSize: '11px', flexShrink: 0 } }, kinds[e.kind] || '其他')]),
      h('div', { class: 'pod-tile-desc' }, e.desc),
      !agent && h('div', { class: 'pod-tile-metrics' }, [['启用账号', st.online ? `${e.enabled}/${e.rows.length}` : '—'], ['网关模型', st.online ? e.available.length : '—'], ['接入方式', e.direct ? 'Key' : e.kind === 'sub' ? '授权' : e.kind === 'plugin' ? '插件' : '配置']].map(([label, value]) => h('div', { class: 'pod-metric' }, [h('span', { class: 'pod-metric-k' }, label), h('span', { class: 'pod-metric-v' }, String(value))]))),
      h('div', { class: 'pod-tile-foot' }, [h('span', { class: e.enabled ? 'text-emerald' : 'text-muted' }, status), h('span', { class: 'pod-tile-enter' }, [action, h(R.Icon, { name: 'arrow-right', size: 12 })])]),
    ]);
  }
  function render() {
    if (!data.value) return [line([muted(error.value || '正在加载客户端目录…'), error.value && btn('重试', load)])];
    const st = state.value || {};
    const item = entries.value.find(e => e.key === current.value);
    const summary = line([muted(st.online ? `网关在线 · v${st.version} · ${(st.accounts || []).length} 个账号` : '网关未连接 · 浏览支持目录'), btn('刷新状态', refresh, busy()), btn('服务管理', () => bridge.tab.value = 'service')]);
    const last = st.history?.[0];
    const notice = st.job ? muted(st.job.label + '进行中…') : last && muted(`${last.label} · ${last.detail}`);
    if (item) return [summary, notice, ...detail(item, st)];
    const tabs = [['all', '全部反代'], ['connected', '已接入'], ...Object.entries(kinds)];
    const matches = id => query.value.filter(e => id === 'all' ? e.kind !== 'agent' : id === 'connected' ? !!e.rows.length : e.kind === id);
    const list = matches(group.value);
    return [summary, notice,
      muted(group.value === 'agent' ? '使用端调用网关，不提供模型。列表不代表服务器安装了这些客户端。' : '按接入方式列出，同一平台可能有多种入口。账号与模型数来自当前网关，未接入的条目仅表示目录支持。'),
      h('div', { class: 'row', style: { justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } }, [
        h('div', { class: 'segmented', style: { maxWidth: '100%', flexWrap: 'wrap', height: 'auto' } }, tabs.map(([id, label]) => h('button', {
          type: 'button', class: 'seg-btn' + (group.value === id ? ' active' : ''), 'aria-pressed': group.value === id, onClick: () => { group.value = id; },
        }, [label, h('span', { class: 'seg-count' }, String(matches(id).length))]))),
        h('div', { class: 'search-box', style: { maxWidth: '100%' } }, [h(R.Icon, { name: 'search', size: 14, class: 'search-icon' }), h('input', { type: 'search', class: 'input', value: search.value, placeholder: '搜索名称、标识或插件包', 'aria-label': '搜索反代项目', onInput: ev => { search.value = ev.target.value; } })]),
      ]),
      list.length ? h('div', { class: 'pod-grid' }, list.map(e => card(e, st))) : muted('本分类没有匹配项，请切换分类或清空搜索。'),
    ];
  }
  return { render, clear: () => { current.value = ''; key.value = ''; } };
}
