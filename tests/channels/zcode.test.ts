import { describe, it, expect, vi } from 'vitest';
import {
  buildZCodeCodingHeaders,
  buildZCodeStartPlanRequest,
  normalizeGlmReasoningEffort,
} from '../../src/channels/zcode-shared/disguise.js';
import { createZCodeCnChannel } from '../../src/channels/zcode-cn/index.js';
import { createZCodeIntlChannel } from '../../src/channels/zcode-intl/index.js';

describe('Task 5: ZCode CN & Intl Pods (Dual-Channel Disguise, Daily/Weekly Claims & Captcha)', () => {
  it('builds exact ZCode/3.14.0 headers and 3-block official system prompts with device_mid', () => {
    const acc: any = {
      id: 'zcode-cn-1',
      channelId: 'zcode-cn',
      credentials: { apiKey: 'k-1', jwt: 'eyJhbGciOi.eyJ1c2VyX2lkIjoiMTAwIn0.sig' },
      fingerprint: { deviceMid: 'mid-fixed-uuid-001' },
    };

    const codingHeaders = buildZCodeCodingHeaders(acc);
    expect(codingHeaders['User-Agent']).toBe('ZCode/3.14.0');
    expect(codingHeaders['X-Title']).toBe('Z Code@cli');
    expect(codingHeaders['X-Device-Mid']).toBe('mid-fixed-uuid-001');

    const { headers, payload } = buildZCodeStartPlanRequest(
      {
        model: 'glm-5.1',
        messages: [{ role: 'user', content: 'write code' }],
      },
      acc,
      'cn'
    );
    expect(headers['X-Title']).toBe('Z Code@electron');
    expect((payload.system as any[])).toHaveLength(3);
    expect((payload.system as any[])[2].text).toContain('bigmodel-api/glm-5.1');
    expect((payload.metadata as any).user_id).toBe('mid-fixed-uuid-001');
    expect((payload.messages as any[])[0].content[0].text).toContain('<system-reminder>');
  });

  it('normalizes GLM-5.3 and GLM-5.2 reasoning_effort accurately', () => {
    expect(normalizeGlmReasoningEffort('glm-5.3', 'none')).toBe('low');
    expect(normalizeGlmReasoningEffort('glm-5.3', 'medium')).toBe('high');
    expect(normalizeGlmReasoningEffort('glm-5.2', 'none')).toBe('minimal');
  });

  it('routes CN daily/weekly claims to open.bigmodel.cn and Intl claims to zcode.z.ai strictly via AccountTransport', async () => {
    const urls: string[] = [];
    const mockTransport: any = {
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        urls.push(opts.url);
        if (opts.url.includes('/billing/preview')) {
          return {
            status: 200,
            data: {
              code: 0,
              data: {
                plans: [
                  {
                    plan_id: 'plan-daily-100m',
                    name: '每日 1 亿 Token 免费套餐',
                    priority: 10,
                    ends_at: Date.now() + 12 * 3600_000,
                    entitlements: [{ show_name: '每日额度', grant_units: 100000000, period: 'daily' }],
                  },
                  {
                    plan_id: 'plan-weekly-pack',
                    name: '每周特惠编码包',
                    priority: 5,
                    ends_at: Date.now() + 7 * 86400_000,
                    entitlements: [{ show_name: '每周额度', grant_units: 50000000, period: 'weekly' }],
                  },
                ],
              },
            },
          };
        }
        return { status: 200, data: { code: 0, msg: 'ok', data: { claimed: true } } };
      }),
    };

    const cnPod = createZCodeCnChannel(mockTransport);
    const intlPod = createZCodeIntlChannel(mockTransport);
    const cnAcc: any = {
      id: 'zcode-cn-1',
      channelId: 'zcode-cn',
      proxyMode: 'bound',
      proxyId: 'p1',
      credentials: { jwt: 'eyJhbGciOi.eyJ1c2VyX2lkIjoiMTAwIn0.sig', apiKey: 'k1' },
      fingerprint: { deviceMid: 'mid-cn-1' },
    };
    const intlAcc: any = {
      id: 'zcode-intl-1',
      channelId: 'zcode-intl',
      proxyMode: 'bound',
      proxyId: 'p2',
      credentials: { jwt: 'eyJhbGciOi.eyJ1c2VyX2lkIjoiMjAwIn0.sig', apiKey: 'k2' },
      fingerprint: { deviceMid: 'mid-intl-1' },
    };

    const cnDaily = await cnPod.executeActivity('daily_claim', cnAcc);
    expect(cnDaily.success).toBe(true);
    const intlWeekly = await intlPod.executeActivity('weekly_claim', intlAcc);
    expect(intlWeekly.success).toBe(true);

    expect(urls.some((u) => u.startsWith('https://open.bigmodel.cn/api/v1'))).toBe(true);
    expect(urls.some((u) => u.startsWith('https://zcode.z.ai/api/v1'))).toBe(true);
    expect(cnPod.meta.activities.map((a) => a.id)).toContain('daily_claim');
    expect(cnPod.meta.activities.map((a) => a.id)).toContain('weekly_claim');
    expect(intlPod.meta.activities.map((a) => a.id)).toContain('daily_checkin');
  });
});
