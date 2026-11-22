import { describe, it, expect, vi } from 'vitest';
import {
  buildRaccoonHeaders,
  encryptRaccoonPhone,
  createRaccoonChannel,
} from '../../src/channels/raccoon/index.js';
import {
  buildTraeSoloBody,
  buildTraeSoloHeaders,
  generateTraeCheckinDeviceId,
  createTraeChannel,
} from '../../src/channels/trae/index.js';
import { createChannelRegistry } from '../../src/channels/registry.js';

describe('Task 6 / M2: Raccoon, Trae, and ModelScope CN/Intl Pods', () => {
  it('builds Raccoon desktop headers with persistent per-account x-device-id and encrypts phone via AES-128-CFB', () => {
    const acc: any = {
      id: 'raccoon-1',
      channelId: 'raccoon',
      credentials: { accessToken: 'rac-jwt' },
      fingerprint: { deviceId: '11111111-2222-3333-4444-555555555555' },
    };
    const headers = buildRaccoonHeaders(acc);
    expect(headers['User-Agent']).toBe('@raccoon/office-desktop/1.1.3');
    expect(headers['x-device-id']).toBe('11111111-2222-3333-4444-555555555555');
    expect(headers['x-client-version']).toBe('1.1.3');
    expect(headers['x-platform']).toBe('desktop-windows');
    expect(headers['x-channel']).toBe('official');

    const encrypted = encryptRaccoonPhone('13800138000');
    expect(encrypted).toMatch(/^[0-9a-f]+$/i);
    expect(encrypted.length).toBeGreaterThan(32);
  });

  it('builds Trae SOLO real llm_utils_chat strict whitelist body, 20260820 headers, and 16-digit checkin device id', () => {
    const headers = buildTraeSoloHeaders(
      {
        accessToken: 'trae-jwt-abc',
        uid: '',
        machineId: 'mach-01',
        deviceId: '',
      },
      true
    );
    expect(headers['User-Agent']).toBe('Trae/0.1.61');
    expect(headers['Authorization']).toBe('Cloud-IDE-JWT trae-jwt-abc');
    expect(headers['X-Cloudide-Token']).toBe('trae-jwt-abc');
    expect(headers['X-Ide-Token']).toBe('trae-jwt-abc');
    expect(headers['X-Ide-Version-Code']).toBe('20260820');
    expect(headers['X-Machine-Id']).toBe('mach-01');
    expect('X-Uid' in headers).toBe(false);
    expect('X-Device-Id' in headers).toBe(false);

    const soloBody = buildTraeSoloBody(
      {
        model: 'glm-5.2-solo',
        stream_options: { include_usage: true },
        extra_forbidden_key: 'must-be-dropped',
        tool_choice: { type: 'function', function: { name: 'read_file' } },
        tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
        messages: [
          { role: 'developer', content: 'sys' },
          { role: 'assistant', content: 'calling', tool_calls: [{ id: 'tc1', function: { name: 'read_file', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'tc1', content: 'ok' },
          { role: 'tool', tool_call_id: 'orphan', content: 'drop me' },
        ],
      },
      'glm-5.2-solo'
    );
    expect(soloBody.function).toBe('solo_work_lite');
    expect(soloBody.config_name).toBe('glm-5.2');
    expect(soloBody.stream).toBe(true);
    expect('extra_forbidden_key' in soloBody).toBe(false);
    expect('stream_options' in soloBody).toBe(false);
    expect(soloBody.tool_choice).toBe('read_file');
    expect(typeof (soloBody.tools as any[])[0].function.parameters).toBe('string');
    const msgs = soloBody.messages as any[];
    expect(msgs).toHaveLength(3); // orphan tool dropped
    expect(msgs[0].role).toBe('system');
    expect(msgs[0].content).toEqual([{ type: 'text', text: 'sys' }]);
    expect(msgs[1].tool_calls[0].function_call.name).toBe('read_file');
    expect(msgs[1].tool_calls[0].function).toBeUndefined();

    const chkDevId = generateTraeCheckinDeviceId();
    expect(chkDevId).toMatch(/^\d{16}$/);
  });

  it('verifies Trae checkin + refresh, Raccoon balance + 3000+3000 grant + refresh, and ModelScope cookie auth', async () => {
    let statusCalls = 0;
    const seenDevices: string[] = [];
    const seenUrls: string[] = [];
    const mockTransport: any = {
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        seenUrls.push(opts.url);
        if (opts.url.includes('checkin_credits/status')) {
          statusCalls++;
          seenDevices.push(opts.headers['X-Device-Id'] || opts.headers['x-device-id'] || '');
          return { status: 200, data: { code: 0, data: { checked_in: statusCalls >= 2, credits: 100 } } };
        }
        if (opts.url.includes('checkin_credits/claim')) {
          seenDevices.push(opts.headers['X-Device-Id'] || opts.headers['x-device-id'] || '');
          return { status: 200, data: { code: 0, data: { checkin_credits: 100, extra_credits: 100 } } };
        }
        if (opts.url.includes('/cloudide/api/v3/trae/oauth/ExchangeToken')) {
          expect(opts.body.ClientSecret).toBe('-');
          return { status: 200, data: { Result: { Token: 'trae-new', RefreshToken: 'trae-ref-2', TokenExpireAt: '1900000000000' } } };
        }
        if (opts.url.includes('/points/v1/balance')) {
          return { status: 200, data: { code: 0, data: { available_points: 6350, daily_points: 350, monthly_points: 0, reward_points: 6000, topup_points: 0 } } };
        }
        if (opts.url.includes('/login/points/grant')) {
          return { status: 200, data: { code: 0, data: { granted: true, popup: { points: 3000 } } } };
        }
        if (opts.url.includes('/auth/v1/refresh')) {
          return { status: 200, data: { code: 0, data: { access_token: 'rac-new', refresh_token: 'rac-ref-2' } } };
        }
        if (opts.url.includes('setting_info')) {
          return { status: 200, data: { code: 0, data: { ok: true } } };
        }
        if (opts.url.includes('/points/v1/bills')) {
          const bjToday = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
          return {
            status: 200,
            data: { code: 0, data: { items: [{ event_name: '每日登录赠送', points: 50, created_at: `${bjToday} 09:00:00`, balance: 350 }] } },
          };
        }
        if (opts.url.includes('/api/v1/users/login/info')) {
          expect(opts.headers.Cookie).toBe('m_session_id=ms-tok-1');
          return { status: 200, data: { Success: true, Data: { HavanaId: '9988', NickName: 'MSUser' } } };
        }
        if (opts.url.includes('/openapi/v1/magicubes/balance')) {
          return { status: 200, data: { Success: true, Data: { available_balance: 420 } } };
        }
        return { status: 200, data: { code: 0, data: {} } };
      }),
    };

    const traePod = createTraeChannel(mockTransport);
    const traeAcc: any = {
      id: 'trae-1',
      channelId: 'trae',
      proxyMode: 'bound',
      proxyId: 'p1',
      credentials: { accessToken: 'trae-tok', refreshToken: 'trae-ref-1' },
      fingerprint: {},
    };
    const traePrepared = traePod.prepareChatRequest(traeAcc, {
      model: 'glm-5.2-solo',
      upstreamModel: 'glm-5.2',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      stream: false,
      protocol: 'openai',
    });
    expect(traePrepared.url).toBe('https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat');
    expect(traePrepared.upstreamProtocol).toBe('trae-native');
    expect(traePrepared.forceUpstreamStream).toBe(true);

    const traeRes = await traePod.executeActivity('checkin', traeAcc);
    expect(traeRes.success).toBe(true);
    expect(seenDevices).toHaveLength(3);
    expect(seenDevices[0]).toBe(seenDevices[1]);
    const traeRefreshed = await traePod.refreshCredentials!(traeAcc);
    expect(traeRefreshed?.credentials.accessToken).toBe('trae-new');
    expect(traeRefreshed?.credentials.refreshToken).toBe('trae-ref-2');

    const raccoonPod = createRaccoonChannel(mockTransport);
    const racAcc: any = {
      id: 'raccoon-1',
      channelId: 'raccoon',
      proxyMode: 'bound',
      proxyId: 'p2',
      credentials: { accessToken: 'rac-tok', refreshToken: 'rac-ref-1' },
      fingerprint: { deviceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
    };
    const racRes = await raccoonPod.executeActivity('checkin', racAcc);
    expect(racRes.success).toBe(true);
    expect(racRes.message).toContain('+50');
    const racQuota = await raccoonPod.executeActivity('get_quota', racAcc);
    expect(racQuota.quotaUpdate?.remainCredits).toBe(6350);
    const racGrant = await raccoonPod.executeActivity('first_login_grant', racAcc);
    expect(racGrant.success).toBe(true);
    expect(racGrant.rewardSummary).toBe('+6000 积分');
    const racRefreshed = await raccoonPod.refreshCredentials!(racAcc);
    expect(racRefreshed?.credentials.accessToken).toBe('rac-new');

    const registry = createChannelRegistry(mockTransport);
    const msRes = await registry['modelscope-cn'].executeActivity('probe_balance', {
      id: 'modelscope-cn-9988',
      channelId: 'modelscope-cn',
      proxyMode: 'direct',
      proxyId: null,
      credentials: { accessToken: 'ms-tok-1' },
      fingerprint: {},
    } as any);
    expect(msRes.success).toBe(true);
    expect(msRes.quotaUpdate?.remainCredits).toBe(420);
  });

  it('registers all 8 isolated channels in createChannelRegistry', () => {
    const registry = createChannelRegistry({} as any);
    expect(Object.keys(registry)).toEqual([
      'workbuddy-cn',
      'workbuddy-intl',
      'zcode-cn',
      'zcode-intl',
      'raccoon',
      'trae',
      'modelscope-cn',
      'modelscope-intl',
    ]);
  });
});
