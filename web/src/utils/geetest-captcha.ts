export interface Geetest4Config {
  captchaId: string;
  apiServers?: string[];
  staticServers?: string[];
  language?: string;
}

export interface Geetest4Result {
  lot_number: string;
  captcha_output: string;
  pass_token: string;
  gen_time: string;
}

declare global {
  interface Window {
    initGeetest4?: (
      config: Record<string, any>,
      callback: (captchaObj: any) => void
    ) => void;
  }
}

const GT4_SCRIPT_URL = 'https://static.geetest.com/v4/gt4.js';

function loadGeetest4Script(staticServers?: string[]): Promise<void> {
  if (typeof window.initGeetest4 === 'function') {
    return Promise.resolve();
  }
  const hosts =
    Array.isArray(staticServers) && staticServers.length > 0
      ? staticServers
      : ['static.geetest.com', 'static.geevisit.com'];
  const urls = hosts.map((h) => `https://${h.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}/v4/gt4.js`);
  if (!urls.includes(GT4_SCRIPT_URL)) urls.unshift(GT4_SCRIPT_URL);

  return new Promise((resolve, reject) => {
    let idx = 0;
    const tryNext = () => {
      if (typeof window.initGeetest4 === 'function') {
        resolve();
        return;
      }
      if (idx >= urls.length) {
        reject(new Error('无法加载极验 v4 滑块 SDK（请检查浏览器网络或关闭广告拦截插件）'));
        return;
      }
      const old = document.getElementById('cph-geetest4-sdk');
      if (old) old.remove();
      const s = document.createElement('script');
      s.id = 'cph-geetest4-sdk';
      s.src = urls[idx++];
      s.async = true;
      s.onload = () => {
        if (typeof window.initGeetest4 === 'function') resolve();
        else tryNext();
      };
      s.onerror = () => tryNext();
      document.head.appendChild(s);
    };
    tryNext();
  });
}

export async function triggerGeetest4Captcha(cfg: Geetest4Config): Promise<Geetest4Result> {
  const captchaId = String(cfg.captchaId || '').trim();
  if (!captchaId) {
    throw new Error('缺少极验 captchaId 配置');
  }
  await loadGeetest4Script(cfg.staticServers);
  if (typeof window.initGeetest4 !== 'function') {
    throw new Error('极验 v4 初始化函数 initGeetest4 未就绪');
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let captchaInstance: any = null;
    const timeoutTimer = setTimeout(() => {
      finishErr(new Error('极验滑块验证超时，请重试'));
    }, 120_000);

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      try {
        captchaInstance?.destroy?.();
      } catch {
        // ignore
      }
    };

    const finishOk = (res: Geetest4Result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    try {
      window.initGeetest4!(
        {
          captchaId,
          product: 'bind',
          language: cfg.language || 'zho',
          ...(Array.isArray(cfg.apiServers) && cfg.apiServers.length > 0
            ? { apiServers: cfg.apiServers }
            : {}),
          ...(Array.isArray(cfg.staticServers) && cfg.staticServers.length > 0
            ? { staticServers: cfg.staticServers }
            : {}),
        },
        (captchaObj: any) => {
          captchaInstance = captchaObj;
          captchaObj
            .onReady(() => {
              if (!settled) {
                try {
                  captchaObj.showCaptcha();
                } catch (e: any) {
                  finishErr(new Error(e?.message || '拉起极验滑块失败'));
                }
              }
            })
            .onSuccess(() => {
              const val = captchaObj.getValidate?.();
              if (
                !val ||
                !val.lot_number ||
                !val.captcha_output ||
                !val.pass_token ||
                !val.gen_time
              ) {
                finishErr(new Error('极验滑块未返回完整验证参数，请重试'));
                return;
              }
              finishOk({
                lot_number: String(val.lot_number),
                captcha_output: String(val.captcha_output),
                pass_token: String(val.pass_token),
                gen_time: String(val.gen_time),
              });
            })
            .onError((err: any) => {
              finishErr(
                new Error(
                  typeof err === 'string'
                    ? err
                    : err?.msg || err?.desc?.detail || err?.message || '极验滑块加载失败'
                )
              );
            })
            .onClose(() => {
              if (!settled) {
                finishErr(new Error('已取消极验滑块验证'));
              }
            });
        }
      );
    } catch (err: any) {
      finishErr(new Error(err?.message || '触发极验滑块失败'));
    }
  });
}
