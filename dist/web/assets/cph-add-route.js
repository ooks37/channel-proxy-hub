// Shared by the release shell, dedicated pod studios and endpoint cards.
export const AddRoute = {
  props: ['channel', 'model', 'endpoints', 'added'],
  emits: ['notify', 'refresh'],
  setup(props, { emit }) {
    const { apiFetch, vue: { ref, createVNode: h } } = globalThis.__CPH_RUNTIME__;
    const busy = ref(false);
    const done = ref(new Set());
    async function publish(ep, key) {
      if (busy.value) return;
      const { channel, model } = props;
      const custom = channel === 'custom-api';
      if (custom && !ep?.id) return;
      busy.value = true;
      try {
        const result = await apiFetch(`/api/channels/${channel}/publish-to-router`, {
          method: 'POST', body: JSON.stringify({
            quickAdd: true, pinAccount: custom, accountId: ep?.id,
            models: [{ unifiedModel: model.modelId, upstreamModel: custom ? model.modelId : model.upstreamId || model.modelId, displayName: model.displayName }],
          }),
        });
        const route = result.touched?.[0];
        const action = result.createdCount ? '已新建' : result.appendedCount ? '已追加至' : '已在';
        done.value.add(key);
        emit('notify', `${action}全局路由 ${route?.unifiedModel || model.modelId}${ep ? ` · ${ep.name}` : ''}${route?.enabled === false ? '（路由已停用）' : ''}`);
        emit('refresh');
      } catch (err) {
        emit('notify', err.message || '加入全局路由失败');
      } finally { busy.value = false; }
    }
    return () => {
      const m = props.model;
      const custom = props.channel === 'custom-api';
      const choices = custom ? (props.endpoints || []).filter(ep => ep.enabled && ep.catalog?.some(row => row.modelId === m.modelId)) : [null];
      const keyFor = ep => JSON.stringify([props.channel, m.modelId, m.upstreamId, ep?.id]);
      const added = ep => props.added ?? done.value.has(keyFor(ep));
      const disabled = busy.value || m.enabled === false;
      const title = `将 ${m.modelId} 加入全局路由，同名时追加到末尾`;
      if (choices.length > 1) return h('select', {
        class: 'select sm', style: { width: '116px' }, disabled, title, 'aria-label': `${m.modelId} 选择端点加入路由`,
        onClick: e => e.stopPropagation(), onChange: e => {
          const ep = choices.find(x => x.id === e.target.value);
          e.target.value = '';
          if (ep && !added(ep)) publish(ep, keyFor(ep));
        },
      }, [h('option', { value: '', disabled: true, selected: true }, '选端点加入'),
        ...choices.map(ep => h('option', { key: ep.id, value: ep.id, disabled: added(ep) }, `${ep.name}${added(ep) ? '（已添加）' : ''}`))]);
      const ep = choices[0];
      const ready = choices.length > 0;
      const exists = ready && added(ep);
      return h('button', {
        type: 'button', class: 'btn sm cph-add-route', disabled: disabled || !ready || exists,
        title: !ready ? '没有匹配的启用端点，请先同步模型' : title + (ep ? `，绑定 ${ep.name}` : ''),
        onClick: e => { e.stopPropagation(); publish(ep, keyFor(ep)); },
      }, busy.value ? '添加中…' : !ready ? '无匹配端点' : exists ? '已加入' : '加入全局路由');
    };
  },
};
