/* ZYAPI login v1.18.5: restrained, product-grade login card. Login only.
   Internal console keeps pre-restyle (v1.17.8) look. No API changes. */
(function () {
  if (typeof document === 'undefined' || window.__CPH_LOGIN__) return;
  window.__CPH_LOGIN__ = true;
  var css = `
body.cph-login-page{background:#f3f5f8!important;min-height:100dvh}
body.cph-login-page .modal-mask{background:transparent!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;padding:20px!important}
body.cph-login-page .modal-box{width:100%!important;max-width:384px!important;padding:36px 36px 28px!important;
 background:#fff!important;border:1px solid #e3e8ef!important;border-radius:14px!important;
 box-shadow:0 1px 3px rgba(16,24,40,.06),0 16px 40px -24px rgba(16,24,40,.28)!important}
body.cph-login-page .brand-logo{width:42px!important;height:42px!important;border-radius:11px!important;
 font-size:14px!important;font-weight:800!important;letter-spacing:.04em;
 background:#16283f!important;color:#fff!important;box-shadow:none!important}
body.cph-login-page .brand-title{font-size:20px!important;font-weight:700!important;letter-spacing:-.01em;line-height:1.3;color:#101828!important}
body.cph-login-page .brand-sub{font-size:13px!important;line-height:1.55;color:#667085!important}
body.cph-login-page .field label{font-size:13px!important;font-weight:600!important;color:#344054!important}
body.cph-login-page input[type="password"],body.cph-login-page .cph-ux-pwdwrap input{height:44px!important;
 font-size:15px!important;border-radius:9px!important;background:#fff!important;
 border:1px solid #cfd6e0!important;color:#101828!important;box-shadow:0 1px 2px rgba(16,24,40,.04)!important;
 transition:border-color .12s ease,box-shadow .12s ease}
body.cph-login-page input[type="password"]:hover{border-color:#b6c0cf!important}
body.cph-login-page input[type="password"]:focus{border-color:#2f6fed!important;
 box-shadow:0 0 0 3px rgba(47,111,237,.16)!important;outline:none!important}
body.cph-login-page input::placeholder{color:#98a2b3!important}
body.cph-login-page .cph-ux-show{color:#667085!important;font-size:12.5px!important;font-weight:500;border-radius:7px!important}
body.cph-login-page .cph-ux-show:hover{background:#f2f4f7!important;color:#344054!important}
body.cph-login-page .btn.primary{height:44px!important;font-size:15px!important;font-weight:600!important;
 letter-spacing:.02em;border-radius:9px!important;background:#2563eb!important;
 border:1px solid #1d4ed8!important;color:#fff!important;box-shadow:0 1px 2px rgba(16,24,40,.08)!important;
 transition:background .12s ease}
body.cph-login-page .btn.primary:hover:not(:disabled){background:#1d55d6!important}
body.cph-login-page .btn.primary:active:not(:disabled){background:#1a4cbf!important}
body.cph-login-page .btn.primary:disabled{opacity:.55}
body.cph-login-page .cph-ux-login-foot{margin-top:22px!important;padding-top:16px;
 border-top:1px solid #edf0f4;color:#98a2b3!important;font-size:11.5px!important;line-height:1.6;white-space:nowrap;text-align:center}
@media(max-width:480px){body.cph-login-page .modal-box{padding:30px 24px 24px!important}}
`;
  var style = document.createElement('style');
  style.id = 'cph-login-style';
  style.textContent = css;
  document.head.appendChild(style);
  function tick() {
    var login = !document.querySelector('.sidebar') &&
      /验证并进入控制台/.test(document.body.textContent || '');
    document.body.classList.toggle('cph-login-page', !!login);
  }
  function start() {
    tick();
    new MutationObserver(tick).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
