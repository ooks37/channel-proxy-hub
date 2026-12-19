// Presentation preference only. A missing ID (including a newly added project) is visible.
export function createVisibility({ ref, computed, createVNode: h, onMounted, onUnmounted }, scope) {
  const storageKey = `cph.hidden.${scope}.v1`;
  function read() {
    try {
      const ids = JSON.parse(localStorage.getItem(storageKey) || '[]');
      if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === 'string'));
    } catch { /* Private browsing or malformed preferences. */ }
    return new Set();
  }
  const hidden = ref(read());
  const visible = id => !hidden.value.has(id);
  const Manager = {
    name: 'ProjectVisibility', props: ['items'],
    setup(props) {
      const dialog = ref(null), search = ref(''), onlyHidden = ref(false), draft = ref(new Set()), warning = ref('');
      const count = computed(() => props.items.filter(x => !visible(x.id)).length);
      const results = computed(() => {
        const q = search.value.trim().toLowerCase();
        return props.items.filter(x => (!onlyHidden.value || draft.value.has(x.id)) &&
          (!q || `${x.name} ${x.id} ${x.note || ''}`.toLowerCase().includes(q)));
      });
      function open() {
        draft.value = new Set(hidden.value);
        search.value = '';
        onlyHidden.value = false;
        dialog.value.showModal();
      }
      function save() {
        hidden.value = new Set(draft.value);
        try {
          localStorage.setItem(storageKey, JSON.stringify([...hidden.value]));
          warning.value = '';
        } catch { warning.value = '浏览器禁止存储，仅本次页面生效'; }
        try {
          if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('cph-visibility-changed', { detail: { scope } }));
          }
        } catch { /* ignore */ }
        dialog.value.close();
      }
      function sync(event) {
        if (event?.type === 'cph-visibility-changed') {
          if (event.detail?.scope && event.detail.scope !== scope) return;
          hidden.value = read();
          return;
        }
        if (event.key !== storageKey && event.key !== null) return;
        hidden.value = read();
        if (dialog.value?.open) { dialog.value.close(); warning.value = '其他标签页已更新显示设置，请重新打开。'; }
      }
      onMounted(() => {
        hidden.value = read();
        if (typeof window !== 'undefined') {
          window.addEventListener('storage', sync);
          window.addEventListener('cph-visibility-changed', sync);
        }
      });
      onUnmounted(() => {
        if (typeof window !== 'undefined') {
          window.removeEventListener('storage', sync);
          window.removeEventListener('cph-visibility-changed', sync);
        }
      });
      const hasEmptyInfo = computed(() => props.items.some(x => typeof x.accountCount === 'number' && x.accountCount === 0));
      const button = (label, onClick, primary = false) => h('button', { class: `btn sm${primary ? ' primary' : ''}`, type: 'button', onClick }, label);
      return () => h('div', { class: 'pv-bar' }, [
        h('style', null, `.pv-bar,.pv-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.pv-dialog{box-sizing:border-box;background:var(--surface);color:var(--ink);padding:18px;border:1px solid var(--border);border-radius:12px;width:min(630px,94vw);max-height:90dvh;margin:auto;font-size:13px}.pv-dialog[open]{display:flex;flex-direction:column;gap:12px}.pv-dialog::backdrop{background:rgba(15,23,42,.38)}.pv-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,255px),1fr));max-height:48dvh;overflow:auto;overscroll-behavior:contain;gap:3px}.pv-list label{display:flex;align-items:center;gap:10px;padding:9px;border:1px solid var(--border);border-radius:7px;cursor:pointer;min-width:0;overflow-wrap:anywhere}.pv-list label:hover{background:var(--surface-subtle)}.pv-list small{display:block;color:var(--muted);margin-top:3px}.pv-list input{flex-shrink:0}.pv-dialog .pv-actions{justify-content:space-between}.pv-bar .pv-dialog:not([open]){display:none}`),
        button(count.value ? `管理显示 · 已隐藏 ${count.value}` : '管理显示', open),
        warning.value && h('span', { role: 'status' }, warning.value),
        h('dialog', { class: 'pv-dialog', ref: dialog, 'aria-label': '管理项目显示' }, [
          h('strong', { style: { fontSize: '16px' } }, '管理项目显示'),
          h('div', { class: 'text-muted' }, '勾选表示显示。仅影响当前浏览器的目录、侧栏与首页，不会停用账号或改变路由。'),
          h('input', { type: 'search', class: 'input', autofocus: true, placeholder: '搜索项目名称或标识', value: search.value, onInput: e => { search.value = e.target.value; } }),
          h('div', { class: 'pv-actions' }, [
            h('label', null, [h('input', { type: 'checkbox', checked: onlyHidden.value, onChange: e => { onlyHidden.value = e.target.checked; } }), ' 仅看隐藏项']),
            hasEmptyInfo.value ? button('隐藏无号项', () => { for (const x of props.items) { if (x.accountCount === 0) draft.value.add(x.id); } }) : null,
            button('隐藏筛选结果', () => { for (const x of results.value) draft.value.add(x.id); }),
            button('显示筛选结果', () => { for (const x of results.value) draft.value.delete(x.id); }),
            button('全部恢复', () => { for (const x of props.items) draft.value.delete(x.id); }),
          ]),
          h('div', { class: 'pv-list' }, results.value.length ? results.value.map(x => h('label', { key: x.id }, [
            h('input', { type: 'checkbox', checked: !draft.value.has(x.id), onChange: e => e.target.checked ? draft.value.delete(x.id) : draft.value.add(x.id) }),
            h('span', null, [x.name, h('small', null, x.note || x.id)]),
          ])) : ['没有匹配的项目']),
          h('div', { class: 'pv-actions' }, [
            h('span', { class: 'text-muted' }, `显示 ${props.items.filter(x => !draft.value.has(x.id)).length} / ${props.items.length}`),
            h('div', { class: 'pv-actions' }, [button('取消', () => dialog.value.close()), button('保存显示', save, true)]),
          ]),
        ]),
      ]);
    },
  };
  return { visible, Manager };
}
