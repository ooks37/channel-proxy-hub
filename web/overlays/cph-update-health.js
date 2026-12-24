// Keep the selected analysis model in the component until the operator saves.
export function healthPanel(R) {
  const { ref, onMounted, onUnmounted, createVNode: h } = R.vue;
  return {
    setup() {
      const data = ref(null), draft = ref(null), busy = ref(false), error = ref('');
      let timer, closed = false;
      const path = '/api/system/update-health';
      async function load(method = 'GET') {
        if (closed || busy.value) return;
        clearTimeout(timer);
        busy.value = true;
        error.value = '';
        try {
          if (method === 'POST') await R.apiFetch(path, { method, body: '{}' });
          const result = await R.apiFetch(path, method === 'PATCH' ? { method, body: JSON.stringify(draft.value) } : {});
          data.value = result;
          if (!draft.value || method === 'PATCH') draft.value = { auto: result.auto, modelKey: result.modelKey };
          if (!closed && result.running) timer = setTimeout(load, 3000);
        } catch (e) { error.value = e.message || '分析状态读取失败'; }
        finally { busy.value = false; }
      }
      onMounted(() => load());
      onUnmounted(() => { closed = true; clearTimeout(timer); });
      const button = (label, method, disabled = false) => h('button', { class: 'btn sm', type: 'button', disabled: busy.value || disabled, onClick: () => load(method) }, label);
      const section = (title, children) => h('section', { class: 'cph-cfg-card' }, [
        h('div', { class: 'cph-cfg-head' }, [h('strong', { class: 'cph-cfg-title' }, title)]),
        h('div', { class: 'cph-cfg-body', style: { display: 'grid', gap: '10px', fontSize: '13px' } }, children),
      ]);
      const summarize = x => x ? `${x.calls} 次 · 失败 ${x.calls - x.successes} · 429 ${x.limited}（本地 ${x.localLimited}） · 5xx ${x.serverErrors} · 重试 ${x.retries} · 均延迟 ${x.latency ?? '—'} ms · 首字 ${x.firstToken ?? '—'} ms · ${x.tokens} tokens` : '无调用';
      return () => {
        const d = data.value, f = draft.value;
        const dirty = d && (d.auto !== f.auto || d.modelKey !== f.modelKey);
        return h('div', { style: { display: 'grid', gap: '12px', gridTemplateColumns: 'minmax(0,1fr)' } }, [
          error.value && h('div', { role: 'alert' }, error.value),
          !d ? button(busy.value ? '加载中…' : '重新读取', 'GET') : section('AI 调用分析', [
            h('div', { class: 'text-muted' }, '先检测新版本，未更新或没有异常样本不调用模型。同版本只分析一次，24 小时最多 4 批，每批最多 6 组，输出请求上限 320 tokens。只发送匿名编号和聚合数字，不发送原始请求、响应、账号、密钥和日志文本。调用会消耗所选模型额度，建议不会自动执行。'),
            h('select', { class: 'select', 'aria-label': '分析模型', value: f.modelKey, disabled: busy.value, onChange: e => { f.modelKey = e.target.value; } }, [
              h('option', { value: '' }, '选择分析模型'),
              f.modelKey && !d.models.some(m => m.key === f.modelKey) && h('option', { value: f.modelKey }, '已保存的模型不可用'),
              ...d.models.map(m => h('option', { key: m.key, value: m.key }, m.label)),
            ]),
            h('label', { class: 'watch-bar' }, [h('input', { type: 'checkbox', checked: f.auto, disabled: busy.value, onChange: e => { f.auto = e.target.checked; } }), '巡检发现新版本时自动分析（每批一次）']),
            h('div', { class: 'watch-bar' }, [button('保存分析设置', 'PATCH', !dirty || (!f.modelKey && f.auto)), button(d.running ? '分析中…' : d.eligible ? '分析已检测更新' : '暂无待分析更新', 'POST', dirty || d.running || !d.modelKey || !d.eligible), button('刷新调用数据', 'GET')]),
          ]),
          d?.activities && section(d.activities.release ? '签到与活动 · 更新后与更新前等长时段' : '签到与活动 · 近 24 小时与前 24 小时', [
            h('div', {class:'text-muted'}, `本地记录对比，不调用模型。当前时段开始于 ${new Date(d.activities.anchor).toLocaleString()}。`),
            ...(d.activities.rows.length ? d.activities.rows.map(r => h('div',{key:`${r.channel}:${r.activity}`},[
              h('strong',null,`${r.channel} / ${r.activity}`),
              h('div',null,`当前：${r.current ? `${r.current.successes}/${r.current.calls} 成功或已完成` : '尚未执行'} · 上期：${r.previous ? `${r.previous.successes}/${r.previous.calls}` : '无样本'}`),
            ])) : ['暂无执行记录']),
          ]),
          d && section('最近分析', d.reports.length ? d.reports.map((r, i) => h('details', { key: r.at, open: i === 0 }, [
            h('summary', { style: { cursor: 'pointer' } }, `${new Date(r.at).toLocaleString()} · ${r.trigger === 'manual' ? '手动' : '版本更新'} · ${r.ok ? '完成' : r.called === false ? '未调用模型' : '未完成'} · ${r.modelKey}`),
            r.updates.length > 0 && h('p', null, r.updates.map(x => `${x.key} ${x.from} → ${x.to}`).join('，')),
            h('p', { style: { whiteSpace: 'pre-wrap', lineHeight: 1.7 } }, r.text),
            r.legend && h('ol', null, r.legend.map(label => h('li', null, label))),
          ])) : ['暂无分析报告']),
          d && section('模型调用 · 近一小时与前一小时（最多 40 组，不含测试）', d.rows.length ? d.rows.map(r => h('div', { style: { paddingBlock: '8px', borderBottom: '1px solid var(--border)', lineHeight: 1.7 } }, [
            h('strong', null, `${r.channel} / ${r.model}`), h('div', null, '近一小时：' + summarize(r.current)), h('div', { class: 'text-muted' }, '前一小时：' + summarize(r.previous)),
          ])) : ['最近两小时暂无生产调用']),
        ]);
      };
    },
  };
}
