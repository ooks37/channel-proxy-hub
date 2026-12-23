/* ZYAPI theme layer v1.18.2 (2026-12-22): unified visual system.
   Login hero + internal design tokens + dark mode. No API changes. */
(function () {
  if (typeof document === 'undefined' || window.__CPH_THEME__) return;
  window.__CPH_THEME__ = true;

  /* ---------- theme mode ---------- */
  var KEY = 'cph-theme-mode';
  function applyMode(m) {
    document.documentElement.setAttribute('data-cph-theme', m);
    try { localStorage.setItem(KEY, m); } catch (e) {}
    var b = document.getElementById('cph-theme-toggle');
    if (b) b.textContent = m === 'dark' ? '☀ 浅色' : '☾ 深色';
  }
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) {}
  var initial = saved || (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.setAttribute('data-cph-theme', initial);

  var css = `
:root{
 --cph-brand:#0f766e;--cph-brand-2:#14b8a6;--cph-brand-grad:linear-gradient(135deg,#0f766e,#0d9488 60%,#14b8a6);--cph-ink-navy:#0c1622;
 --canvas:#f6f8fa;--surface:#ffffff;--surface-subtle:#f6f8fc;--surface-muted:#edf1f8;--rail:#f8fafd;
 --border:#dde4ef;--border-subtle:#e9eef6;--border-strong:#c3cede;
 --ink:#0b1220;--ink-secondary:#2e3a4f;--muted:#52637a;--muted-light:#7c8da6;
 --accent:#0f766e;--accent-hover:#115e59;--accent-soft:#f0fdfa;--accent-border:#99f6e4;
 --radius-sm:8px;--radius:12px;--radius-lg:14px;--emerald:#15803d;--amber:#b45309;--rose:#dc2626;
 --shadow-xs:0 1px 2px rgba(11,18,32,.05);
 --shadow-sm:0 2px 8px -2px rgba(11,18,32,.08),0 1px 3px rgba(11,18,32,.05);
 --shadow-md:0 18px 40px -16px rgba(11,18,32,.22),0 6px 16px -8px rgba(11,18,32,.12);
}
html[data-cph-theme="dark"]{
 --canvas:#0b1117;--surface:#111a24;--surface-subtle:#0e1620;--surface-muted:#16222f;--rail:#0c1622;
 --border:#243244;--border-subtle:#1c2a3c;--border-strong:#33465e;
 --ink:#e8eef9;--ink-secondary:#c3cfe4;--muted:#93a5c2;--muted-light:#7186a8;
 --accent:#2dd4bf;--accent-hover:#5eead4;--accent-soft:#0b2e2a;--accent-border:#115e59;
 --emerald:#34d399;--emerald-bg:#0b2e24;--emerald-border:#065f46;
 --amber:#fbbf24;--amber-bg:#33240a;--amber-border:#92400e;
 --rose:#fb7185;--rose-bg:#3a1220;--rose-border:#881337;
 --violet:#a78bfa;--violet-bg:#241a45;--violet-border:#5b21b6;
 --shadow-xs:0 1px 2px rgba(0,0,0,.4);--shadow-sm:0 2px 10px -2px rgba(0,0,0,.5);
 --shadow-md:0 18px 40px -16px rgba(0,0,0,.65);
 color-scheme:dark;
}
body{background:radial-gradient(1100px 520px at 85% -10%,rgba(15,118,110,.08),transparent 60%),radial-gradient(900px 480px at -10% 0%,rgba(20,184,166,.07),transparent 55%),var(--canvas)!important}
html[data-cph-theme="dark"] body{background:radial-gradient(1100px 520px at 85% -10%,rgba(45,212,191,.14),transparent 60%),radial-gradient(900px 480px at -10% 0%,rgba(20,184,166,.10),transparent 55%),var(--canvas)!important}
::selection{background:rgba(15,118,110,.26)}
::-webkit-scrollbar{width:9px;height:9px}::-webkit-scrollbar-thumb{background:var(--border-strong);border-radius:99px;border:2px solid transparent;background-clip:content-box}
::-webkit-scrollbar-thumb:hover{background:var(--muted-light);background-clip:content-box}
:focus-visible{outline:2px solid var(--accent)!important;outline-offset:2px;border-radius:6px}

/* ---------- sidebar ---------- */
.sidebar{background:linear-gradient(180deg,#0e1d2e 0%,#0c1622 100%)!important;border-right:1px solid #1c2a3c!important;color:#c7d5e8}
.sidebar .brand-title{color:#f2f7fc!important}.sidebar .brand-sub{color:#7d93b2!important}
.sidebar .nav-item{color:#a9bcd4!important}
.sidebar .nav-item:hover{background:rgba(45,212,191,.10)!important;color:#eaf4f2!important}
.sidebar .nav-item.active{background:rgba(45,212,191,.14)!important;border-color:rgba(45,212,191,.35)!important;color:#fff!important}
.sidebar .nav-item.active .nav-name{color:#5eead4!important}
.sidebar .nav-group-label{color:#5f7594!important}
.sidebar-footer{background:rgba(9,17,28,.6)!important;border-top:1px solid #1c2a3c!important;color:#8fa5c0}
.sidebar .host-chip,.sidebar .nav-footer-btn,.sidebar .nav-ep-btn{color:#a9bcd4!important}
.sidebar-brand{background:transparent!important}
.brand-logo{background:var(--cph-brand-grad)!important;border-radius:10px!important;box-shadow:0 6px 16px -6px rgba(15,118,110,.6)!important}
.brand-title{font-size:15px!important;font-weight:800!important;letter-spacing:-.02em}
.nav-group-label{font-size:11px!important;letter-spacing:.14em;text-transform:uppercase;color:var(--muted-light)!important;font-weight:700}
.nav-item{border-radius:11px!important}
.nav-item:hover{background:var(--surface-muted)!important}
.nav-item.active{background:var(--accent-soft)!important;border-color:var(--accent-border)!important;box-shadow:var(--shadow-xs)!important}
.nav-item.active:before{background:var(--cph-brand-grad)!important;width:4px!important;border-radius:99px!important}
.nav-item.active .nav-name{color:var(--accent)!important}
html[data-cph-theme="dark"] .nav-item.active .nav-name{color:var(--ink)!important}
.ch-badge{border-radius:9px!important}

/* ---------- header / cards / panels ---------- */
.page-header{background:color-mix(in srgb,var(--surface) 86%,transparent)!important;backdrop-filter:blur(14px) saturate(1.4);-webkit-backdrop-filter:blur(14px) saturate(1.4);border-top:none!important;border-bottom:1px solid var(--border)!important}
.panel,.kpi-card{border-radius:var(--radius)!important;border:1px solid var(--border)!important;box-shadow:var(--shadow-xs)!important;background:var(--surface)!important}
.kpi-card{position:relative;overflow:hidden;transition:transform .18s ease,box-shadow .18s ease,border-color .18s ease}
.kpi-card:before{content:"";position:absolute;inset:0 0 auto 0;height:3px;background:var(--cph-brand-grad);opacity:.85}
.kpi-card:hover{transform:translateY(-2px);box-shadow:var(--shadow-md)!important;border-color:var(--accent-border)!important}
.kpi-label{font-size:12px!important;letter-spacing:.06em;color:var(--muted)!important;font-weight:600}
.kpi-value,.kpi-num,[class*="kpi"] strong{font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.workspace-body{animation:cphFade .28s ease both}
@keyframes cphFade{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.workspace-body,.kpi-card{animation:none;transition:none}}

/* ---------- buttons / inputs / badges ---------- */
.btn{border-radius:10px!important;font-weight:650!important;transition:all .15s ease!important}
.btn.primary{background:var(--cph-brand-grad)!important;border-color:transparent!important;color:#fff!important;box-shadow:0 8px 20px -8px rgba(15,118,110,.65)!important}
.btn.primary:hover:not(:disabled){filter:brightness(1.08);transform:translateY(-1px);color:#fff!important}
.btn:active:not(:disabled){transform:translateY(0) scale(.985)}
.input,input,select,textarea{border-radius:10px!important}
input:focus,select:focus,textarea:focus,.input:focus{border-color:var(--accent)!important;box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 22%,transparent)!important;outline:none!important}
html[data-cph-theme="dark"] input,html[data-cph-theme="dark"] select,html[data-cph-theme="dark"] textarea{background:var(--surface-subtle)!important;color:var(--ink)!important;border-color:var(--border)!important}
.pill,.badge,[class*="badge"]{border-radius:99px!important;font-weight:650}
.tab-btn,.seg-btn{border-radius:10px!important}
.tabs-bar .tab-btn.active,.seg-btn.active{background:var(--accent-soft)!important;color:var(--accent)!important}

/* ---------- tables ---------- */
table th{background:var(--surface-subtle)!important;color:var(--muted)!important;font-size:11.5px!important;letter-spacing:.05em;text-transform:uppercase;border-bottom:1px solid var(--border)!important}
table td{border-bottom:1px solid var(--border-subtle)!important;height:52px;font-size:13px}table td.num,table th.num{text-align:right;font-variant-numeric:tabular-nums}
table tbody tr{transition:background .12s ease}
table tbody tr:hover{background:var(--accent-soft)!important}
html[data-cph-theme="dark"] table tbody tr:hover{background:#182544!important}

/* ---------- modal ---------- */
.modal-mask{background:rgba(7,11,22,.55)!important;backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)}
.modal-box{border-radius:20px!important;border:1px solid var(--border)!important;box-shadow:var(--shadow-md)!important;background:var(--surface)!important}

/* ---------- login hero ---------- */
body.cph-login .modal-mask{background:radial-gradient(900px 560px at 18% 8%,rgba(20,184,166,.34),transparent 60%),radial-gradient(820px 520px at 88% 92%,rgba(45,212,191,.26),transparent 58%),linear-gradient(150deg,#0c1622 0%,#0e1d2e 55%,#0a2422 100%)!important;backdrop-filter:none}
body.cph-login .modal-mask:before{content:"";position:fixed;inset:0;background-image:linear-gradient(rgba(148,178,255,.07) 1px,transparent 1px),linear-gradient(90deg,rgba(148,178,255,.07) 1px,transparent 1px);background-size:44px 44px;mask-image:radial-gradient(80% 70% at 50% 42%,#000 30%,transparent 100%);pointer-events:none}
.cph-login-shell{position:relative;z-index:1;display:grid;grid-template-columns:minmax(0,55fr) minmax(340px,45fr);gap:56px;align-items:center;width:min(1080px,94vw);margin:auto;padding:32px 0}
.cph-login-hero{color:#e8eef9}
.cph-login-hero .mark{width:58px;height:58px;border-radius:17px;background:var(--cph-brand-grad);display:flex;align-items:center;justify-content:center;font-weight:900;font-size:20px;letter-spacing:.06em;color:#fff;box-shadow:0 18px 40px -12px rgba(15,118,110,.8);margin-bottom:28px}
.cph-login-hero h1{font-size:clamp(34px,4.6vw,54px);line-height:1.12;letter-spacing:-.03em;margin:0 0 16px;font-weight:850}
.cph-login-hero h1 em{font-style:normal;background:linear-gradient(90deg,#5eead4,#2dd4bf);-webkit-background-clip:text;background-clip:text;color:transparent}
.cph-login-hero p{font-size:16px;line-height:1.75;color:#a9bad6;max-width:520px;margin:0 0 34px}
.cph-login-stats{display:flex;gap:14px;flex-wrap:wrap}
.cph-login-stats div{border:1px solid rgba(148,178,255,.22);background:rgba(15,24,48,.55);backdrop-filter:blur(10px);border-radius:16px;padding:14px 18px;min-width:128px}
.cph-login-stats b{display:block;font-size:22px;letter-spacing:-.02em;color:#fff;font-variant-numeric:tabular-nums}
.cph-login-stats span{font-size:12px;color:#8fa3c4}
.cph-login-status{display:flex;align-items:center;gap:8px;margin-top:30px;font-size:13px;color:#9db1d2}
.cph-login-status i{width:9px;height:9px;border-radius:99px;background:#34d399;box-shadow:0 0 0 0 rgba(52,211,153,.55);animation:cphPulse 2s infinite}
@keyframes cphPulse{70%{box-shadow:0 0 0 9px rgba(52,211,153,0)}100%{box-shadow:0 0 0 0 rgba(52,211,153,0)}}
body.cph-login .modal-box{max-width:none!important;width:100%;padding:34px 32px 26px!important;border-radius:24px!important;background:rgba(255,255,255,.97)!important;box-shadow:0 40px 90px -30px rgba(0,0,0,.75)!important}
body.cph-login .brand-logo{width:44px!important;height:44px!important;border-radius:13px!important;font-size:15px!important}
body.cph-login .brand-title{font-size:21px!important}
body.cph-login .brand-sub{font-size:12.5px!important}
body.cph-login .field label{font-size:13px;font-weight:700;color:var(--ink-secondary)}
body.cph-login input{height:44px!important;font-size:15px!important;border-radius:13px!important;background:#f6f8fc!important}
body.cph-login .btn.primary{height:44px!important;font-size:15px!important;border-radius:13px!important;margin-top:4px}
body.cph-login .cph-ux-login-foot{color:#7c8da6!important}
@media(max-width:900px){.cph-login-shell{grid-template-columns:1fr;gap:26px;width:min(460px,94vw);padding:20px 0}.cph-login-hero{text-align:center}.cph-login-hero .mark{margin:0 auto 18px}.cph-login-hero p{margin:0 auto 22px;font-size:14.5px}.cph-login-stats{justify-content:center}.cph-login-status{justify-content:center;margin-top:20px}}

/* boot skeleton matches login */
.cph-boot{background:rgba(15,24,48,.72)!important;border:1px solid rgba(148,178,255,.22)!important;color:#e8eef9!important;backdrop-filter:blur(12px)}
.cph-boot h1{color:#fff!important}.cph-boot p{color:#a9bad6!important}
.cph-boot .bar{background:linear-gradient(90deg,rgba(148,178,255,.14),rgba(148,178,255,.32),rgba(148,178,255,.14))!important;background-size:200% 100%!important}

/* theme toggle */
#cph-theme-toggle{position:fixed;right:16px;bottom:16px;z-index:120;height:38px;padding:0 14px;border-radius:99px;border:1px solid var(--border);background:var(--surface);color:var(--ink-secondary);font-size:13px;font-weight:650;cursor:pointer;box-shadow:var(--shadow-md)}
#cph-theme-toggle:hover{border-color:var(--accent-border);color:var(--accent)}
body.cph-login #cph-theme-toggle{display:none}

/* ---------- v1.18.2 fixes ---------- */
/* 1) sidebar sub-pod directory: sidebar is always deep navy, text always light */
.sidebar .nav-subpod-list{border-left-color:rgba(148,178,255,.28)!important}
.sidebar .nav-subpod-link{color:#b7c8de!important;background:transparent!important}
.sidebar .nav-subpod-link:hover{background:rgba(45,212,191,.10)!important;color:#eef6f5!important}
.sidebar .nav-subpod-link.active{background:rgba(45,212,191,.16)!important;border-color:rgba(45,212,191,.40)!important;color:#5eead4!important}
.sidebar .nav-subpod-link-name,.sidebar .nav-subpod-link-cnt{color:inherit!important}
.sidebar .nav-subpod-link-cnt{opacity:.75}
.sidebar .nav-subblock,.sidebar .nav-subblock.nav-subblock-compact{background:rgba(15,29,46,.72)!important;border-color:rgba(148,178,255,.22)!important;color:#c7d5e8!important}
.sidebar .nav-subtab-btn{color:#a9bcd4!important}
.sidebar .nav-subtab-btn:hover{color:#eef6f5!important;background:rgba(45,212,191,.10)!important}
.sidebar .nav-subtab-btn.active{color:#5eead4!important;background:rgba(45,212,191,.14)!important}
.sidebar .nav-subpod-picker,.sidebar .nav-subpod-select{background:rgba(9,17,28,.55)!important;color:#c7d5e8!important;border-color:rgba(148,178,255,.28)!important}
/* 2) topbar follows theme */
.desktop-topbar,.mobile-topbar{background:color-mix(in srgb,var(--surface) 88%,transparent)!important;backdrop-filter:blur(14px) saturate(1.4);-webkit-backdrop-filter:blur(14px) saturate(1.4);border-bottom:1px solid var(--border)!important;color:var(--ink-secondary)!important}
.desktop-topbar-title,.mobile-topbar-title{color:var(--ink)!important}
.desktop-topbar-ver{color:var(--muted)!important}
.desktop-topbar-link,.desktop-topbar-ep{color:var(--muted)!important}
.desktop-topbar-link:hover,.desktop-topbar-ep:hover{color:var(--accent)!important}
.page-header{background:color-mix(in srgb,var(--surface) 88%,transparent)!important;color:var(--ink)!important}
/* 3) dark form placeholder + stray light blocks + empty icon */
html[data-cph-theme="dark"] ::placeholder{color:#7e93b5!important;opacity:1}
html[data-cph-theme="dark"] .pill,html[data-cph-theme="dark"] .badge{filter:saturate(.85) brightness(.92)}
html[data-cph-theme="dark"] [style*="#CCFBF1"],html[data-cph-theme="dark"] [style*="#ccfbf1"],html[data-cph-theme="dark"] [style*="#ecfdf5"],html[data-cph-theme="dark"] [style*="#ECFDF5"],html[data-cph-theme="dark"] [style*="#f0fdfa"],html[data-cph-theme="dark"] [style*="#F0FDFA"],html[data-cph-theme="dark"] [style*="#dcfce7"],html[data-cph-theme="dark"] [style*="#DCFCE7"],html[data-cph-theme="dark"] [style*="#f0fdf4"],html[data-cph-theme="dark"] [style*="#F0FDF4"],html[data-cph-theme="dark"] [style*="#d1fae5"],html[data-cph-theme="dark"] [style*="#D1FAE5"]{background:#0b2e2a!important;color:#5eead4!important;border-color:#115e59!important}
.empty-icon{width:52px!important;height:52px!important;min-width:52px;border-radius:16px!important;flex:none}
.empty-icon svg{width:24px;height:24px}
html[data-cph-theme="dark"] .empty-icon{background:var(--surface-muted)!important;border-color:var(--border)!important;color:var(--muted)!important}
html[data-cph-theme="dark"] .empty-title{color:var(--ink)!important}
html[data-cph-theme="dark"] .empty-desc{color:var(--muted)!important}
/* v1.18.2: dark proxy protocol selected card */
html[data-cph-theme="dark"] .proto-chip.active{background:#0b2e2a!important;border-color:#2dd4bf!important;box-shadow:0 0 0 2px rgba(45,212,191,.22)!important;color:#5eead4!important}
html[data-cph-theme="dark"] .proto-chip.active strong,html[data-cph-theme="dark"] .proto-chip.active span,html[data-cph-theme="dark"] .proto-chip.active small{color:#5eead4!important}
html[data-cph-theme="dark"] .picked{background:#0b2e2a!important;border-color:#2dd4bf!important;color:#5eead4!important}
/* login hero vertical centering + boot seam */
.cph-login-shell{min-height:100dvh;align-content:center;padding:24px 0!important}
.cph-boot{margin-top:38vh!important}
`;
  var style = document.createElement('style');
  style.id = 'cph-theme-style';
  style.textContent = css;
  document.head.appendChild(style);

  /* ---------- login hero injection ---------- */
  function isLogin() {
    return !document.querySelector('.sidebar') &&
      /验证并进入控制台/.test(document.body.textContent || '');
  }
  function enhanceLogin() {
    var mask = document.querySelector('.modal-mask');
    var box = mask && mask.querySelector('.modal-box');
    if (!box) return;
    document.body.classList.add('cph-login');
    if (mask.querySelector('.cph-login-shell')) return;
    var shell = document.createElement('div');
    shell.className = 'cph-login-shell';
    var hero = document.createElement('section');
    hero.className = 'cph-login-hero';
    hero.innerHTML =
      '<div class="mark">ZY</div>' +
      '<h1>让每一次请求，<br><em>都走对的路</em></h1>' +
      '<p>28 个通道独立隔离、权重智能调度、积分性价比一目了然。一个控制台，管好全部 AI 账号与流量。</p>' +
      '<div class="cph-login-stats">' +
      '<div><b>28</b><span>独立通道分舱</span></div>' +
      '<div><b>三协议</b><span>互转网关</span></div>' +
      '<div><b>实时</b><span>权重与健康监控</span></div></div>' +
      '<div class="cph-login-status"><i></i>控制台服务运行中 · 仅管理员可进入</div>';
    mask.insertBefore(shell, box);
    shell.appendChild(hero);
    shell.appendChild(box);
  }
  function cleanupLogin() {
    document.body.classList.remove('cph-login');
  }

  /* ---------- toggle ---------- */
  function ensureToggle() {
    if (document.getElementById('cph-theme-toggle')) return;
    var b = document.createElement('button');
    b.id = 'cph-theme-toggle';
    b.type = 'button';
    b.setAttribute('aria-label', '切换深色/浅色模式');
    b.addEventListener('click', function () {
      applyMode(document.documentElement.getAttribute('data-cph-theme') === 'dark' ? 'light' : 'dark');
    });
    document.body.appendChild(b);
    applyMode(document.documentElement.getAttribute('data-cph-theme') || initial);
  }

  var tick = function () {
    if (isLogin()) enhanceLogin(); else cleanupLogin();
    ensureToggle();
  };
  var mo = new MutationObserver(function () { tick(); });
  function start() {
    tick();
    mo.observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
