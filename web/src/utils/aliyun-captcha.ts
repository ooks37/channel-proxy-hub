export interface AliyunCaptchaVerifyOutcome {
  ok: boolean;
  captchaFailed?: boolean;
  error?: string;
  result?: any;
}

export interface AliyunCaptchaConfig {
  enabled?: boolean;
  prefix: string;
  sceneId: string;
  region?: string;
  /**
   * Optional server-side verification hook invoked inside Aliyun Captcha 2.0
   * `captchaVerifyCallback`. Returning `{ ok: false, captchaFailed: true }`
   * lets the official popup automatically refresh the puzzle for an in-place retry.
   */
  verify?: (captchaVerifyParam: string) => Promise<AliyunCaptchaVerifyOutcome>;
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
    try {
      delete (window as any).initAliyunCaptcha;
    } catch {
      (window as any).initAliyunCaptcha = undefined;
    }
    window.AliyunCaptchaConfig = { region, prefix };
    const s = document.createElement('script');
    s.id = 'cph-aliyun-captcha-sdk';
    s.src = `${SCRIPT_URL}?cph_k=${encodeURIComponent(key)}`;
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
 * Runs a single-use Aliyun Captcha 2.0/V3 popup verification in the user's real browser
 * and returns the opaque captchaVerifyParam token (plus optional server verify result).
 */
export async function triggerAliyunCaptcha(
  cfg: AliyunCaptchaConfig
): Promise<{ param: string; region: string; result?: any }> {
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
    const el = document.createElement('div');
    el.id = `${uid}-el`;
    const btn = document.createElement('button');
    btn.id = `${uid}-btn`;
    btn.type = 'button';
    btn.hidden = true;
    document.body.appendChild(el);
    document.body.appendChild(btn);

    let settled = false;
    let verifying = false;
    let verifiedOutcome: { param: string; region: string; result?: any } | null = null;
    let instance: any = null;
    let warmupTimer: ReturnType<typeof setTimeout> | null = null;
    let bizFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const timeoutTimer = setTimeout(() => {
      finishErr(new Error('滑块验证超时，请重试'));
    }, 120_000);

    const cleanup = () => {
      if (warmupTimer) clearTimeout(warmupTimer);
      if (bizFallbackTimer) clearTimeout(bizFallbackTimer);
      clearTimeout(timeoutTimer);
      try {
        if (typeof instance?.destroyCaptcha === 'function') {
          instance.destroyCaptcha();
        } else {
          instance?.destroy?.();
        }
      } catch {
        // ignore
      }
      el.remove();
      btn.remove();
    };

    const finishOk = (payload: { param: string; region: string; result?: any }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(payload);
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    try {
      const rem = Math.min(1, Math.max(0.75, ((typeof window !== 'undefined' ? window.innerWidth : 1024) - 24) / 360));
      window.initAliyunCaptcha!({
        SceneId: sceneId,
        mode: 'popup',
        element: `#${el.id}`,
        button: `#${btn.id}`,
        language: 'cn',
        rem,
        slideStyle: { width: 360, height: 40 },
        showErrorTip: true,
        zIndex: 2147483000,
        getInstance(inst: any) {
          instance = inst;
          warmupTimer = setTimeout(async () => {
            if (settled) return;
            try {
              if (typeof inst?.show === 'function') {
                await inst.show();
                if (!settled && typeof inst?.startTracelessVerification === 'function') {
                  await inst.startTracelessVerification();
                }
              } else if (typeof inst?.startTracelessVerification === 'function') {
                inst.startTracelessVerification();
              } else {
                btn.click();
              }
            } catch (e: any) {
              finishErr(new Error(e?.message || '拉起滑块失败'));
            }
          }, WARMUP_MS);
        },
        async captchaVerifyCallback(captchaVerifyParam: any) {
          const param =
            typeof captchaVerifyParam === 'string'
              ? captchaVerifyParam
              : String(captchaVerifyParam?.captchaVerifyParam || captchaVerifyParam?.verifyParam || '');
          if (settled || !param) {
            return { captchaResult: false, bizResult: false };
          }
          if (verifiedOutcome) {
            return { captchaResult: true, bizResult: true };
          }
          if (!cfg.verify) {
            verifiedOutcome = { param, region };
            bizFallbackTimer = setTimeout(() => {
              if (verifiedOutcome) finishOk(verifiedOutcome);
            }, 350);
            return { captchaResult: true, bizResult: true };
          }
          if (verifying) {
            return { captchaResult: false, bizResult: false };
          }
          verifying = true;
          try {
            const outcome = await cfg.verify(param);
            if (outcome.ok) {
              verifiedOutcome = { param, region, result: outcome.result };
              bizFallbackTimer = setTimeout(() => {
                if (verifiedOutcome) finishOk(verifiedOutcome);
              }, 450);
              return { captchaResult: true, bizResult: true };
            }
            if (outcome.captchaFailed) {
              return { captchaResult: false, bizResult: false };
            }
            finishErr(new Error(outcome.error || '业务校验失败'));
            return { captchaResult: true, bizResult: false };
          } catch (err: any) {
            if (err?.captchaFailed) {
              return { captchaResult: false, bizResult: false };
            }
            finishErr(err instanceof Error ? err : new Error(String(err?.message || err || '验证码提交失败')));
            return { captchaResult: true, bizResult: false };
          } finally {
            verifying = false;
          }
        },
        onBizResultCallback(bizResult: boolean) {
          if (bizResult && verifiedOutcome) {
            finishOk(verifiedOutcome);
          }
        },
        success(v: any) {
          if (settled || cfg.verify) return;
          const param =
            typeof v === 'string'
              ? v
              : String(v?.captchaVerifyParam || v?.verifyParam || '');
          if (!param) {
            finishErr(new Error('验证码回调未返回有效参数'));
          } else {
            finishOk({ param, region });
          }
        },
        fail(err: any) {
          if (cfg.verify) return;
          finishErr(new Error(typeof err === 'string' ? err : err?.msg || err?.message || '滑块校验未通过'));
        },
        onError(err: any) {
          finishErr(new Error(typeof err === 'string' ? err : err?.msg || err?.message || '滑块初始化异常'));
        },
        onClose(reason?: any) {
          if (!settled && !verifiedOutcome && (!reason || reason === 'userDismiss')) {
            finishErr(new Error('已取消滑块验证'));
          }
        },
      });
    } catch (err: any) {
      finishErr(new Error(err?.message || '触发阿里云验证码失败'));
    }
  });
}
