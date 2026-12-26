// Keep the full console and its dependencies out of unauthenticated page loads.
const root = document.getElementById('app');
const assets = document.getElementById('console-assets').content;
const tokenKey = 'cph_admin_token';

function retry(message) {
  root.innerHTML = '<div class="cph-boot" role="alert"><p></p><button type="button">重新加载</button></div>';
  root.querySelector('p').textContent = message;
  root.querySelector('button').onclick = () => location.reload();
}

async function enter() {
  root.innerHTML = '<div class="cph-boot" role="status">正在加载控制台…</div>';
  const { protocol, main } = assets.querySelector('[data-main]').dataset;
  const css = assets.querySelector('link[rel=stylesheet]').cloneNode();
  const styles = new Promise((resolve, reject) => { css.onload = resolve; css.onerror = reject; });
  document.head.append(assets.querySelector('link[rel=modulepreload]').cloneNode(), css);
  try {
    await Promise.all([styles, import(protocol)]);
    await import(main);
  } catch {
    retry('控制台资源加载失败，请检查网络后重试。');
  }
}

function login() {
  root.innerHTML = `<style>
    #gate{display:grid;place-items:center;min-height:100dvh;padding:16px;box-sizing:border-box}
    #gate form{box-sizing:border-box;width:100%;min-width:0;color:#16283f}
    #gate h1{margin:0 0 24px}#gate label{display:block;margin-bottom:8px}
    #gate button{cursor:pointer;background:none;border:none}#gate .primary{width:100%;margin-top:16px}
    #gate [role=alert]{color:#b42318;margin-top:8px}#gate [role=alert]:empty{display:none}
    #gate .cph-ux-login-foot{white-space:normal!important}
  </style><div id="gate" class="modal-mask"><form class="modal-box">
    <h1 class="brand-title">ZYAPI 管理控制台</h1>
    <div class="field"><label for="admin-pass">管理员密码</label>
    <input id="admin-pass" name="password" type="password" required autocomplete="current-password">
    <button type="button" aria-controls="admin-pass">显示</button></div>
    <div role="alert"></div><button type="submit" class="btn primary">验证并进入控制台</button>
  </form></div>`;
  const form = root.querySelector('form');
  const input = form.querySelector('input');
  const toggle = form.querySelector('[aria-controls]');
  const submit = form.querySelector('[type=submit]');
  const error = form.querySelector('[role=alert]');
  toggle.onclick = () => {
    input.type = input.type === 'password' ? 'text' : 'password';
    toggle.textContent = input.type === 'password' ? '显示' : '隐藏';
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    error.textContent = '';
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: input.value }), signal: AbortSignal.timeout(15000),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        error.textContent = data.error || '登录失败，请重试。';
        input.select();
        return;
      }
      input.value = '';
      if (data.token) localStorage.setItem(tokenKey, data.token);
      await enter();
    } catch {
      error.textContent = '登录请求未完成，请检查网络及浏览器存储设置。';
    } finally { submit.disabled = false; }
  };
}

async function boot() {
  try {
    const token = localStorage.getItem(tokenKey);
    const res = await fetch('/api/auth/status', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      cache: 'no-store', signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error();
    const status = await res.json();
    if (status.authenticated === true) return enter();
    if (status.authenticated !== false) throw new Error();
    login();
  } catch { retry('无法读取登录状态，请检查网络及浏览器存储设置。'); }
}
boot();
