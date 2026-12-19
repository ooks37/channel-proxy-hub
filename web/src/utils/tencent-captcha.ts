export interface TencentCaptchaResult {
  ticket: string;
  randstr: string;
}

declare global {
  interface Window {
    TencentCaptcha?: new (
      appId: string,
      callback: (res: { ret: number; ticket?: string; randstr?: string; errorCode?: number; errorMessage?: string }) => void,
      options?: Record<string, any>
    ) => { show: () => void; destroy?: () => void };
  }
}

const TENCENT_CAPTCHA_URL = 'https://turing.captcha.qcloud.com/TJCaptcha.js';

function loadTencentCaptchaScript(): Promise<void> {
  if (typeof window.TencentCaptcha === 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const old = document.getElementById('cph-tencent-captcha-sdk');
    if (old) old.remove();
    const s = document.createElement('script');
    s.id = 'cph-tencent-captcha-sdk';
    s.src = TENCENT_CAPTCHA_URL;
    s.async = true;
    s.onload = () => {
      if (typeof window.TencentCaptcha === 'function') resolve();
      else reject(new Error('腾讯安全滑块 SDK 加载异常'));
    };
    s.onerror = () => reject(new Error('无法加载腾讯安全滑块 SDK（请检查浏览器网络或关闭广告拦截插件）'));
    document.head.appendChild(s);
  });
}

export async function triggerTencentCaptcha(captchaAppId: string): Promise<TencentCaptchaResult> {
  const appId = String(captchaAppId || '').trim();
  if (!appId) {
    throw new Error('缺少腾讯安全滑块 captchaAppId 配置');
  }
  await loadTencentCaptchaScript();
  if (typeof window.TencentCaptcha !== 'function') {
    throw new Error('腾讯安全滑块构造函数 TencentCaptcha 未就绪');
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let instance: { show: () => void; destroy?: () => void } | null = null;
    const timeoutTimer = setTimeout(() => {
      finishErr(new Error('腾讯安全滑块验证超时，请重试'));
    }, 120_000);

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      try {
        instance?.destroy?.();
      } catch {
        // ignore
      }
    };

    const finishOk = (res: TencentCaptchaResult) => {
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
      instance = new window.TencentCaptcha!(appId, (res) => {
        if (res && res.ret === 0 && res.ticket && res.randstr) {
          finishOk({ ticket: String(res.ticket), randstr: String(res.randstr) });
        } else if (res && res.ret === 2) {
          finishErr(new Error('已取消腾讯安全滑块验证'));
        } else {
          finishErr(new Error(res?.errorMessage || `腾讯安全滑块校验未通过 (ret=${res?.ret ?? 'unknown'})`));
        }
      });
      instance.show();
    } catch (err: any) {
      finishErr(new Error(err?.message || '拉起腾讯安全滑块失败'));
    }
  });
}
