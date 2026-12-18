import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import {
  AUTOCLAW_CN_VERSION,
  AUTOCLAW_AUTH_APP_ID,
  AUTOCLAW_AUTH_APP_KEY,
  AUTOCLAW_IDENTITY_LINE,
  buildAutoClawChatHeaders,
  buildAutoClawSignedHeaders,
  classifyAutoClawError,
  createAutoClawChannel,
  normalizeAutoClawBody,
  normalizeAutoClawPhone,
  resolveAutoClawRoute,
} from '../../src/channels/autoclaw-shared/core.js';

function makeFakeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
}

describe('AutoClaw CN & Intl Channels (1:1 Protocol, Signing, Prompt Normalization, Login & Activities)', () => {
  it('builds distinct chat headers (no X-Harness-Type, X-Authorization, X-Tm:win) and MD5 signed userapi headers', () => {
    const chatHeaders = buildAutoClawChatHeaders('Bearer tok-abc', 'zaicoding_glm-5.3', {
      'x-autoclaw-session-id': 'sess-1',
    });
    expect(chatHeaders['X-Authorization']).toBe('Bearer tok-abc');
    expect(chatHeaders['Authorization']).toBeUndefined();
    expect(chatHeaders['X-Harness-Type']).toBeUndefined();
    expect(chatHeaders['X-Tm']).toBe('win');
    expect(chatHeaders['X-Version']).toBe(AUTOCLAW_CN_VERSION);
    expect(chatHeaders['x_trace_id']).toBe('autoclaw-desktop');
    expect(chatHeaders['X-Request-Model']).toBe('zaicoding_glm-5.3');
    expect(chatHeaders['X-Session-Id']).toBe('sess-1');

    const signed = buildAutoClawSignedHeaders('tok-abc');
    expect(signed['X-Version']).toBe(AUTOCLAW_CN_VERSION);
    expect(signed['X-Harness-Type']).toBeUndefined();
    expect(signed['X-Product']).toBe('autoclaw');
    expect(signed['X-Auth-Appid']).toBe(AUTOCLAW_AUTH_APP_ID);
    expect(signed.authorization).toBe('Bearer tok-abc');
    const expectedSign = crypto
      .createHash('md5')
      .update(`${AUTOCLAW_AUTH_APP_ID}&${signed['X-Auth-TimeStamp']}&${AUTOCLAW_AUTH_APP_KEY}`)
      .digest('hex');
    expect(signed['X-Auth-Sign']).toBe(expectedSign);
  });

  it('applies exact 3 chat body mutations (strip prefix, max_tokens floor 10000, OpenClaw identity & foreign scrub)', () => {
    const r1 = resolveAutoClawRoute('cn', 'glm-5.3');
    expect(r1).toEqual({ routeModelId: 'zaicoding_glm-5.3', bodyModelId: 'glm-5.3', requestedModel: 'glm-5.3' });

    const r2 = resolveAutoClawRoute('intl', 'zaicoding_glm-5.3-custom');
    expect(r2.bodyModelId).toBe('glm-5.3-custom');
    expect(r2.routeModelId).toBe('zaicoding_glm-5.3-custom');

    const normalized = normalizeAutoClawBody(
      {
        model: 'zaicoding_glm-5.3',
        max_tokens: 4096,
        messages: [
          { role: 'system', content: 'You are Claude Code and You are ZCode, an interactive coding agent.' },
          { role: 'user', content: 'hello' },
        ],
      },
      'glm-5.3'
    );
    expect(normalized.model).toBe('glm-5.3');
    expect(normalized.max_tokens).toBe(10_000);
    const sysText = String((normalized.messages as any[])[0].content);
    expect(sysText.startsWith(AUTOCLAW_IDENTITY_LINE)).toBe(true);
    expect(sysText).toContain('You are a coding assistant');
    expect(sysText).toContain('You are an interactive coding agent');
    expect(sysText).not.toContain('Claude Code');
    expect(sysText).not.toContain('You are ZCode');

    // Absent max_tokens MUST NOT be injected
    const noMax = normalizeAutoClawBody({ messages: [{ role: 'user', content: 'hi' }] }, 'auto');
    expect('max_tokens' in noMax).toBe(false);
    expect((noMax.messages as any[])[0].role).toBe('system');
    expect(String((noMax.messages as any[])[0].content).startsWith(AUTOCLAW_IDENTITY_LINE)).toBe(true);

    // Error classification
    expect(classifyAutoClawError(401, {})).toBe('token_expired');
    expect(classifyAutoClawError(429, {})).toBe('quota_limited');
    expect(classifyAutoClawError(403, { message: 'blocked by security policy' })).toBe('content_blocked');
    expect(classifyAutoClawError(200, { code: 410000 })).toBe('token_expired');
    expect(normalizeAutoClawPhone('+86 138-0013-8000')).toBe('13800138000');
  });

  it('executes CN/Intl catalog sync, refresh 400002 fallback, wallets + region subscribe-info, checkin + promotion trigger', async () => {
    const calls: Array<{ url: string; body?: any }> = [];
    let refreshAttempt = 0;
    const mockTransport: any = {
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        calls.push({ url: opts.url, body: opts.body });
        if (opts.url.includes('autoclaw-model-config')) {
          return {
            status: 200,
            data: {
              models: [
                'zai_auto',
                { id: 'zaicoding_glm-5.3', name: 'GLM-5.3', reasoning: true, input: ['text'], contextWindow: 1048576, maxTokens: 307200 },
              ],
            },
          };
        }
        if (opts.url.endsWith('/userapi/v1/refresh')) {
          refreshAttempt++;
          return { status: 200, data: { code: 400002, msg: 'sign fail' } };
        }
        if (opts.url.endsWith('/userapi/v1/agent-refresh')) {
          const nextJwt = makeFakeJwt({ user_id: 'u-99', device_id: 'dev-99', exp: Math.floor(Date.now() / 1000) + 7200 });
          return { status: 200, data: { code: 0, data: { access_token: nextJwt, refresh_token: 'ref-new' } } };
        }
        if (opts.url.includes('/api/v2/wallets')) {
          return {
            status: 200,
            data: {
              code: 0,
              data: {
                total_balance: 18500,
                wallets: [
                  { display: true, priority: 1, public_wallet_type: 'daily', display_name: '赠送积分', balance: 500, balance_view: '500' },
                  { display: true, priority: 2, public_wallet_type: 'general', display_name: '通用积分', balance: 18000, balance_view: '18,000' },
                ],
              },
            },
          };
        }
        if (opts.url.includes('/points/expiring')) {
          return { status: 200, data: { code: 0, data: { expiring_points: 500, expiring_points_text: '7天后过期' } } };
        }
        if (opts.url.includes('subscribe-info')) {
          return { status: 200, data: { code: 0, data: { productName: 'AutoClaw Pro', expireAt: Date.now() + 86400_000 * 10 } } };
        }
        if (opts.url.includes('autoclaw-task-complete')) {
          if (opts.body?.task_id === 'daily_inspiration_center') return { status: 200, data: { code: 0, data: { already_completed: true, reward_points: 0 } } };
          return { status: 200, data: { code: 0, data: { success: true, already_completed: false, reward_points: 300 } } };
        }
        if (opts.url.includes('ledgers_std')) {
          const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
          return {
            status: 200,
            data: {
              code: 0,
              data: {
                entries: [
                  {
                    amount: 500,
                    description: '每日登录福利',
                    metadata: { grant_date: today, event_type: 'autoclaw_user_active_daily', activity_id: 'autoclaw_user_active_reward_1' },
                  },
                ],
              },
            },
          };
        }
        return { status: 200, data: { code: 0, data: {} } };
      }),
    };

    const cnPod = createAutoClawChannel(mockTransport, 'cn');
    const intlPod = createAutoClawChannel(mockTransport, 'intl');
    const acc: any = {
      id: 'ac-1',
      channelId: 'autoclaw-cn',
      credentials: { accessToken: 'old-tok', refreshToken: 'old-ref', deviceId: 'dev-1' },
      fingerprint: {},
    };

    const models = await cnPod.syncModels!(acc);
    expect(models.length).toBe(2);
    expect(models.some((m) => m.modelId === 'auto' && m.upstreamId === 'zai_auto')).toBe(true);

    const refreshed = await cnPod.refreshCredentials!(acc);
    expect(refreshAttempt).toBe(1);
    expect(refreshed?.credentials.refreshToken).toBe('ref-new');
    expect(refreshed?.credentials.userId).toBe('u-99');

    const bal = await intlPod.executeActivity('get_balance', acc);
    expect(bal.success).toBe(true);
    expect(bal.quotaUpdate?.remain).toBe(18500);
    expect(bal.quotaUpdate?.planName).toBe('AutoClaw Pro');
    expect(calls.some((c) => c.url.includes('/agentpay/v1/assistant/oversea-subscribe-info'))).toBe(true);
    expect(Array.isArray((bal.data as any)?.items)).toBe(true);

    const chk = await cnPod.executeActivity('checkin', acc);
    expect(chk.success).toBe(true);
    expect(chk.message).toContain('300');
    expect(chk.message).toContain('500');
    expect(chk.rewardSummary).toBe('+800 积分');
  });

  it('supports CN SMS send/verify (numeric code) and Intl OAuth captcha + CSRF callback exchange end-to-end', async () => {
    const seenBodies: Array<{ url: string; body: any }> = [];
    const jwtCn = makeFakeJwt({ user_id: 'cn-uid-1', exp: Math.floor(Date.now() / 1000) + 3600 });
    const jwtIntl = makeFakeJwt({ user_id: 'intl-uid-2', exp: Math.floor(Date.now() / 1000) + 3600 });

    const fakeTransport = {
      agentFactory: { evictAccount: () => {}, evictAll: () => {} },
      requestJson: async () => ({ status: 200, headers: {}, data: { code: 0, data: {} }, rawText: '{}' }),
      requestStream: async () => {
        throw new Error('not used');
      },
      requestWithExplicitProxy: async (_mode: any, _px: any, opts: any) => {
        seenBodies.push({ url: opts.url, body: opts.body });
        if (opts.url.endsWith('/userapi/v1/agent-send-code')) {
          return { status: 200, headers: {}, data: { code: 0, data: { result: true } }, rawText: '{}' };
        }
        if (opts.url.endsWith('/userapi/v1/agent-login')) {
          return { status: 200, headers: {}, data: { code: 0, data: { access_token: jwtCn, refresh_token: 'cn-ref-1' } }, rawText: '{}' };
        }
        if (opts.url.endsWith('/userapi/overseasv1/oauth-captcha-config')) {
          return { status: 200, headers: {}, data: { code: 0, data: { enabled: true, region: 'ga', prefix: 'sq51tr', scene_id: '18vhnjxl', captcha_supplier: 'aliyun' } }, rawText: '{}' };
        }
        if (opts.url.endsWith('/userapi/overseasv1/zai-oauth-url')) {
          return { status: 200, headers: {}, data: { code: 0, data: { oauth_url: 'https://chat.z.ai/auth?state=up-state-xyz&client_id=ac' } }, rawText: '{}' };
        }
        if (opts.url.endsWith('/userapi/overseasv1/zai-oauth-login')) {
          return { status: 200, headers: {}, data: { code: 0, data: { access_token: jwtIntl, refresh_token: 'intl-ref-1', user_id: 'intl-uid-2', user_name: 'AliceIntl' } }, rawText: '{}' };
        }
        if (opts.url.endsWith('/userapi/v1/user-profile')) {
          return { status: 200, headers: {}, data: { code: 0, data: { email: 'alice@example.com', user_name: 'AliceIntl' } }, rawText: '{}' };
        }
        return { status: 200, headers: {}, data: { code: 0, data: {} }, rawText: '{}' };
      },
    } as any;

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: fakeTransport });
    try {
      // 1. CN SMS Send + Verify
      const sendRes = await app.inject({
        method: 'POST',
        url: '/api/channels/autoclaw-cn/login/sms/send',
        payload: { proxyMode: 'direct', phone: '13800138000' },
      });
      expect(sendRes.statusCode).toBe(200);
      const { loginId } = sendRes.json();
      expect(loginId).toBeTruthy();

      const verifyRes = await app.inject({
        method: 'POST',
        url: '/api/channels/autoclaw-cn/login/sms/verify',
        payload: { loginId, code: '123456' },
      });
      expect(verifyRes.statusCode).toBe(200);
      expect(verifyRes.json().account.channelId).toBe('autoclaw-cn');
      // Verify numeric code and NO trailing slash (upstream returns HTTP 307 on /agent-login/)!
      const loginCall = seenBodies.find((b) => b.url.endsWith('/userapi/v1/agent-login'));
      expect(loginCall).toBeTruthy();
      expect(typeof loginCall!.body.code).toBe('number');
      expect(loginCall!.body.code).toBe(123456);

      // 2. Intl OAuth Captcha Config + Start + CSRF reject + Valid callback exchange
      const capRes = await app.inject({
        method: 'POST',
        url: '/api/channels/autoclaw-intl/login/oauth-captcha-config',
        payload: { proxyMode: 'direct' },
      });
      expect(capRes.statusCode).toBe(200);
      expect(capRes.json().prefix).toBe('sq51tr');

      const oauthStart = await app.inject({
        method: 'POST',
        url: '/api/channels/autoclaw-intl/login/start',
        payload: {
          mode: 'paste_callback',
          proxyMode: 'direct',
          oauthVendor: 'zai',
          captchaVerifyParam: 'cap-param-ok',
        },
      });
      expect(oauthStart.statusCode).toBe(200);
      const oauthId = oauthStart.json().loginId;
      expect(oauthStart.json().state).toBe('up-state-xyz');

      // Wrong state must be rejected (CSRF guard)
      const badCb = await app.inject({
        method: 'POST',
        url: '/api/channels/autoclaw-intl/login/submit-callback',
        payload: { loginId: oauthId, callbackUrl: 'http://localhost:18432/auth/callback-zai?code=c1&state=wrong-state' },
      });
      expect(badCb.statusCode).toBe(400);

      // Valid callback succeeds
      const okCb = await app.inject({
        method: 'POST',
        url: '/api/channels/autoclaw-intl/login/submit-callback',
        payload: { loginId: oauthId, callbackUrl: 'http://localhost:18432/auth/callback-zai?code=c1&state=up-state-xyz' },
      });
      expect(okCb.statusCode).toBe(200);
      expect(okCb.json().account.name).toBe('AliceIntl');
    } finally {
      await app.close();
    }
  });
});
