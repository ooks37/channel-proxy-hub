import { describe, it, expect, vi } from 'vitest';
import {
  buildZCodeCodingHeaders,
  buildZCodeStartPlanRequest,
  normalizeGlmReasoningEffort,
  resolveZCodeCodingKey,
  ZCODE_APP_VERSION,
  ZCODE_OPENAI_COMPAT_UA_SUFFIX,
} from '../../src/channels/zcode-shared/disguise.js';
import { createZCodeCnChannel } from '../../src/channels/zcode-cn/index.js';
import { createZCodeIntlChannel } from '../../src/channels/zcode-intl/index.js';
import { zcodeCaptchaPool } from '../../src/channels/zcode-shared/captcha-pool.js';

describe('Task 5 / M2: ZCode CN & Intl Pods (Unified zcode.z.ai Control Plane, 3-Block start-plan, coding_key & Captcha)', () => {
  it('builds exact ZCode coding-plan & strict 3-block start-plan requests with JSON metadata.user_id and ai-sdk UA', () => {
    const acc: any = {
      id: 'zcode-cn-1',
      channelId: 'zcode-cn',
      credentials: { apiKey: 'k-1', jwt: 'eyJhbGciOi.eyJ1c2VyX2lkIjoiMTAwIn0.sig' },
      fingerprint: { deviceMid: 'mid-fixed-uuid-001' },
    };

    const codingHeaders = buildZCodeCodingHeaders(acc);
    expect(codingHeaders['User-Agent']).toBe(`ZCode/${ZCODE_APP_VERSION} ${ZCODE_OPENAI_COMPAT_UA_SUFFIX}`);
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
    expect(sys).toHaveLength(3);
    // Block 0 has NO cache_control; client system merged into Block 1; Block 2 has dynamic env
    expect(sys[0].cache_control).toBeUndefined();
    expect(sys[1].text).toContain('client sys');
    expect(sys[1].cache_control).toEqual({ type: 'ephemeral' });
    expect(sys[2].cache_control).toEqual({ type: 'ephemeral' });
    expect(sys[2].text).toContain('bigmodel-api/glm-5.1');
    // Tools must have cache_control stripped
    expect((payload.tools as any[])[0].cache_control).toBeUndefined();
    // metadata.user_id must be serialized JSON string
    expect(JSON.parse((payload.metadata as any).user_id)).toEqual({
      account_uuid: '',
      device_id: 'mid-fixed-uuid-001',
      session_id: '',
    });
    // messages[0] is contextPrefix reminder; last non-system message has cache breakpoint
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

  it('avoids fake startPlanPreview 1001 trap when no campaign is live, discovers real marketing/touch claim_plan campaigns, and handles free-account balance & sync cleanly', async () => {
    let deliverCampaign = false;
    const mockTransport: any = {
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        if (opts.url.includes('/billing/balance')) {
          return { status: 200, data: { code: 0, msg: '', data: { server_time: 1795522897, plans: [], balances: [] } }, rawText: '' };
        }
        if (opts.url.includes('/billing/preview')) {
          return { status: 200, data: { code: 0, msg: '' }, rawText: '{"code":0,"msg":""}' };
        }
        if (opts.url.includes('/marketing/touch')) {
          return {
            status: 200,
            data: {
              code: 0,
              data: {
                deliveries: deliverCampaign
                  ? [
                      {
                        campaign_id: 'camp-1',
                        popup: {
                          title: '限时每日礼包',
                          buttons: [{ action: { type: 'claim_zcode_plan', args: { plan_id: 'zcode-v4-event-1125' } } }],
                        },
                      },
                    ]
                  : [{ campaign_id: 'welcome', popup: { title: '全新登场', buttons: [{ action: { type: 'close', args: null } }] } }],
              },
            },
            rawText: '',
          };
        }
        if (opts.url.includes('/client/configs')) {
          return {
            status: 200,
            data: {
              code: 0,
              data: {
                builtinModels: [
                  {
                    modelId: 'GLM-5.3',
                    name: 'GLM-5.3',
                    contextWindow: 1000000,
                    maxCompletionTokens: 128000,
                    capabilities: {},
                    reasoning: { levels: { low: {}, high: {}, max: {} }, defaultLevel: 'max' },
                  },
                ],
                configs: {
                  captcha: { enabled: true, prefix: 'no8xfe', region: 'cn', sceneId: '11xygtvd', skip_model_request: true },
                  startPlanPreview: {
                    planId: 'zcode-v3-start-plan',
                    name: 'Start Plan',
                    entitlements: [{ grantUnits: 3000000, meter: 'model_usage', period: 'daily', showName: 'GLM-5.3', unitType: 'token' }],
                  },
                  builtin_provider_config_json: 'https://cdn-zcode.z.ai/zcode/config/zcode-builtin-production-4135.json',
                },
              },
            },
            rawText: '',
          };
        }
        if (opts.url.includes('cdn-zcode.z.ai')) {
          return {
            status: 200,
            data: {
              config: {
                providerConfigRules: {
                  templateRules: [
                    { templateId: 'bigmodel-api', config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash'] } },
                  ],
                },
              },
            },
            rawText: '',
          };
        }
        if (opts.url.includes('/agent/configs')) {
          return { status: 200, data: { code: 0, data: { proxyEndpoint: { mapping: [] } } }, rawText: '' };
        }
        if (opts.url.includes('/billing/claim')) {
          return { status: 400, data: { code: 3007, msg: 'captcha verify failed' }, rawText: '' };
        }
        if (opts.url.includes('/monitor/usage/quota/limit')) {
          return { status: 200, data: { code: 500, msg: '当前用户不存在coding plan', success: false }, rawText: '' };
        }
        return { status: 200, data: { code: 0 }, rawText: '' };
      }),
    };

    const cnPod = createZCodeCnChannel(mockTransport);
    const acc: any = {
      id: 'zcode-cn-free',
      channelId: 'zcode-cn',
      proxyMode: 'direct',
      proxyId: null,
      credentials: { jwt: 'eyJhbGciOi.eyJ1c2VyX2lkIjoiMTAwIn0.sig', apiKey: 'k-free' },
      fingerprint: { deviceMid: '16a41d3d-a4b9-432f-b822-f5314da54dbe' },
    };

    // 1. When NO campaign is live, MUST NOT inject non-claimable zcode-v3-start-plan (prevents 1001 after captcha!)
    const prevEmpty = await cnPod.executeActivity('preview_plans', acc);
    expect(prevEmpty.success).toBe(true);
    expect((prevEmpty.data as any).plans).toHaveLength(0);
    const claimEmpty = await cnPod.executeActivity('daily_claim', acc);
    expect(claimEmpty.success).toBe(false);
    expect(claimEmpty.alreadyCompleted).toBeFalsy();
    expect(claimEmpty.message).toContain('未开放');

    // 2. When marketing/touch delivers a real claim_zcode_plan campaign, preview & daily_claim discover it and trigger 3007
    deliverCampaign = true;
    const prevLive = await cnPod.executeActivity('preview_plans', acc);
    expect((prevLive.data as any).plans.map((p: any) => p.planId)).toContain('zcode-v4-event-1125');
    const claimLive = await cnPod.executeActivity('daily_claim', acc);
    expect(claimLive.success).toBe(false);
    expect((claimLive.data as any).code).toBe(3007);
    expect((claimLive.data as any).planId).toBe('zcode-v4-event-1125');
    expect((claimLive.data as any).captchaConfig?.prefix).toBe('no8xfe');

    // 3. weekly_claim with 0 weekly plans & 0 owned plans MUST NOT falsely report alreadyCompleted
    const weekly = await cnPod.executeActivity('weekly_claim', acc);
    expect(weekly.success).toBe(false);
    expect(weekly.alreadyCompleted).toBeFalsy();

    // 4. get_balance succeeds gracefully even when monitor returns code=500 "当前用户不存在coding plan"
    const bal = await cnPod.executeActivity('get_balance', acc);
    expect(bal.success).toBe(true);
    expect(bal.quotaUpdate?.remain).toBe(0);

    // 5. syncModels pulls from client/configs + CDN and parses Object reasoning.levels
    const synced = await cnPod.syncModels!(acc);
    expect(synced.map((m) => m.modelId)).toEqual(expect.arrayContaining(['glm-5.3', 'glm-5.4', 'glm-5.3-flash']));
    const glm53 = synced.find((m) => m.modelId === 'glm-5.3');
    expect(glm53?.capabilities?.reasoningEfforts).toEqual(['low', 'high', 'max']);

    // 6. Captcha pool routes explicit intl bucket even when upstream verify region is 'cn'
    zcodeCaptchaPool.push([{ param: 'tok-intl-1', region: 'cn', bucket: 'intl' }]);
    const taken = zcodeCaptchaPool.take('intl');
    expect(taken?.param).toBe('tok-intl-1');
    expect(taken?.region).toBe('cn');
  });

  it('does not lock out later daily windows after empty windowNotOpen probe, confirms marketing/touch/action, surfaces 429, preserves sgp/weekly autoClaim & queries rewards center (v1.33.0)', async () => {
    zcodeCaptchaPool.clearPendingClaims();
    const { buildApp } = await import('../../src/app.js');
    let giftOpen = false;
    let preview429 = false;
    const confirmedCampaigns: string[] = [];
    let claimRegionSent = '';

    const mockTransport: any = {
      agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        if (opts.url.includes('/event/report')) return { status: 200, data: { code: 0 }, rawText: '{"code":0}' };
        if (opts.url.includes('/billing/balance')) return { status: 200, data: { code: 0, data: { plans: [], balances: [] } }, rawText: '{"code":0}' };
        if (opts.url.includes('/billing/preview')) {
          if (preview429) return { status: 429, data: null, rawText: '' };
          return { status: 200, data: { code: 0, msg: '' }, rawText: '{"code":0,"msg":""}' };
        }
        if (opts.url.includes('/marketing/touch/action')) {
          confirmedCampaigns.push(String(opts.body?.campaign_id || ''));
          return { status: 200, data: { code: 0 }, rawText: '{"code":0}' };
        }
        if (opts.url.includes('/marketing/touch')) {
          return {
            status: 200,
            data: {
              code: 0,
              data: {
                deliveries: giftOpen
                  ? [{
                      campaign_id: 'camp-friday-99',
                      resource_position: 'popup',
                      popup: {
                        title: { format: 'plaintext', content: '周五限时礼包' },
                        buttons: [{ action: { type: 'claim_zcode_plan', args: { plan_id: 'zcode-friday-pack-99' } } }],
                      },
                    }]
                  : [],
              },
            },
            rawText: '{}',
          };
        }
        if (opts.url.includes('/client/configs')) {
          return {
            status: 200,
            data: {
              code: 0,
              data: { configs: { captcha: { enabled: true, prefix: 'no8xfe', region: 'sgp', sceneId: '11xygtvd', skip_model_request: true } } },
            },
            rawText: '{}',
          };
        }
        if (opts.url.includes('/billing/claim')) {
          if (!opts.headers?.['X-Aliyun-Captcha-Verify-Param']) {
            return { status: 400, data: { code: 3007, msg: 'captcha required' }, rawText: '{"code":3007}' };
          }
          claimRegionSent = String(opts.headers?.['X-Aliyun-Captcha-Verify-Region'] || '');
          return {
            status: 200,
            data: { code: 0, data: { plan: { plan_id: opts.body?.plan_id, name: '周五限时礼包', ends_at: Math.floor(Date.now() / 1000) + 86400 } } },
            rawText: '{}',
          };
        }
        if (opts.url.includes('/incentive/referral/summary')) {
          return {
            status: 200,
            data: { code: 0, data: { gameplay: { status: 'online' }, inviter: { state: 'active', invite_code: 'zc-abc' }, invitee: { rewards: [{ reward_type: 'night_card' }] } } },
            rawText: '{}',
          };
        }
        if (opts.url.includes('/incentive/reward-records')) {
          return { status: 200, data: { code: 0, data: { records: [{ reward_id: 'r1', reward_type: 'night_card' }], next_cursor: '' } }, rawText: '{}' };
        }
        return { status: 200, data: { code: 0 }, rawText: '{}' };
      }),
    };

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true, transportOverride: mockTransport });
    try {
      const addRes = await app.inject({
        method: 'POST',
        url: '/api/channels/zcode-cn/accounts',
        payload: { name: 'ZCode-Gift-Test', credentials: { jwt: 'eyJhbGciOi.eyJ1c2VyX2lkIjoiOTk5In0.sig', zcodePlan: 'start-plan' } },
      });
      expect(addRes.statusCode).toBe(200);
      const accId = addRes.json().account.id;

      // 1. Morning 10:01 empty window -> windowNotOpen=true, NOT alreadyCompleted!
      const morningRes = (await app.inject({
        method: 'POST',
        url: '/api/channels/zcode-cn/activities/daily_claim/run',
        payload: { onlyPending: true },
      })).json();
      expect(morningRes.results).toHaveLength(1);
      expect(morningRes.results[0].data?.windowNotOpen).toBe(true);
      expect(morningRes.results[0].skipped).toBe(true);

      // 2. Evening 19:01 window opens -> onlyPending MUST STILL run (not locked out by morning empty probe!) and discover campaign!
      giftOpen = true;
      const eveningRes = (await app.inject({
        method: 'POST',
        url: '/api/channels/zcode-cn/activities/weekly_claim/run',
        payload: { onlyPending: true },
      })).json();
      expect(eveningRes.results).toHaveLength(1);
      expect(eveningRes.results[0].data?.code).toBe(3007);
      expect(eveningRes.results[0].data?.activityId).toBe('weekly_claim');
      expect(eveningRes.results[0].data?.campaignId).toBe('camp-friday-99');

      // 3. Submit sgp captcha token to cn bucket with autoClaim=true -> routes to weekly_claim, sends region=sgp, confirms marketing/touch/action!
      const capRes = (await app.inject({
        method: 'POST',
        url: '/api/zcode/captcha',
        payload: { bucket: 'cn', region: 'sgp', param: 'sgp-traceless-tok', autoClaim: true },
      })).json();
      expect(capRes.accepted).toBe(1);
      expect(capRes.autoClaim?.triggered).toBe(true);
      expect(capRes.autoClaim?.activityId).toBe('weekly_claim');
      expect(capRes.autoClaim?.results?.[0]?.success).toBe(true);
      expect(capRes.autoClaim?.remainingAccounts).toBe(0);
      expect(claimRegionSent).toBe('sgp');
      expect(confirmedCampaigns).toContain('camp-friday-99');

      // 4. Rewards Center summary activity works cleanly
      const rwRes = (await app.inject({
        method: 'POST',
        url: '/api/channels/zcode-cn/activities/rewards_summary/run',
        payload: { accountId: accId },
      })).json();
      expect(rwRes.result.success).toBe(true);
      expect(rwRes.result.data.online).toBe(true);
      expect(rwRes.result.data.inviteCode).toBe('zc-abc');
      expect(rwRes.result.data.recordsCount).toBe(1);

      // 5. billing/preview 429 is surfaced as real rate-limit error (never falsely says "未开放")
      giftOpen = false;
      preview429 = true;
      const rlRes = (await app.inject({
        method: 'POST',
        url: '/api/channels/zcode-cn/activities/preview_plans/run',
        payload: { accountId: accId },
      })).json();
      expect(rlRes.result.success).toBe(false);
      expect(rlRes.result.message).toContain('429');
    } finally {
      await app.close();
      zcodeCaptchaPool.clearPendingClaims();
    }
  });
});
