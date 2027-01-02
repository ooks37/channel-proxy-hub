import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { buildApp } from '../../src/app.js';
import { zcodeCaptchaPool } from '../../src/channels/zcode-shared/captcha-pool.js';
import { extractCaptchaTasks, resolveCheckinCaptchas } from '../../web/overlays/cph-activities-v2.js';

describe('Unified Check-in + Inline Slider Verification (No Split Captcha UI)', () => {
  it('POST /api/global/run-checkins and /run-daily-all return captchaPending for Raccoon & ZCode without counting captcha as failure, and today summary clears captcha once claimed', async () => {
    let raccoonClaimed = false;
    const mockTransport: any = {
      agentFactory: { evictAccount() {}, evictAll() {} },
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        const u = String(opts.url || '');
        if (u.includes('/office/v3/setting_info')) {
          return {
            status: 200,
            data: {
              code: 0,
              data: {
                daily_point_claim: {
                  enabled: true,
                  status: raccoonClaimed ? 'claimed' : 'claimable',
                  points: 500,
                },
              },
            },
            rawText: '{}',
          };
        }
        if (u.includes('/points/v2/daily-claim/prepare')) {
          return { status: 200, data: { code: 0, data: { claim_token: 'ct-merge-1', points: 500 } }, rawText: '{}' };
        }
        if (u.includes('/points/v2/daily-claim')) {
          if (opts.body?.captcha_param === 'good-rc-param') {
            raccoonClaimed = true;
            return {
              status: 200,
              data: { code: 0, data: { status: 'claimed', granted_points: 500, available_points: 9500 } },
              rawText: '{}',
            };
          }
          return { status: 200, data: { code: 1000201, message: 'captcha invalid' }, rawText: '{}' };
        }
        if (u.includes('/points/v1/balance')) {
          return { status: 200, data: { code: 0, data: { available_points: raccoonClaimed ? 9500 : 9000 } }, rawText: '{}' };
        }
        if (u.includes('/event/report')) return { status: 200, data: { code: 0 }, rawText: '{"code":0}' };
        if (u.includes('/billing/balance')) return { status: 200, data: { code: 0, data: { plans: [], balances: [] } }, rawText: '{}' };
        if (u.includes('/billing/preview')) {
          return {
            status: 200,
            data: { code: 0, data: { plans: [{ plan_id: 'zc-pack-1', name: 'ZCode 每日礼包', priority: 100 }] } },
            rawText: '{}',
          };
        }
        if (u.includes('/marketing/touch')) return { status: 200, data: { code: 0, data: { deliveries: [] } }, rawText: '{}' };
        if (u.includes('/client/configs')) {
          return {
            status: 200,
            data: { code: 0, data: { configs: { captcha: { enabled: true, prefix: 'no8xfe', region: 'sgp', sceneId: '11xygtvd', skip_model_request: true } } } },
            rawText: '{}',
          };
        }
        if (u.includes('/billing/claim')) {
          const cap = opts.headers?.['X-Aliyun-Captcha-Verify-Param'] || opts.headers?.['x-aliyun-captcha-verify-param'];
          if (cap === 'good-zc-param') {
            return { status: 200, data: { code: 0, data: { plan: { plan_id: 'zc-pack-1', name: 'ZCode 每日礼包' } } }, rawText: '{}' };
          }
          return { status: 200, data: { code: 3007, msg: 'captcha required' }, rawText: '{}' };
        }
        return { status: 200, data: { code: 0, data: {} }, rawText: '{}' };
      }),
    };

    zcodeCaptchaPool.clearPendingClaims();
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
      const rcCreate = await app.inject({
        method: 'POST',
        url: '/api/channels/raccoon/accounts',
        payload: { name: 'RC-Unified-1', credentials: { accessToken: 'rc-tok-1' } },
      });
      expect(rcCreate.statusCode).toBe(200);
      const rcAccId = rcCreate.json().account.id;

      const payloadB64 = Buffer.from(JSON.stringify({ sub: 'u-zc-1', exp: Math.floor(Date.now() / 1000) + 86400 })).toString('base64url');
      const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${payloadB64}.sig`;
      const zcCreate = await app.inject({
        method: 'POST',
        url: '/api/channels/zcode-cn/accounts',
        payload: { name: 'ZC-Unified-1', credentials: { jwt: fakeJwt, zcodePlan: 'start-plan' } },
      });
      expect(zcCreate.statusCode).toBe(200);
      const zcAccId = zcCreate.json().account.id;

      // 1. Global check-in collects captchaPending for both Raccoon & ZCode with totalFailed = 0
      const gRes = await app.inject({
        method: 'POST',
        url: '/api/global/run-checkins',
        payload: { channelIds: ['raccoon', 'zcode-cn'], onlyPending: true },
      });
      expect(gRes.statusCode).toBe(200);
      const gBody = gRes.json();
      expect(gBody.totalFailed).toBe(0);
      expect(gBody.totalCaptchaRequired).toBe(2);
      expect(gBody.captchaPending).toHaveLength(2);
      const rcTask = gBody.captchaPending.find((x: any) => x.channelId === 'raccoon');
      const zcTask = gBody.captchaPending.find((x: any) => x.channelId === 'zcode-cn');
      expect(rcTask).toMatchObject({ accountId: rcAccId, activityId: 'checkin', points: 500 });
      expect(rcTask.captchaConfig?.prefix).toBe('hk1r5l');
      expect(zcTask).toMatchObject({ accountId: zcAccId, activityId: 'daily_claim', code: 3007, planId: 'zc-pack-1' });
      expect(zcTask.captchaConfig?.prefix).toBe('no8xfe');

      // 2. Overview today summary reflects todayCheckinCaptcha=1 & todayCheckinFail=0 (NOT red failure!)
      const ovBefore = (await app.inject({ method: 'GET', url: '/api/global/overview' })).json();
      const rcOv1 = ovBefore.channels.find((c: any) => c.channelId === 'raccoon');
      const zcOv1 = ovBefore.channels.find((c: any) => c.channelId === 'zcode-cn');
      expect(rcOv1.todayCheckinCaptcha).toBe(1);
      expect(rcOv1.todayCheckinFail).toBe(0);
      expect(zcOv1.todayCheckinCaptcha).toBe(1);
      expect(zcOv1.todayCheckinFail).toBe(0);

      // 3. Per-channel /run-daily-all also returns captchaPending
      const daRes = (await app.inject({
        method: 'POST',
        url: '/api/channels/raccoon/activities/run-daily-all',
        payload: { onlyPending: true },
      })).json();
      expect(daRes.captchaPending).toHaveLength(1);
      expect(daRes.captchaPending[0].accountId).toBe(rcAccId);

      // 4. Inline resolveCheckinCaptchas executes both Raccoon (verify callback) and ZCode (traceless/slider) right into check-in!
      const capOut = await resolveCheckinCaptchas(gBody.captchaPending, {
        interStepDelayMs: 0,
        apiFetch: async (url: string, opts?: any) => {
          const r = await app.inject({
            method: (opts?.method || 'GET') as any,
            url,
            payload: opts?.body ? JSON.parse(opts.body) : undefined,
          });
          return r.json();
        },
        openAliyunCaptcha: async (cfg: any) => {
          if (typeof cfg.verify === 'function') {
            // Simulate first slide failing with 1000201 -> captchaFailed: true, second succeeding
            const bad = await cfg.verify('bad-rc-param');
            expect(bad.ok).toBe(false);
            expect(bad.captchaFailed).toBe(true);
            const ok = await cfg.verify('good-rc-param');
            expect(ok.ok).toBe(true);
            return { param: 'good-rc-param', region: cfg.region, result: ok.result };
          }
          expect(cfg.tryTraceless).toBe(true);
          return { param: 'good-zc-param', region: cfg.region };
        },
      });
      expect(capOut.total).toBe(2);
      expect(capOut.succeeded).toBe(2);
      expect(capOut.failed).toBe(0);
      expect(capOut.cancelled).toBe(false);

      // 5. After inline slider check-in completes, Overview shows todayCheckinOk=1, todayCheckinCaptcha=0, todayCheckinFail=0!
      const ovAfter = (await app.inject({ method: 'GET', url: '/api/global/overview' })).json();
      const rcOv2 = ovAfter.channels.find((c: any) => c.channelId === 'raccoon');
      const zcOv2 = ovAfter.channels.find((c: any) => c.channelId === 'zcode-cn');
      expect(rcOv2.todayCheckinOk).toBe(1);
      expect(rcOv2.todayCheckinCaptcha).toBe(0);
      expect(rcOv2.todayCheckinFail).toBe(0);
      expect(zcOv2.todayCheckinOk).toBe(1);
      expect(zcOv2.todayCheckinCaptcha).toBe(0);
      expect(zcOv2.todayCheckinFail).toBe(0);
      expect(zcodeCaptchaPool.getPendingClaims('cn')).toHaveLength(0);
    } finally {
      zcodeCaptchaPool.clearPendingClaims();
      await app.close();
    }
  });

  it('extractCaptchaTasks deduplicates multi-shape responses and resolveCheckinCaptchas stops cleanly on user cancellation', async () => {
    const tasks = extractCaptchaTasks({
      captchaPending: [
        { channelId: 'raccoon', activityId: 'checkin', accountId: 'a1', captchaConfig: { prefix: 'hk1r5l', sceneId: '1pkmy0x3', region: 'cn' } },
        { channelId: 'raccoon', activityId: 'checkin', accountId: 'a2', captchaConfig: { prefix: 'hk1r5l', sceneId: '1pkmy0x3', region: 'cn' } },
      ],
      steps: [
        {
          activityId: 'checkin',
          results: [
            { accountId: 'a1', success: false, data: { captchaRequired: true, captchaConfig: { prefix: 'hk1r5l', sceneId: '1pkmy0x3', region: 'cn' } } },
          ],
        },
      ],
    }, { channelId: 'raccoon' });
    expect(tasks).toHaveLength(2);

    let calls = 0;
    const out = await resolveCheckinCaptchas(tasks, {
      interStepDelayMs: 0,
      apiFetch: async () => ({ result: { success: true } }),
      openAliyunCaptcha: async () => {
        calls++;
        throw new Error('已取消滑块验证');
      },
    });
    expect(calls).toBe(1);
    expect(out.cancelled).toBe(true);
    expect(out.succeeded).toBe(0);
  });

  it('frontend overlays and release bundle merge slider verification into check-in and contain NO split standalone slider panels/buttons', () => {
    const root = path.resolve(process.cwd());
    const av2 = fs.readFileSync(path.join(root, 'web/overlays/cph-activities-v2.js'), 'utf8');
    const pro = fs.readFileSync(path.join(root, 'web/overlays/cph-pro-views.js'), 'utf8');
    const studios = fs.readFileSync(path.join(root, 'web/overlays/cph-pod-studios.js'), 'utf8');
    const main = fs.readFileSync(path.join(root, 'web/release/index-BFEKiyvp.js'), 'utf8');

    // No split slider panels or manual captcha pool pre-solve buttons in UI
    for (const forbidden of ['小浣熊每日积分滑块直领', '弹出官方滑块逐号领取', 'ZCode 礼包直领与验证池', '+1 预存验证', '连续验证补领全部']) {
      expect(av2.includes(forbidden), `cph-activities-v2.js must not contain split UI "${forbidden}"`).toBe(false);
    }
    // Unified inline slider engine wired into ALL check-in entry points
    expect(av2).toContain('resolveCheckinCaptchas');
    expect(av2).toContain('extractCaptchaTasks');
    expect(pro).toContain('resolveCheckinCaptchas');
    expect(pro).toContain('runChannelCheckinNow');
    expect(studios).toContain('resolveCheckinCaptchas');
    expect(main).toContain('resolveCheckinCaptchas');
    expect(main).toContain('startsWith("zcode-")');
  });
});
