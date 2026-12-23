/* ZYAPI UX fix layer (2026-12-22): cross-cutting accessibility, mobile,
   contrast, dangerous-action confirmation and table usability.
   Loaded once from dist/web/index.html; does not change any API contract. */
(function () {
  if (typeof document === 'undefined' || window.__CPH_UX_FIX__) return;
  window.__CPH_UX_FIX__ = true;

  var css = [
    ':root{--muted:#475569;--muted-2:#52657d}',
    'body{font-size:14px}',
    '.text-muted,.muted,.hint,.sub,.desc,.meta,small{font-size:max(12px,1em);color:var(--muted)}',
    'button,.btn{min-height:36px}',
    'input,select,textarea{min-height:38px;font-size:14px}',
    'button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid #2563eb;outline-offset:2px}',
    /* tables: horizontal scroll + sticky action column + scroll shadow hint */
    '.cph-ux-tablewrap{overflow-x:auto;-webkit-overflow-scrolling:touch;position:relative;scrollbar-width:thin}',
    '.cph-ux-tablewrap::after{content:"← 左右滑动查看更多 →";position:sticky;left:0;display:none;font-size:12px;color:#475569;padding:4px 8px}',
    '@media(max-width:900px){.cph-ux-tablewrap::after{display:block}}',
    'table th:last-child,table td:last-child{position:sticky;right:0;background:var(--surface,#fff);box-shadow:-6px 0 8px -6px rgba(15,23,42,.25);z-index:1}',
    'td,th{max-width:320px}',
    /* truncation: two-line clamp where single-line ellipsis was used in cards */
    '.cph-ux-clamp{display:-webkit-box!important;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal!important;overflow:hidden}',
    /* empty states */
    '.empty,.empty-state,[class*="empty"]{min-height:120px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;text-align:center;color:#475569;font-size:13px;padding:24px}',
    /* dangerous buttons stand out and are separated */
    '.cph-ux-danger{background:#fef2f2!important;color:#b91c1c!important;border:1px solid #fecaca!important;font-weight:700}',
    /* login card */
    '.cph-ux-login-foot{display:block;width:100%;flex:0 0 100%;clear:both;margin-top:14px;text-align:center;font-size:12px;color:#52657d;line-height:1.7}',
    '.cph-ux-pwdwrap{position:relative;flex:1 1 auto;min-width:0;width:100%}',
    '.cph-ux-pwdwrap input{width:100%;padding-right:64px;box-sizing:border-box}',
    '.cph-ux-pwdwrap .cph-ux-show{position:absolute;right:6px;top:50%;transform:translateY(-50%);min-height:32px;padding:2px 10px;font-size:12px}',
    /* mobile drawer + grids + touch targets */
    '.cph-ux-menu-btn{display:none}',
    '@media(max-width:860px){',
    ' button,.btn{min-height:42px} input,select,textarea{min-height:42px;font-size:16px}',
    ' .sidebar{position:fixed!important;left:0;top:0;bottom:0;transform:translateX(-105%);transition:transform .2s ease;z-index:90;box-shadow:0 0 40px rgba(15,23,42,.35)}',
    ' body.cph-ux-nav-open .sidebar{transform:none}',
    ' .cph-ux-menu-btn{display:inline-flex;position:fixed;left:12px;bottom:16px;z-index:95;align-items:center;gap:6px;padding:10px 16px;border-radius:999px;border:1px solid #cbd5e1;background:#fff;color:#0f172a;font-weight:700;box-shadow:0 8px 24px rgba(15,23,42,.25)}',
    ' [class*="kpi-grid"],[class*="card-grid"],[class*="asset-grid"],[class*="target-grid"]{grid-template-columns:1fr 1fr!important}',
    ' [class*="pod-grid"],[class*="channel-grid"]{grid-template-columns:1fr!important}',
    ' main,.main,.content{padding-left:12px!important;padding-right:12px!important}',
    '}',
    '@media(max-width:520px){[class*="kpi-grid"],[class*="card-grid"]{grid-template-columns:1fr!important}}',
    '.cph-ux-skeleton{padding:28px;max-width:1100px;margin:0 auto}',
    '.cph-ux-skel{height:18px;border-radius:8px;background:linear-gradient(90deg,#e2e8f0,#f1f5f9,#e2e8f0);background-size:200% 100%;animation:cphux 1.2s infinite;margin:12px 0}',
    '@keyframes cphux{to{background-position:-200% 0}}',
    '.cph-ux-toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:10px 0}',
    '.cph-ux-toolbar input{flex:1;min-width:180px}',
    '.cph-ux-hidden{display:none!important}'
  ].join('\n');
  var style = document.createElement('style');
  style.id = 'cph-ux-fix-style';
  style.textContent = css;
  document.head.appendChild(style);

  var DANGER = /^(清空|清空流水|清空对话|删除|删|恢复备份|恢复|重置|移除|解绑|停用并删除)$/;
  document.addEventListener('click', function (e) {
    var btn = e.target.closest && e.target.closest('button');
    if (!btn || btn.dataset.cphUxConfirmed) return;
    var text = (btn.textContent || '').trim();
    if (DANGER.test(text) || /清空(流水|对话|日志)|恢复备份|删除(账号|代理|规则|渠道|路由)/.test(text)) {
      if (!window.confirm('确定要「' + text + '」吗？此操作可能无法撤销。')) {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      } else {
        btn.dataset.cphUxConfirmed = '1';
        setTimeout(function () { delete btn.dataset.cphUxConfirmed; }, 3000);
      }
    }
  }, true);

  function enhance(root) {
    root = root || document;
    // login: hide env var name, password show-toggle inside field, footer info
    root.querySelectorAll('label').forEach(function (l) {
      if (/ADMIN_PASSWORD/.test(l.textContent)) l.textContent = '管理员密码';
    });
    root.querySelectorAll('input[type="password"]').forEach(function (inp) {
      if (inp.dataset.cphUx) return; inp.dataset.cphUx = '1';
      var wrap = document.createElement('div'); wrap.className = 'cph-ux-pwdwrap';
      inp.parentNode.insertBefore(wrap, inp); wrap.appendChild(inp);
      var sib = wrap.nextElementSibling;
      if (sib && /显示|隐藏/.test(sib.textContent || '') && sib.tagName === 'BUTTON') {
        sib.classList.add('cph-ux-show'); wrap.appendChild(sib);
      }
      // footer only on the login gate (no sidebar, has verify button), never in-app forms
      var isLogin = !document.querySelector('.sidebar') && /验证并进入控制台/.test(document.body.textContent || '');
      if (isLogin) {
        var card = inp.closest('form');
        if (!card) { var n = inp; for (var i = 0; i < 6 && n.parentElement; i++) { n = n.parentElement; if (n.querySelector && /验证并进入控制台/.test(n.textContent || '')) { card = n; break; } } }
        if (card && !card.querySelector('.cph-ux-login-foot')) {
          var foot = document.createElement('div');
          foot.className = 'cph-ux-login-foot';
          foot.textContent = '仅管理员可进入 · 忘记密码请在服务器重置';
          card.appendChild(foot);
        }
      }
    });
    // tables scroll wrapper
    root.querySelectorAll('table').forEach(function (t) {
      var p = t.parentElement;
      if (p && !p.classList.contains('cph-ux-tablewrap') && getComputedStyle(p).overflowX === 'visible') {
        p.classList.add('cph-ux-tablewrap');
      }
    });
    // tooltips for truncated text + aria labels for icon-only buttons
    root.querySelectorAll('td,span,div,a').forEach(function (el) {
      if (el.children.length === 0 && el.textContent && el.scrollWidth > el.clientWidth + 4 && !el.title) {
        el.title = el.textContent.trim();
      }
    });
    root.querySelectorAll('button').forEach(function (b) {
      var text = (b.textContent || '').trim();
      if (!text && !b.getAttribute('aria-label')) b.setAttribute('aria-label', b.title || '操作');
      if (DANGER.test(text)) { b.classList.add('cph-ux-danger'); if (text === '删') b.textContent = '删除'; }
      if (/收起侧边栏|展开侧边栏/.test(b.getAttribute('aria-label') || text)) {
        var collapsed = document.body.classList.contains('sidebar-collapsed');
        b.setAttribute('aria-label', collapsed ? '展开侧边栏' : '收起侧边栏');
        b.setAttribute('aria-expanded', String(!collapsed));
      }
    });
    // status colour semantics: slow latency must not be green; 0 credits not red
    root.querySelectorAll('.pill,.badge,[class*="tag"]').forEach(function (el) {
      var text = (el.textContent || '').trim();
      var m = text.match(/^(\d+(?:\.\d+)?)\s*(ms|s)$/);
      if (m) {
        var ms = m[2] === 's' ? parseFloat(m[1]) * 1000 : parseFloat(m[1]);
        if (ms > 1000) { el.style.background = '#fffbeb'; el.style.color = '#b45309'; el.style.borderColor = '#fcd34d'; }
      }
      if (/^0(\.0+)?\s*积分$/.test(text)) { el.style.background = '#f1f5f9'; el.style.color = '#475569'; el.style.borderColor = '#cbd5e1'; }
    });
    // stray login footer must not appear inside the console (e.g. proxy form)
    if (document.querySelector('.sidebar')) root.querySelectorAll('.cph-ux-login-foot').forEach(function (f) { f.remove(); });
    // pod detail: while loading indicator present, hide fake empty state + zero badges
    var loadingNow = /正在加载|加载中/.test(document.body.textContent || '');
    root.querySelectorAll('div,section,td,p,span').forEach(function (el) {
      if (el.children.length === 0 && /尚未添加账号/.test(el.textContent || '')) {
        var box = el.closest('.panel,.empty,.empty-state,section,div');
        var target = box && box !== document.body ? box : el;
        if (loadingNow) { target.dataset.cphUxFakeEmpty = '1'; target.style.display = 'none'; }
        else if (target.dataset.cphUxFakeEmpty) { delete target.dataset.cphUxFakeEmpty; target.style.display = ''; }
      }
    });
    // proxy pool: hide fake empty state + zero total while data is loading
    // (sidebar badge already knows the real count; empty box is a first-frame artifact)
    if (/proxies/.test(location.hash)) {
      var badge = 0;
      document.querySelectorAll('.sidebar *').forEach(function (el) {
        if (el.children.length === 0 && /代理池/.test(el.textContent || '')) {
          var host = el.closest('button,a,li,div');
          var m = host && (host.textContent || '').match(/(\d+)\s*$/);
          if (m) badge = Math.max(badge, parseInt(m[1], 10));
        }
      });
      var grace = window.__CPH_PROXY_ENTERED__ && (Date.now() - window.__CPH_PROXY_ENTERED__ < 2000);
      var fakeEmpty = loadingNow || badge > 0 || grace;
      root.querySelectorAll('div,section,td,p,span').forEach(function (el) {
        if (el.children.length === 0 && /全局代理池为空/.test(el.textContent || '')) {
          var box2 = el.closest('.panel,.empty,.empty-state,section,div');
          var target2 = box2 && box2 !== document.body ? box2 : el;
          if (fakeEmpty) {
            target2.dataset.cphUxFakeEmpty = '1'; target2.style.display = 'none';
            if (!document.querySelector('.cph-ux-proxy-skel')) {
              var skel = document.createElement('div');
              skel.className = 'cph-ux-skeleton cph-ux-proxy-skel';
              skel.setAttribute('role', 'status'); skel.setAttribute('aria-label', '正在加载代理池');
              skel.innerHTML = '<div class="cph-ux-skel"></div><div class="cph-ux-skel" style="width:72%"></div><div class="cph-ux-skel" style="width:48%"></div>';
              target2.parentNode.insertBefore(skel, target2);
            }
          } else if (target2.dataset.cphUxFakeEmpty) {
            delete target2.dataset.cphUxFakeEmpty; target2.style.display = '';
          }
        }
        if (el.children.length === 0 && /代理总数/.test(el.textContent || '')) {
          var chip = el.closest('.cph-stat-chip,span,div');
          var strong = chip && chip.querySelector('strong');
          if (strong && fakeEmpty && strong.textContent.trim() === '0') strong.textContent = '…';
        }
      });
      if (!fakeEmpty) { var sk = document.querySelector('.cph-ux-proxy-skel'); if (sk) sk.remove(); }
    } else {
      var sk2 = document.querySelector('.cph-ux-proxy-skel'); if (sk2) sk2.remove();
    }
    // truncation: tooltip + two-line clamp for long names/descriptions
    root.querySelectorAll('.page-desc,.panel-subtitle,strong,h1,h2,h3,[class*="channel-name"],[class*="pod-name"],[class*="card-title"]').forEach(function (el) {
      var t = (el.textContent || '').trim();
      if (!t) return;
      if (!el.title && (el.scrollWidth > el.clientWidth + 4 || t.length > 28)) el.title = t;
      if (el.scrollWidth > el.clientWidth + 4 && getComputedStyle(el).whiteSpace === 'nowrap') el.classList.add('cph-ux-clamp');
    });
    // mobile menu button
    if (document.querySelector('.sidebar') && !document.querySelector('.cph-ux-menu-btn')) {
      var mb = document.createElement('button');
      mb.className = 'cph-ux-menu-btn'; mb.textContent = '☰ 菜单';
      mb.setAttribute('aria-label', '打开或关闭导航菜单');
      mb.addEventListener('click', function () { document.body.classList.toggle('cph-ux-nav-open'); });
      document.body.appendChild(mb);
    }
    // overview: search + only-abnormal filter for channel cards
    if (/overview/.test(location.hash) && !document.querySelector('.cph-ux-toolbar')) {
      var cards = document.querySelectorAll('[class*="channel-card"],[class*="pod-card"]');
      if (cards.length > 4) {
        var bar = document.createElement('div'); bar.className = 'cph-ux-toolbar';
        bar.innerHTML = '<input type="search" placeholder="搜索通道…" aria-label="搜索通道">' +
          '<label style="display:inline-flex;gap:6px;align-items:center;font-size:13px"><input type="checkbox" style="min-height:auto"> 仅看异常</label>';
        cards[0].parentElement.parentElement.insertBefore(bar, cards[0].parentElement);
        var apply = function () {
          var q = bar.querySelector('input[type=search]').value.trim().toLowerCase();
          var onlyBad = bar.querySelector('input[type=checkbox]').checked;
          cards.forEach(function (c) {
            var t = c.textContent.toLowerCase();
            var bad = /异常|失败|冷却|无账号|0\/|错误/.test(c.textContent);
            c.classList.toggle('cph-ux-hidden', (!!q && !t.includes(q)) || (onlyBad && !bad));
          });
        };
        bar.addEventListener('input', apply); bar.addEventListener('change', apply);
      }
    }
  }

  var scheduled = false;
  function schedule() {
    if (scheduled) return; scheduled = true;
    requestAnimationFrame(function () { scheduled = false; try { enhance(document); } catch (e) {} });
  }
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  if (/proxies/.test(location.hash)) window.__CPH_PROXY_ENTERED__ = Date.now();
  window.addEventListener('hashchange', function () {
    if (/proxies/.test(location.hash)) window.__CPH_PROXY_ENTERED__ = Date.now();
    document.body.classList.remove('cph-ux-nav-open');
    var bar = document.querySelector('.cph-ux-toolbar'); if (bar) bar.remove();
    schedule();
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', schedule);
  else schedule();
})();
