import { describe, it, expect, vi } from 'vitest';
import { normalizeWorkBuddyOutbound } from '../../src/channels/workbuddy-shared/normalize.js';
import { buildWorkBuddyChatHeaders } from '../../src/channels/workbuddy-shared/disguise.js';
import { createWorkBuddyCnChannel } from '../../src/channels/workbuddy-cn/index.js';
import { createWorkBuddyIntlChannel } from '../../src/channels/workbuddy-intl/index.js';

describe('Task 4 / M2: WorkBuddy CN & Intl Pods (5.13.1/5.12.5 Disguise, Real Billing, Refresh & Growth)', () => {
  it('replicates exact CN 5.13.1 and Intl 5.12.5 headers including workbuddy-ai CLI/2.181.0', () => {
    const cnAcc: any = {
      id: 'workbuddy-cn-1',
      channelId: 'workbuddy-cn',
      credentials: { accessToken: 'wb-tok-123', uid: 'u-999' },
      fingerprint: {},
    };
    const cnHeaders = buildWorkBuddyChatHeaders(cnAcc, 'cn');
    expect(cnHeaders['User-Agent']).toBe('WorkBuddy/5.13.1 WorkBuddy/5.13.1 CLI/2.185.0');
    expect(cnHeaders['X-IDE-Type']).toBe('WorkBuddy');
    expect(cnHeaders['X-IDE-Version']).toBe('5.13.1');
    expect(cnHeaders['x-codebuddy-request']).toBe('1');
    expect(cnHeaders['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(cnHeaders['Origin']).toBeUndefined();
    expect(cnHeaders['X-Domain']).toBe('copilot.tencent.com');

    const intlAcc: any = {
      id: 'workbuddy-intl-1',
      channelId: 'workbuddy-intl',
      credentials: { accessToken: 'wb-intl-tok', uid: 'u-888' },
      fingerprint: {},
    };
    const intlHeaders = buildWorkBuddyChatHeaders(intlAcc, 'intl');
    expect(intlHeaders['User-Agent']).toBe('WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0');
    expect(intlHeaders['X-IDE-Version']).toBe('5.12.5');
    expect(intlHeaders['Origin']).toBeUndefined();
    expect(intlHeaders['X-Domain']).toBe('www.workbuddy.ai');
  });

  it('normalizes developer role, object tool_choice, string image_url, max_completion_tokens, leading system, and WAF neutral fallback', () => {
    const acc: any = { id: 'workbuddy-cn-1', credentials: { uid: 'uid-abc' } };
    const rawBody = {
      model: 'glm-5.2',
      max_completion_tokens: 4096,
      tool_choice: { type: 'function', function: { name: 'read_file' } },
      messages: [
        { role: 'developer', content: 'Follow rules' },
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: 'https://example.com/a.png' }],
        },
      ],
    };

    const { body, report } = normalizeWorkBuddyOutbound(rawBody, acc, false);
    expect((body.messages as any[])[0].role).toBe('system');
    expect(body.tool_choice).toBe('read_file');
    expect(body.max_tokens).toBe(4096);
    expect(body.max_completion_tokens).toBeUndefined();
    expect((body.messages as any[])[1].content[0].image_url).toEqual({ url: 'https://example.com/a.png' });
    expect(String(body.prompt_cache_key)).toContain('uid-abc');
    expect(report).toContain('developer→system 1 条');

    const degraded = normalizeWorkBuddyOutbound(rawBody, acc, true);
    expect((degraded.body.messages as any[])[0].content).toBe('You are a helpful assistant.');
  });

  it('uses real /v2/billing/meter/get-user-resource, X-Refresh-Token header refresh, Intl /v2 checkin & web keepalive', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const mockTransport: any = {
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        calls.push({ url: opts.url, headers: opts.headers || {}, body: opts.body });
        if (opts.url.includes('get-user-resource')) {
          return {
            status: 200,
            data: {
              code: 0,
              data: {
                Response: {
                  Data: {
                    Accounts: [
                      {
                        ResourceId: 'res-1',
                        PackageCode: '007_nzdH5h4Nl0',
                        PackageName: '活动赠送积分',
                        CycleCapacitySizePrecise: 200,
                        CycleCapacityRemainPrecise: 150,
                        DeductionEndTime: Date.now() + 86400_000,
                      },
                    ],
                  },
                },
              },
            },
          };
        }
        if (opts.url.includes('/auth/token/refresh')) {
          return {
            status: 200,
            data: { code: 0, data: { accessToken: 'new-tok', refreshToken: 'new-ref', expiresIn: 3600 } },
          };
        }
        if (opts.url.includes('/console/as/conversations/')) {
          return { status: 200, data: { code: 0, data: { id: 'conv-intl-123' } } };
        }
        return { status: 200, data: { code: 0, data: { streak_days: 5, reward: 100 } } };
      }),
      requestStream: vi.fn(async () => ({
        status: 200,
        stream: (async function* () {
          yield 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n';
        })(),
      })),
    };

    const cnPod = createWorkBuddyCnChannel(mockTransport);
    const intlPod = createWorkBuddyIntlChannel(mockTransport);

    const cnAcc: any = {
      id: 'workbuddy-cn-1',
      channelId: 'workbuddy-cn',
      proxyMode: 'bound',
      proxyId: 'px-1',
      credentials: { accessToken: 't1', refreshToken: 'ref-1', uid: 'u1' },
      fingerprint: {},
    };
    const intlAcc: any = {
      id: 'workbuddy-intl-1',
      channelId: 'workbuddy-intl',
      proxyMode: 'bound',
      proxyId: 'px-2',
      credentials: { accessToken: 't2', refreshToken: 'ref-2', uid: 'u2' },
      fingerprint: {},
    };

    const cnCheckin = await cnPod.executeActivity('checkin', cnAcc);
    expect(cnCheckin.success).toBe(true);
    const cnQuota = await cnPod.executeActivity('get_user_resource_summary', cnAcc);
    expect(cnQuota.quotaUpdate?.remainCredits).toBe(150);
    expect(cnQuota.quotaUpdate?.nearestExpiryAt).toBeGreaterThan(Date.now());
    await cnPod.executeActivity('growth_daily', cnAcc);
    const refreshed = await cnPod.refreshCredentials!(cnAcc);
    expect(refreshed?.credentials.accessToken).toBe('new-tok');
    await intlPod.executeActivity('checkin', intlAcc);

    expect(calls.some((c) => c.url === 'https://copilot.tencent.com/v2/billing/meter/daily-checkin')).toBe(true);
    expect(calls.some((c) => c.url === 'https://copilot.tencent.com/v2/billing/meter/get-user-resource')).toBe(true);
    expect(calls.some((c) => c.url === 'https://www.codebuddy.cn/v2/report')).toBe(true);
    const refreshCall = calls.find((c) => c.url.includes('/v2/plugin/auth/token/refresh'))!;
    expect(refreshCall.headers['X-Refresh-Token']).toBe('ref-1');
    expect(refreshCall.headers['X-Auth-Refresh-Source']).toBe('plugin');
    expect(refreshCall.body).toEqual({});
    expect(calls.some((c) => c.url === 'https://www.workbuddy.ai/v2/billing/meter/daily-checkin')).toBe(true);
    expect(calls.some((c) => c.url === 'https://www.workbuddy.ai/console/as/conversations/')).toBe(true);

    expect(cnPod.meta.activities.map((a) => a.id)).toContain('cat_travel');
    expect(cnPod.meta.activities.map((a) => a.id)).toContain('streak_manager');
    expect(intlPod.meta.activities.map((a) => a.id)).not.toContain('cat_travel');
  });
});
