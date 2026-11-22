import { describe, it, expect, vi } from 'vitest';
import {
  buildZCodeCodingHeaders,
  buildZCodeStartPlanRequest,
  normalizeGlmReasoningEffort,
  resolveZCodeCodingKey,
  ZCODE_APP_VERSION,
} from '../../src/channels/zcode-shared/disguise.js';
import { createZCodeCnChannel } from '../../src/channels/zcode-cn/index.js';
import { createZCodeIntlChannel } from '../../src/channels/zcode-intl/index.js';

describe('Task 5 / M2: ZCode CN & Intl Pods (Unified zcode.z.ai Control Plane, 3-Block start-plan, coding_key & Captcha)', () => {
  it('builds exact ZCode coding-plan & 3-block 4-breakpoint start-plan requests with JSON metadata.user_id and ai-sdk UA', () => {
    const acc: any = {
      id: 'zcode-cn-1',
      channelId: 'zcode-cn',
      credentials: { apiKey: 'k-1', jwt: 'eyJhbGciOi.eyJ1c2VyX2lkIjoiMTAwIn0.sig' },
      fingerprint: { deviceMid: 'mid-fixed-uuid-001' },
    };

    const codingHeaders = buildZCodeCodingHeaders(acc);
    expect(codingHeaders['User-Agent']).toBe(`ZCode/${ZCODE_APP_VERSION}`);
    expect(codingHeaders['X-Title']).toBe('Z Code@cli');
    expect(codingHeaders['X-ZCode-Agent']).toBe('glm');
    // Inference MUST NOT send X-Device-Mid header
    expect('X-Device-Mid' in codingHeaders).toBe(false);

    const { headers, payload } = buildZCodeStartPlanRequest(
      {
        model: 'glm-5.1',
        system: [{ type: 'text', text: 'client sys', cache_control: { type: 'ephemeral' } }],
        tools: [{ name: 't1', input_schema: {}, cache_control: { type: 'ephemeral' } }],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'write code', cache_control: { type: 'ephemeral' } }] },
        ],
      },
      acc,
      'cn'
    );
    expect(headers['User-Agent']).toContain('ai-sdk/anthropic/3.0.81');
    expect(headers['X-Title']).toBe('Z Code@cli');
    expect('X-Device-Mid' in headers).toBe(false);

    const sys = payload.system as any[];
    expect(sys).toHaveLength(4);
    expect(sys[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(sys[1].cache_control).toEqual({ type: 'ephemeral' });
    expect(sys[2].cache_control).toEqual({ type: 'ephemeral' });
    expect(sys[2].text).toContain('bigmodel-api/glm-5.1');
    // Client system block must have cache_control stripped (<= 4 breakpoints total)
    expect(sys[3].cache_control).toBeUndefined();
    // Tools must have cache_control stripped
    expect((payload.tools as any[])[0].cache_control).toBeUndefined();
    // metadata.user_id must be serialized JSON string
    expect(JSON.parse((payload.metadata as any).user_id)).toEqual({
      account_uuid: '',
      device_id: 'mid-fixed-uuid-001',
      session_id: '',
    });
    // messages[0] is contextPrefix reminder; last non-system message has breakpoint 4
    expect((payload.messages as any[])[0].content[0].text).toContain('<system-reminder>');
    const lastMsg = (payload.messages as any[])[(payload.messages as any[]).length - 1];
    expect(lastMsg.content[lastMsg.content.length - 1].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('normalizes GLM-5.3 and GLM-5.2 reasoning_effort accurately', () => {
    expect(normalizeGlmReasoningEffort('glm-5.3', 'none')).toBe('low');
    expect(normalizeGlmReasoningEffort('glm-5.3', 'medium')).toBe('high');
    expect(normalizeGlmReasoningEffort('glm-5.2', 'none')).toBe('minimal');
  });

  it('routes BOTH CN and Intl control plane (event/report, preview, claim) to https://zcode.z.ai and removes fake intlDailyCheckin', async () => {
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
        return { status: 200, data: { code: 0, msg: 'ok', data: { plan: { ends_at: Date.now() + 3600_000 } } } };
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

    // ALL control-plane calls for BOTH CN and Intl must target https://zcode.z.ai
    expect(urls.every((u) => u.startsWith('https://zcode.z.ai/api/v1'))).toBe(true);
    expect(intlPod.meta.activities.map((a) => a.id)).not.toContain('daily_checkin');
    expect(cnPod.meta.activities.map((a) => a.id)).toContain('get_balance');
  });

  it('resolves Intl coding_key via /api/auth/z/login -> getCustomerInfo -> zcode-api-key -> copy secret', async () => {
    const mockTransport: any = {
      requestWithExplicitProxy: vi.fn(async (_pm: any, _px: any, opts: any) => {
        if (opts.url === 'https://api.z.ai/api/auth/z/login') {
          return { status: 200, data: { code: 0, data: { access_token: 'biz-tok-1' } } };
        }
        if (opts.url === 'https://api.z.ai/api/biz/customer/getCustomerInfo') {
          expect(opts.headers.Authorization).toBe('Bearer biz-tok-1');
          return {
            status: 200,
            data: {
              code: 0,
              data: {
                organizations: [
                  { organizationId: 'org-1', organizationName: '默认机构', projects: [{ projectId: 'proj-1', projectName: '默认项目' }] },
                ],
              },
            },
          };
        }
        if (opts.url.endsWith('/api_keys')) {
          return { status: 200, data: { code: 0, data: [{ name: 'zcode-api-key', apiKey: 'key123' }] } };
        }
        if (opts.url.includes('/api_keys/copy/key123')) {
          return { status: 200, data: { code: 0, data: { secretKey: 'sec456' } } };
        }
        return { status: 404, data: {} };
      }),
    };
    const key = await resolveZCodeCodingKey(mockTransport, 'intl', 'direct', null, 'oauth-raw');
    expect(key).toBe('key123.sec456');
  });
});
