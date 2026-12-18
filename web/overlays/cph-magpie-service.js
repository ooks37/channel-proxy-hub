import { createDirectory } from './cph-magpie-directory.js?v=1.15.0';
// The managed gateway is separate from a manually configured remote Magpie.
export function createMagpieService(R, emit, bridge) {
  const { ref, onMounted, onUnmounted, createVNode: h } = R.vue;
  const state = ref(null), live = ref(null), loading = ref(false), failure = ref('');
  const vendor = ref('openai'), key = ref(''), filter = ref('');
  let timer, disposed = false, refreshing = false;
  const endpoint = '/api/magpie/service';
  async function refresh() {
    if (disposed) return;
    clearTimeout(timer);
    if (refreshing) { timer = setTimeout(refresh, 800); return; }
    refreshing = true;
    try {
      const svc = R.apiFetch(endpoint).then(v => { if (!disposed) { state.value = v; failure.value = ''; } },
        err => { if (!disposed && !state.value) failure.value = err.message || '无法读取服务状态'; });
      const con = R.apiFetch('/api/magpie/console').then(v => { if (!disposed) live.value = v; }, () => {});
      await Promise.allSettled([svc, con]);
    } finally { refreshing = false; }
    if (!disposed && (state.value?.job || live.value?.job)) timer = setTimeout(refresh, 1500);
  }
  onMounted(refresh);
  onUnmounted(() => { disposed = true; clearTimeout(timer); key.value = ''; });
  async function request(body) {
    const res = await R.apiFetch('/api/magpie/console', { method: 'POST', body: JSON.stringify(body) });
    if (res?.state) live.value = res.state;
    else if (res?.job) live.value = { ...(live.value || {}), job: res.job };
    return res;
  }
  async function act(body) {
    const res = await request(body);
    await refresh();
    return res;
  }
  async function execute(action, provider) {
    if (loading.value || state.value?.job) return;
    if (['stop', 'restart', 'update', 'off'].includes(action) && !window.confirm('此操作可能中断正在使用该服务或供应商的请求，继续？')) return;
    loading.value = true;
    try {
      const body = { action, provider };
      if (action === 'add') {
        body.apiKey = key.value.trim();
        key.value = '';
      }
      await R.apiFetch(endpoint, { method: 'POST', body: JSON.stringify(body) });
    } catch (err) { emit('notify', err.message || '请求未提交', 'error'); }
    finally { loading.value = false; await refresh(); }
  }
  const busy = () => !!(loading.value || state.value?.job || live.value?.job);
  const text = msg => h('p', { class: 'panel-subtitle', style: { margin: '8px 0', lineHeight: 1.65 } }, msg);
  const line = children => h('div', { class: 'row', style: { margin: '10px 0', gap: '10px', flexWrap: 'wrap' } }, children);
  const panel = (title, children) => h('section', { class: 'panel' }, [h('div', { class: 'panel-title' }, title), ...children]);
  const button = (label, fn, disabled = false, primary = false) => h('button', { class: 'btn sm' + (primary ? ' primary' : ''), type: 'button', onClick: fn, disabled: disabled || busy() }, label);
  const directory = createDirectory(R, emit, bridge, { state, live, request, act, refresh, busy });
  const proxy = ref(null), selected = ref(''), proxyBusy = ref(false), proxyError = ref('');
  async function loadProxy(apply = false) {
    if (proxyBusy.value) return;
    const node = proxy.value?.nodes.find(n => n.id === selected.value);
    if (apply && !window.confirm('将更新 Magpie 全局出口。' + (node?.hasAuth ? '节点认证信息会复制到本机 Magpie 的独立配置中。' : '') + '确认保存？')) return;
    proxyBusy.value = true;
    proxyError.value = '';
    try {
      const opts = apply ? { method: 'PATCH', body: JSON.stringify({ selection: selected.value, confirmCredentials: !!node?.hasAuth }) } : {};
      proxy.value = await R.apiFetch('/api/magpie/egress', opts);
      selected.value = proxy.value.selection;
      if (apply) emit('notify', 'Magpie 代理已保存并回读确认。请刷新原版页面以更新显示。');
    } catch (e) { proxyError.value = e.message || '读取代理设置失败'; }
    finally { proxyBusy.value = false; }
  }
  function render(tab) {
    if (tab === 'egress') return [panel('Magpie 全局出口', [
      text('连接本机网关和管理页始终直连。未单独配置代理的供应商使用此出口，账号和供应商单独指定的代理优先。插件下载和更新可在原版设置中单独配置。'),
      proxyError.value && h('p', {role:'alert'}, proxyError.value),
      proxy.value && h('select', { class:'select', 'aria-label':'Magpie 出口代理', disabled:proxyBusy.value, value:selected.value, onChange:e=>{selected.value=e.target.value;} }, [
        h('option', {value:'auto'}, '跟随 Magpie 系统设置'), h('option', {value:'direct'}, '直连'),
        proxy.value.selection === 'custom' && h('option', {value:'custom'}, '原版页面单独配置的代理'),
        ...proxy.value.nodes.map(n=>h('option', {key:n.id,value:n.id}, `${n.label} · ${n.protocol}${n.probeOk === false ? ' · 最近检测失败' : ''}`)),
      ]),
      text('仅显示 HTTP、HTTPS、SOCKS5 和 SOCKS5H。此操作复制当前配置，代理池修改或删除节点后需在此重新选择。'),
      line([button('保存出口', () => loadProxy(true), !proxy.value || proxyBusy.value || selected.value === 'custom' || selected.value === proxy.value?.selection, true), button('刷新节点', () => loadProxy(), proxyBusy.value), h('a', {class:'btn sm',href:'#proxies'}, '管理代理池')]),
    ])];
    if (tab === 'directory') return [...directory.render()];
    const st = state.value;
    if (failure.value || !st) return [panel('Magpie 服务', [text(failure.value || '正在读取服务状态…'), failure.value && h('button', { class: 'btn sm', onClick: refresh }, '重试')])];
    if (!st.managed) return [panel('未启用托管服务', [text('请先设置后台管理员密码，并在 Linux 服务器安装 Magpie 服务控制器。已有远程网关仍可在「连接网关」中配置。')])];
    const items = st.accounts || [];
    const local = bridge.accounts.value.find(a => a.baseUrl === st.endpoint && !a.pin);
    const history = st.history || [];
    const last = history[0];
    const status = !st.installed ? '未安装' : !st.running ? '已停用' : st.online ? '运行中' : '服务已启动，网关暂未就绪';
    const notice = st.job ? `${st.job.label}进行中…` : last ? `${last.label} · ${last.detail}` : '';
    const result = [panel('服务器上的 Magpie', [
      line([h('strong', null, status), st.version && h('span', { class: 'mono' }, 'v' + st.version), h('code', null, st.endpoint), button('刷新状态', refresh)]),
      notice && h('div', { role: 'status', style: { color: !st.job && !last.success ? '#b45309' : 'var(--muted)' } }, notice),
      tab === 'service' && line(!st.installed ? [button('安装并启动', () => execute('install'), false, true)] : [
        st.running ? button('重启', () => execute('restart')) : button('启动', () => execute('start'), false, true),
        st.running && button('停用', () => execute('stop')),
        st.running && button('检查并更新', () => execute('update')),
      ]),
    ])];
    if (tab === 'service') {
      result.push(panel('接入 ZYAPI', [
        text('Magpie 在服务器本机独立运行。先添加供应商，再将网关接入分舱并同步模型。无需在电脑安装客户端。'),
        line([button(`已接入账号（${items.length}）`, () => bridge.tab.value = 'vendors', !st.online, !items.length),
          local ? h('span', null, local.enabled ? '已接入本机网关' : '本机网关账号已停用') : button('接入本机网关', () => bridge.connect(true), !st.online),
          button('同步到分舱', () => bridge.sync(local.id), !st.online || !local?.enabled || !st.models?.length),
          h('a', { class: 'btn sm', href: '#router' }, '配置全局路由')]),
        text('停用会同时关闭开机启动，保留数据。更新仅替换 Magpie，不重启 ZYAPI。'),
      ]));
      result.push(panel('服务日志', [text('仅显示最近的管理操作和系统启停事件，不记录密钥或请求内容。'),
        ...history.map(x => text(`${new Date(x.startedAt).toLocaleString()} · ${x.label} · ${x.detail}`)),
        h('pre', { class: 'mono', style: { fontSize: '12px', maxHeight: '210px', overflow: 'auto' } }, (st.events || []).join('\n') || '暂无系统事件')]));
    } else if (tab === 'vendors') {
      result.push(panel('添加供应商账号', [text('使用供应商签发的 API Key。相同供应商再次添加会创建独立账号，启停按供应商标识生效。'),
        line([h('select', { class: 'select', 'aria-label': '供应商', value: vendor.value, onChange: e => { vendor.value = e.target.value; key.value = ''; } }, (st.presets || []).map(id => h('option', { value: id }, id))),
          h('input', { class: 'input', type: 'password', autocomplete: 'new-password', placeholder: '供应商 API Key', 'aria-label': '供应商 API Key', value: key.value, onInput: e => key.value = e.target.value }),
          button('添加账号', () => execute('add', vendor.value), !st.online || !key.value.trim(), true)])]));
      result.push(panel('网关账号', items.length ? items.map(a => line([
        h('strong', null, a.providerName || a.provider), h('code', null, a.provider), h('span', null, `${a.on ? '启用' : '停用'} · ${a.modelsCount} 个模型`),
        button(a.on ? '停用供应商' : '启用供应商', () => execute(a.on ? 'off' : 'on', a.provider)),
        button('刷新模型', () => execute('refresh', a.provider), !a.on),
      ])) : [text(st.online ? '尚无账号。添加后在「模型与用量」中查看。' : '请先启动服务。')]));
    } else {
      const u = st.usage;
      result.push(panel('近 30 天用量', [text(u ? `${u.calls} 次请求，${u.errors} 次错误。输入 ${u.input} tokens，输出 ${u.output} tokens。` : '暂无用量数据')]));
      const models = (st.models || []).filter(m => m.id.toLowerCase().includes(filter.value.toLowerCase()));
      result.push(panel(`网关模型（${models.length}）`, [
        line([h('input', { class: 'input mono', placeholder: '搜索模型 ID', value: filter.value, onInput: e => filter.value = e.target.value }),
          button('同步到分舱', () => bridge.sync(local.id), !st.online || !local?.enabled || !st.models?.length)]),
        !local && text('请先在「服务管理」接入本机网关。'),
        models.length ? h('div', { style: { maxHeight: '420px', overflow: 'auto' } }, models.map(m => line([h('code', null, m.id), m.kind, m.contextWindow ? `上下文 ${m.contextWindow}` : '']))) : text('没有匹配的模型。'),
      ]));
    }
    return result;
  }
  return { render, refresh, loadProxy, clear: directory.clear };
}
