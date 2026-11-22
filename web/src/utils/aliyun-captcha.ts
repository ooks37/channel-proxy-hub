export interface AliyunCaptchaConfig {
  enabled?: boolean;
  prefix: string;
  sceneId: string;
  region?: string;
}

declare global {
  interface Window {
    AliyunCaptchaConfig?: { region: string; prefix: string };
    initAliyunCaptcha?: (opts: Record<string, any>) => void;
  }
}

const SCRIPT_URL = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
const WARMUP_MS = 2100;
let loadedKey = '';

function loadAliyunScript(region: string, prefix: string): Promise<void> {
  const key = `${region}:${prefix}`;
  if (typeof window.initAliyunCaptcha === 'function' && loadedKey === key) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const old = document.getElementById('cph-aliyun-captcha-sdk');
    if (old) old.remove();
    window.AliyunCaptchaConfig = { region, prefix };
    const s = document.createElement('script');
    s.id = 'cph-aliyun-captcha-sdk';
    s.src = SCRIPT_URL;
    s.async = true;
    s.onload = () => {
      loadedKey = key;
      resolve();
    };
    s.onerror = () => reject(new Error('无法加载阿里云验证码 SDK（请检查浏览器网络连通性）'));
    document.head.appendChild(s);
  });
}

/**
 * Runs a single-use Aliyun Captcha V3 popup verification and returns the opaque captchaVerifyParam token.
 */
export async function triggerAliyunCaptcha(cfg: AliyunCaptchaConfig): Promise<{ param: string; region: string }> {
  const prefix = (cfg.prefix || '').trim();
  const sceneId = (cfg.sceneId || '').trim();
  const region = (cfg.region || 'cn').trim() || 'cn';
  if (!prefix || !sceneId) {
    throw new Error('缺少阿里云验证码 prefix 或 sceneId 配置');
  }
  await loadAliyunScript(region, prefix);
  if (typeof window.initAliyunCaptcha !== 'function') {
    throw new Error('阿里云验证码初始化函数 initAliyunCaptcha 未就绪');
  }

  return new Promise((resolve, reject) => {
    const uid = `cph-cap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const holder = document.createElement('div');
    holder.style.position = 'fixed';
    holder.style.left = '-9999px';
    holder.style.top = '-9999px';
    const el = document.createElement('div');
    el.id = `${uid}-el`;
    const btn = document.createElement('button');
    btn.id = `${uid}-btn`;
    btn.type = 'button';
    holder.appendChild(el);
    holder.appendChild(btn);
    document.body.appendChild(holder);

    let settled = false;
    let instance: any = null;
    let warmupTimer: ReturnType<typeof setTimeout> | null = null;
    const timeoutTimer = setTimeout(() => {
      finishErr(new Error('滑块验证超时，请重试'));
    }, 90_000);

    const cleanup = () => {
      if (warmupTimer) clearTimeout(warmupTimer);
      clearTimeout(timeoutTimer);
      try {
        instance?.destroy?.();
      } catch {
        // ignore
      }
      holder.remove();
    };

    const finishOk = (param: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ param, region });
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    try {
      window.initAliyunCaptcha!({
        SceneId: sceneId,
        mode: 'popup',
        element: `#${el.id}`,
        button: `#${btn.id}`,
        language: 'cn',
        showErrorTip: true,
        zIndex: 2147483000,
        getInstance(inst: any) {
          instance = inst;
          warmupTimer = setTimeout(() => {
            if (settled) return;
            try {
              if (typeof inst?.startTracelessVerification === 'function') {
                inst.startTracelessVerification();
              } else if (typeof inst?.show === 'function') {
                inst.show();
              } else {
                btn.click();
              }
            } catch (e: any) {
              finishErr(new Error(e?.message || '拉起滑块失败'));
            }
          }, WARMUP_MS);
        },
        success(v: any) {
          const param =
            typeof v === 'string'
              ? v
              : String(v?.captchaVerifyParam || v?.verifyParam || '');
          if (!param) {
            finishErr(new Error('验证码回调未返回有效参数'));
          } else {
            finishOk(param);
          }
        },
        fail(err: any) {
          finishErr(new Error(typeof err === 'string' ? err : err?.msg || err?.message || '滑块校验未通过'));
        },
        onError(err: any) {
          finishErr(new Error(typeof err === 'string' ? err : err?.msg || err?.message || '滑块初始化异常'));
        },
        onClose() {
          if (!settled) finishErr(new Error('已取消滑块验证'));
        },
      });
    } catch (err: any) {
      finishErr(new Error(err?.message || '触发阿里云验证码失败'));
    }
  });
}
