/* ZYAPI protocol watch panel: three plain-language layers on settings/disguise.
   1) 现在能不能用  2) 系统自动做了什么  3) 需要你处理. No decorative template styling. */
(function () {
  if (typeof document === 'undefined' || window.__CPH_PROTOCOL_WATCH__) return;
  window.__CPH_PROTOCOL_WATCH__ = true;
  var busy = false;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtTime(v) {
    if (!v) return '尚未检查';
    var d = new Date(v);
    return isNaN(d) ? String(v) : d.toLocaleString('zh-CN', { hour12: false });
  }
  async function api(path, opts) {
    var res = await fetch(path, Object.assign({ credentials: 'same-origin', headers: { 'Content-Type': 'application/json' } }, opts || {}));
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function render(el, st) {
    var cfg = st.config || {};
    var sum = (st.layers && st.layers.usable && st.layers.usable.summary) || {};
    var health = (st.layers && st.layers.usable && st.layers.usable.health) || 'green';
    var dot = health === 'unknown' ? '#64748b' : health === 'red' ? '#dc2626' : health === 'yellow' ? '#d97706' : '#15803d';
    var headline = health === 'unknown' ? '无正式请求样本，尚未验证' : health === 'red' ? '有待人工复核的事项'
      : health === 'yellow' ? '有异常已记录，系统在观察或等待恢复' : '上游接口状态正常';
    var incidents = (st.layers && st.layers.needsHuman) || [];
    var audit = (st.layers && st.layers.autoActions && st.layers.autoActions.recentAudit) || [];
    var rollbacks = ((st.state && st.state.audit) || audit).filter(function (a) {
      return a && (a.type === 'rollback' || a.type === 'endpoint-rollback');
    }).slice(0, 5);
    var channels = (st.layers && st.layers.usable && st.layers.usable.channels) || {};
    var badChannels = Object.keys(channels).filter(function (k) { return channels[k].status === 'problem' || channels[k].status === 'degraded'; });
    var act = (st.layers && st.layers.activity) || {};
    var actSum = act.summary || {};
    var actBad = Object.keys(act.activities || {}).filter(function (k) { return act.activities[k].status === 'problem' || act.activities[k].pendingAccounts > 0; });
    var actIncidents = incidents.filter(function (i) { return i.scope === 'activity'; });
    var inferIncidents = incidents.filter(function (i) { return i.scope !== 'activity'; });

    var verification = (st.state || {}).verification;
    var labels = { 'no-traffic': '无正式请求', insufficient: '样本不足', healthy: 'HTTP 成功率达标', 'canary-verified': '实网金丝雀已验证', 'offline-verified': '离线配置已验证', 'no-enabled-accounts': '无启用账号已跳过', degraded: '成功率下降', regression: '较升级前显著下降', unmapped: '无对应渠道', 'rolled-back': '已回滚并核对配置', 'verification-error': '验收异常，需复核' };
    var change = (st.state || {}).configPackage?.change;
    el.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap">' +
        '<div><div style="font-size:15px;font-weight:600;color:#0f172a">上游接口状态检查</div>' +
        '<div style="font-size:12.5px;color:#475569;margin-top:3px">版本落后可自动跟；上游校验方式、接口结构变化只报警，不自动改。</div></div>' +
        '<button type="button" data-pw="check" style="min-height:34px;padding:0 14px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;cursor:pointer">立即检查</button>' +
      '</div>' +
      (verification ? '<div style="margin-top:12px;overflow-wrap:anywhere"><b>最近升级验收 · ' + esc(verification.key) + ' ' + esc(verification.version) + '</b> · ' + esc(labels[verification.status] || verification.status) +
        (verification.expired ? ' · 观察窗已结束' : '') +
        (change && change.key === verification.key && verification.status !== 'rolled-back' ? '<div>版本 ' + esc(change.from) + ' → ' + esc(change.to) + ' · UA ' + (change.userAgentChanged ? '有变化' : '未变') + ' · 变更头字段 ' + esc((change.headerKeys || []).join('、') || '无') + ((change.runtimeKeys && change.runtimeKeys.length) ? ' · 运行时 ' + esc(change.runtimeKeys.join('、')) : '') + (change.pathRewritesCount ? ' · 路径重写 ' + esc(change.pathRewritesCount) + ' 条' : '') + ((change.removeHeaders && change.removeHeaders.length) ? ' · 移除头 ' + esc(change.removeHeaders.join('、')) : '') + '</div>' : '') +
        (verification.channels || []).map(function (c) { return '<div>' + esc(c.id) + ' · 正式请求成功数/总数：升级前 ' + esc(c.before.ok) + '/' + esc(c.before.total) + '，升级后 ' + esc(c.after.ok) + '/' + esc(c.after.total) + ' · ' + esc(labels[c.status]) + '</div>'; }).join('') + '</div>' : '') +
      (st.state?.releases?.length > 1 ? '<details style="margin-top:8px"><summary>其他升级验收记录</summary>' + st.state.releases.slice(1, 13).map(function (r) {
        return '<div>' + esc(fmtTime(r.at)) + ' · ' + esc(r.change.key) + ' ' + esc(r.change.from) + ' → ' + esc(r.change.to) + ' · ' + esc(labels[r.result?.status] || '待验证') + '</div>';
      }).join('') + '</details>' : '') +
      (st.webhookWarning ? '<div style="margin-top:10px;padding:9px 12px;border:1px solid #fecaca;background:#fef2f2;border-radius:8px;color:#991b1b;font-size:12.5px">' + esc(st.webhookWarning) + '</div>' : '') +
      '<div style="margin-top:14px;font-size:13px;color:#0f172a"><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:' + dot + ';margin-right:7px"></span><b>' + esc(headline) + '</b>' +
      '<span style="color:#475569"> · 上次检查 ' + esc(fmtTime(st.state && st.state.lastCheckAt)) +
      (sum.totalRequests != null ? ' · 近' + esc(sum.windowHours || 24) + '小时 ' + esc(sum.totalRequests) + ' 次请求，成功率 ' + (sum.successRate == null ? '无数据' : Math.round(sum.successRate * 100) + '%') : '') +
      (badChannels.length ? ' · 异常通道：' + esc(badChannels.join('、')) : '') + '</span></div>' +

      '<div style="margin-top:10px;font-size:13px;color:#0f172a"><b>领取/签到状态</b>' +
      '<span style="color:#475569"> · 全通道覆盖 ' + esc(actSum.channelCoverage || 39) + ' 个通道' +
      (actSum.total != null ? ' · 近7天活动 ' + esc(actSum.total) + ' 次，成功率 ' + (actSum.successRate == null ? '无数据' : Math.round(actSum.successRate * 100) + '%') : '') +
      (actSum.readFailed ? ' · 本轮读取失败，保留上次记录' : actBad.length ? ' · 待核对：' + esc(actBad.join('、')) : actSum.total ? ' · 无异常活动' : ' · 暂无执行记录') +
      (actIncidents.length ? ' · 待处理 ' + actIncidents.length + ' 项（见下方）' : '') + '</span></div>' +

      '<div style="margin-top:16px;border-top:1px solid #e2e8f0;padding-top:12px">' +
        '<div style="font-size:13px;font-weight:600;color:#0f172a">系统自动做了什么</div>' +
        '<label style="display:flex;gap:8px;align-items:center;margin-top:9px;font-size:13px;color:#334155"><input type="checkbox" data-pw-cfg="enabled" ' + (cfg.enabled ? 'checked' : '') + '> 定时检查（每 ' + esc(cfg.intervalMin || 60) + ' 分钟，先看真实流量，不高频打上游）</label>' +
        '<label style="display:flex;gap:8px;align-items:center;margin-top:7px;font-size:13px;color:#334155"><input type="checkbox" data-pw-cfg="alertOnly" ' + (cfg.alertOnly ? 'checked' : '') + '> 只报警模式（关掉自动回滚，降级开关）</label>' +
        '<label style="display:flex;gap:8px;align-items:center;margin-top:7px;font-size:13px;color:#334155"><input type="checkbox" data-pw-cfg="autoRollback" ' + (cfg.autoRollback ? 'checked' : '') + '> 配置更新后成功率骤降时，自动切回上一版配置</label>' +
        '<div style="font-size:12.5px;color:#475569;margin-top:8px">自动范围：客户端版本和配置、已配置且通过就绪验证的活动备用地址。鉴权流程、签名算法、加密、接口结构永不自动改。领取/签到与对话请求分开巡检，地址失效多账号或多天才报警，单日未开窗不误报。</div>' +
        (rollbacks.length ? '<details><summary>最近回滚记录</summary>' + rollbacks.map(function (a) {
          var label = a.type === 'endpoint-rollback' ? '活动地址回滚 · ' + a.channelId :
            (a.reason === 'channel-regression' ? '渠道异常自动回滚' : '手动回滚') + ' · 配置包 ' + a.packageId;
          return '<div>' + esc(fmtTime(a.at)) + ' · ' + esc(label) + '</div>';
        }).join('') + '</details>' : '') +
        (audit.length ? '<div style="font-size:12.5px;color:#475569;margin-top:6px">最近动作：' + audit.slice(0, 4).map(function (a) { return esc(fmtTime(a.at)) + ' ' + esc(a.type) + (a.channelId ? ' ' + esc(a.channelId) : ''); }).join('；') + '</div>' : '') +
        '<button type="button" data-pw="rollback" style="margin-top:9px;min-height:32px;padding:0 12px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;cursor:pointer;font-size:12.5px">回滚到上一版配置</button>' +
      '</div>' +

      '<div style="margin-top:16px;border-top:1px solid #e2e8f0;padding-top:12px">' +
        '<div style="font-size:13px;font-weight:600;color:#0f172a">需要你处理' + (incidents.length ? '（' + incidents.length + '）' : '') + '</div>' +
        (incidents.length ? incidents.map(function (i) {
          var review = ['disguise', 'release'].includes(i.scope);
          return '<div style="margin-top:10px;padding:11px 12px;border:1px solid ' + (i.needsManual ? '#fecaca' : '#fde68a') + ';border-radius:8px;background:' + (i.needsManual ? '#fff7f7' : '#fffbeb') + '">' +
            '<div style="font-size:13px;color:#0f172a"><b>' + esc(i.channelId) + '</b> · ' + esc(i.label) + (i.needsManual ? ' · 需人工确认' : ' · 系统观察中') + '</div>' +
            (review ? '<div>审核版本 ' + esc(i.evidence?.to) + ' · ' + esc(i.evidence?.sample || labels[i.evidence?.status] || '') + '</div>' : '<div style="font-size:12.5px;color:#475569;margin-top:4px">发生了什么：近窗口失败 ' + esc(i.evidence && i.evidence.failures) + ' 次，首次 ' + esc(fmtTime(i.firstSeenAt)) + '，最近 ' + esc(fmtTime(i.lastSeenAt)) + (i.evidence && i.evidence.sample ? '，样本：' + esc(i.evidence.sample) : '') + '</div>' ) +
            '<div style="font-size:12.5px;color:#475569;margin-top:3px">建议：' + esc(i.suggestion) + (i.autoSwitchedTo ? '（已自动切换至 ' + esc(i.autoSwitchedTo) + '）' : '') + '</div>' +
            '<button type="button" data-pw-resolve="' + esc(i.id) + '" style="margin-top:8px;min-height:30px;padding:0 11px;border:1px solid #cbd5e1;border-radius:7px;background:#fff;cursor:pointer;font-size:12.5px">已处理</button>' +
            (review ? '' : '<button type="button" data-pw-dismiss="' + esc(i.id) + '" style="margin-top:8px;margin-left:7px;min-height:30px;padding:0 11px;border:1px solid #cbd5e1;border-radius:7px;background:#fff;cursor:pointer;font-size:12.5px">忽略</button>' ) +
          '</div>';
        }).join('') : '<div style="font-size:12.5px;color:#475569;margin-top:7px">没有待处理项。</div>') +
      '</div>' +

      (Array.isArray(act.coverage) && act.coverage.length ? (
        '<details style="margin-top:14px;border-top:1px solid #e2e8f0;padding-top:10px">' +
          '<summary style="font-size:12.5px;font-weight:600;color:#334155;cursor:pointer">活动/接口备用地址池（' + act.coverage.filter(function (c) { return c.active && c.primary && c.active !== c.primary; }).length + ' 项已切换 / 共 ' + act.coverage.length + ' 通道）</summary>' +
          '<div style="margin-top:8px;display:flex;flex-direction:column;gap:6px;max-height:240px;overflow:auto">' +
          act.coverage.filter(function (c) { return c.primary || (c.candidates && c.candidates.length); }).map(function (c) {
            var switched = c.active && c.primary && c.active !== c.primary;
            return '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px;padding:6px 8px;border:1px solid #e2e8f0;border-radius:7px;background:' + (switched ? '#f0fdf4' : '#f8fafc') + '">' +
              '<div style="min-width:0;overflow:hidden;text-overflow:ellipsis"><b>' + esc(c.channelId) + '</b> · ' + esc(c.active || c.primary || '-') + (switched ? ' <span style="color:#15803d">[已切备用]</span>' : '') + (c.candidates && c.candidates.length ? ' · 候选 ' + c.candidates.length : '') + '</div>' +
              '<div style="flex-shrink:0;display:flex;gap:5px">' +
                '<button type="button" data-pw-ep-edit="' + esc(c.channelId) + '" data-pw-ep-cands="' + esc((c.candidates || []).join(',')) + '" style="padding:2px 8px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;cursor:pointer;font-size:11.5px">配备用</button>' +
                (c.autoSwitchReady ? '<button type="button" data-pw-ep-switch="' + esc(c.channelId) + '" style="padding:2px 8px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;cursor:pointer;font-size:11.5px">切换</button>' : '') +
                (c.previous ? '<button type="button" data-pw-ep-rollback="' + esc(c.channelId) + '" style="padding:2px 8px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;cursor:pointer;font-size:11.5px">回滚</button>' : '') +
              '</div></div>';
          }).join('') +
          '</div></details>'
      ) : '');

    el.querySelectorAll('[data-pw-cfg]').forEach(function (box) {
      box.addEventListener('change', async function () {
        var patch = {}; patch[box.getAttribute('data-pw-cfg')] = box.checked;
        try { await api('/api/system/protocol-watch/config', { method: 'PATCH', body: JSON.stringify(patch) }); refresh(el); }
        catch (e) { box.checked = !box.checked; alert(e.message); }
      });
    });
    var checkBtn = el.querySelector('[data-pw="check"]');
    if (checkBtn) checkBtn.addEventListener('click', async function () {
      if (busy) return; busy = true; checkBtn.textContent = '检查中…';
      try { await api('/api/system/protocol-watch/check', { method: 'POST', body: '{}' }); }
      catch (e) { alert(e.message); }
      busy = false; refresh(el);
    });
    var rb = el.querySelector('[data-pw="rollback"]');
    if (rb) rb.addEventListener('click', async function () {
      if (!confirm('回滚到上一版配置（版本号/UA 等配置层）？')) return;
      try { await api('/api/system/protocol-watch/action', { method: 'POST', body: JSON.stringify({ action: 'rollback' }) }); refresh(el); }
      catch (e) { alert(e.message); }
    });
    el.querySelectorAll('[data-pw-resolve],[data-pw-dismiss]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var action = btn.hasAttribute('data-pw-resolve') ? 'resolve' : 'dismiss';
        var id = btn.getAttribute('data-pw-resolve') || btn.getAttribute('data-pw-dismiss');
        if (action === 'resolve' && !confirm('已核对兼容性及验收结果？确认后解除该事项的审核限制。')) return;
        try { await api('/api/system/protocol-watch/action', { method: 'POST', body: JSON.stringify({ action: action, id: id }) }); refresh(el); document.dispatchEvent(new Event('cph:review-changed')); }
        catch (e) { alert(e.message); }
      });
    });
    el.querySelectorAll('[data-pw-ep-edit]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var cid = btn.getAttribute('data-pw-ep-edit');
        var cur = btn.getAttribute('data-pw-ep-cands') || '';
        var val = prompt('输入 ' + cid + ' 的备用 HTTPS 地址（最多 5 个，逗号分隔；GET 必须返回 JSON ready:true，留空清空）：', cur);
        if (val === null) return;
        var list = val.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
        try { await api('/api/system/protocol-watch/endpoints/' + encodeURIComponent(cid), { method: 'PATCH', body: JSON.stringify({ candidates: list }) }); refresh(el); }
        catch (e) { alert(e.message); }
      });
    });
    el.querySelectorAll('[data-pw-ep-switch]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var cid = btn.getAttribute('data-pw-ep-switch');
        if (!confirm('确认将 ' + cid + ' 切换到候选备用地址？')) return;
        try { await api('/api/system/protocol-watch/action', { method: 'POST', body: JSON.stringify({ action: 'endpoint-switch', channelId: cid }) }); refresh(el); }
        catch (e) { alert(e.message); }
      });
    });
    el.querySelectorAll('[data-pw-ep-rollback]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var cid = btn.getAttribute('data-pw-ep-rollback');
        try { await api('/api/system/protocol-watch/action', { method: 'POST', body: JSON.stringify({ action: 'endpoint-rollback', channelId: cid }) }); refresh(el); }
        catch (e) { alert(e.message); }
      });
    });
  }

  async function refresh(el) {
    try { render(el, await api('/api/system/protocol-watch/status')); }
    catch (e) { el.innerHTML = '<div style="font-size:13px;color:#991b1b">上游接口状态加载失败：' + esc(e.message) + '</div>'; }
  }

  function mount() {
    if (!/settings\/disguise/.test(location.hash || '')) return;
    if (document.getElementById('cph-protocol-watch')) return;
    var slot = document.getElementById('cph-protocol-slot');
    if (!slot) return;
    var el = document.createElement('section');
    el.id = 'cph-protocol-watch';
    el.style.cssText = 'background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:18px 20px;margin:0 0 16px';
    el.innerHTML = '<div style="font-size:13px;color:#475569">正在加载上游接口状态…</div>';
    slot.appendChild(el);
    refresh(el);
  }

  document.addEventListener('cph:protocol-refresh', function () {
    var el = document.getElementById('cph-protocol-watch');
    if (el) refresh(el);
  });
  new MutationObserver(function () { mount(); }).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('hashchange', function () { setTimeout(mount, 300); });
  setTimeout(mount, 800);
})();
