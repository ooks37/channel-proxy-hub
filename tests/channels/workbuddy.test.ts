import { describe, it, expect, vi } from 'vitest';
import { normalizeWorkBuddyOutbound } from '../../src/channels/workbuddy-shared/normalize.js';
import { buildWorkBuddyChatHeaders } from '../../src/channels/workbuddy-shared/disguise.js';
import { createWorkBuddyCnChannel } from '../../src/channels/workbuddy-cn/index.js';
import { createWorkBuddyIntlChannel } from '../../src/channels/workbuddy-intl/index.js';

describe('Task 4: WorkBuddy CN & Intl Pods (1:1 Disguise, Go-Struct Normalization & Activities)', () => {
  it('replicates exact WorkBuddy/5.5.4 CLI/2.137.1 headers and X-IDE-* fingerprint for CN and Intl', () => {
    const cnAcc: any = {
      id: 'workbuddy-cn-1',
      channelId: 'workbuddy-cn',
      credentials: { accessToken: 'wb-tok-123', uid: 'u-999' },
      fingerprint: {},
    };
    const cnHeaders = buildWorkBuddyChatHeaders(cnAcc, 'cn');
    expect(cnHeaders['User-Agent']).toBe('WorkBuddy/5.5.4 WorkBuddy/5.5.4 CLI/2.137.1');
    expect(cnHeaders['X-IDE-Type']).toBe('WorkBuddy');
    expect(cnHeaders['X-IDE-Version']).toBe('5.5.4');
    expect(cnHeaders['X-CodeBuddy-Request']).toBe('1');
    expect(cnHeaders['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(cnHeaders['Origin']).toBe('https://copilot.tencent.com');

    const intlAcc: any = {
      id: 'workbuddy-intl-1',
      channelId: 'workbuddy-intl',
      credentials: { accessToken: 'wb-intl-tok', uid: 'u-888' },
      fingerprint: {},
    };
    const intlHeaders = buildWorkBuddyChatHeaders(intlAcc, 'intl');
    expect(intlHeaders['Origin']).toBe('https://www.workbuddy.ai');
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

    // WAF degraded mode replaces system content with neutral prompt
    const degraded = normalizeWorkBuddyOutbound(rawBody, acc, true);
    expect((degraded.body.messages as any[])[0].content).toBe('You are a helpful assistant.');
  });

  it('sends all CN and Intl check-in, growth, and quota requests strictly through AccountTransport', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockTransport: any = {
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        calls.push({ url: opts.url, headers: opts.headers || {} });
        if (opts.url.includes('get-user-resource-summary')) {
          return {
            status: 200,
            data: {
              code: 0,
              data: {
                Packages: [
                  {
                    PackageId: 'pkg-1',
                    PackageName: '每日签到积分',
                    TotalQuantity: 200,
                    RemainingQuantity: 150,
                    UsedQuantity: 50,
                    ExpiresAt: Date.now() + 86400_000,
                    IsPaid: false,
                  },
                ],
              },
            },
          };
        }
        return { status: 200, data: { code: 0, data: { streak_days: 5, reward: 100 } } };
      }),
    };

    const cnPod = createWorkBuddyCnChannel(mockTransport);
    const intlPod = createWorkBuddyIntlChannel(mockTransport);

    const cnAcc: any = {
      id: 'workbuddy-cn-1',
      channelId: 'workbuddy-cn',
      proxyMode: 'bound',
      proxyId: 'px-1',
      credentials: { accessToken: 't1', uid: 'u1' },
      fingerprint: {},
    };
    const intlAcc: any = {
      id: 'workbuddy-intl-1',
      channelId: 'workbuddy-intl',
      proxyMode: 'bound',
      proxyId: 'px-2',
      credentials: { accessToken: 't2', uid: 'u2' },
      fingerprint: {},
    };

    const cnCheckin = await cnPod.executeActivity('checkin', cnAcc);
    expect(cnCheckin.success).toBe(true);
    const cnQuota = await cnPod.executeActivity('get_user_resource_summary', cnAcc);
    expect(cnQuota.quotaUpdate?.remainCredits).toBe(150);
    expect(cnQuota.quotaUpdate?.nearestExpiryAt).toBeGreaterThan(Date.now());
    await cnPod.executeActivity('growth_daily', cnAcc);
    await intlPod.executeActivity('checkin', intlAcc);

    expect(calls[0].url).toBe('https://www.codebuddy.cn/v2/billing/meter/daily-checkin');
    expect(calls.some((c) => c.url === 'https://www.codebuddy.cn/v2/report')).toBe(true);
    expect(calls.some((c) => c.url === 'https://www.workbuddy.ai/billing/meter/daily-checkin')).toBe(true);
    // Confirm CN and Intl activity lists are completely separate
    expect(cnPod.meta.activities.map((a) => a.id)).toContain('cat_travel');
    expect(intlPod.meta.activities.map((a) => a.id)).not.toContain('cat_travel');
  });
});
