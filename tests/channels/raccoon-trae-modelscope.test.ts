import { CHANNEL_IDS } from '../../src/types/channel.js';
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
  it('builds Raccoon desktop headers with persistent per-account x-device-id and encrypts phone via AES-128-CFB', async () => {
    const acc: any = {
      id: 'raccoon-1',
      channelId: 'raccoon',
      credentials: { accessToken: 'rac-jwt' },
      fingerprint: { deviceId: '11111111-2222-3333-4444-555555555555' },
    };
    const headers = buildRaccoonHeaders(acc);
    expect(Buffer.from(headers['User-Agent'], 'latin1').toString('utf8')).toContain('商汤小浣熊/1.3.6');
    expect(headers['User-Agent']).toContain('Chrome/146.0.7680.72 Electron/41.0.1');
    expect(headers['X-Client-Name']).toBe('raccoon-work');
    expect(headers['X-Client-Platform']).toBe('desktop-windows');
    expect(headers['X-Client-Version']).toBe('1.3.6');

    const encrypted = encryptRaccoonPhone('13800138000');
    // Official Raccoon client encodes IV(16) + AES-128-CFB ciphertext(11) as base64 (27 bytes -> 36 base64 chars)
    expect(encrypted).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    const rawBuf = Buffer.from(encrypted, 'base64');
    expect(rawBuf.length).toBe(27);
    const { createDecipheriv } = await import('node:crypto');
    const decipher = createDecipheriv('aes-128-cfb', Buffer.from('senseraccoon2023', 'utf-8'), rawBuf.subarray(0, 16));
    const decrypted = Buffer.concat([decipher.update(rawBuf.subarray(16)), decipher.final()]).toString('utf-8');
    expect(decrypted).toBe('13800138000');
  });

  it('builds Trae SOLO real llm_utils_chat strict whitelist body, 20261117 headers, and 16-digit checkin device id', () => {
    const headers = buildTraeSoloHeaders(
      {
        accessToken: 'trae-jwt-abc',
        uid: '',
        machineId: 'mach-01',
        deviceId: '',
      },
      true
    );
    expect(headers['User-Agent']).toBe('Trae/3.4.21');
    expect(headers['Authorization']).toBe('Cloud-IDE-JWT trae-jwt-abc');
    expect(headers['X-Cloudide-Token']).toBe('trae-jwt-abc');
    expect(headers['X-Ide-Token']).toBe('trae-jwt-abc');
    expect(headers['X-Ide-Version-Code']).toBe('20261117');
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
        if (opts.url.includes('/points/v2/bills')) {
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

  it('registers all isolated channels in createChannelRegistry', () => {
    const registry = createChannelRegistry({} as any);
    expect(Object.keys(registry).sort()).toEqual([...CHANNEL_IDS].sort());
    for (const id of CHANNEL_IDS) expect(registry[id].meta.id).toBe(id);
  });

  it('supports Raccoon native SMS login (same deviceId, captcha retry flag, AES-128-CFB phone) and fixed login_with_password', async () => {
    const { RemoteLoginManager } = await import('../../src/core/auth/remote-login-manager.js');
    const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const createdAccounts: any[] = [];

    const mockTransport: any = {
      requestWithExplicitProxy: vi.fn(async (_pm: any, _px: any, opts: any) => {
        calls.push({ url: opts.url, headers: opts.headers, body: opts.body });
        if (opts.url.endsWith('/api/web/auth/v1/send_sms')) {
          if (opts.body.captcha_param === 'bad-captcha') {
            return {
              status: 400,
              data: { code: 100006, message: 'captcha_verify_error', data: { captcha_result: false, sms_result: false } },
              rawText: '{"code":100006}',
            };
          }
          return { status: 200, data: { code: 0, data: { captcha_result: true, sms_result: true } }, rawText: '{}' };
        }
        if (opts.url.endsWith('/api/web/auth/v1/login_with_sms')) {
          return {
            status: 200,
            data: { code: 0, data: { access_token: 'rac-sms-tok', refresh_token: 'rac-sms-ref', user_id: 'u-777' } },
            rawText: '{}',
          };
        }
        if (opts.url.endsWith('/api/web/auth/v1/login_with_password')) {
          return {
            status: 200,
            data: { code: 0, data: { access_token: 'rac-pwd-tok', refresh_token: 'rac-pwd-ref', user_id: 'u-888' } },
            rawText: '{}',
          };
        }
        return { status: 200, data: {}, rawText: '{}' };
      }),
    };
    const mockAccountRepo: any = {
      listByChannel: (id: string) => createdAccounts.filter(a => a.channelId === id),
      create: vi.fn((_cid: string, input: any) => {
        const rec = { id: `raccoon-${createdAccounts.length + 1}`, channelId: 'raccoon', ...input };
        createdAccounts.push(rec);
        return rec;
      }),
    };
    const mockProxyRepo: any = {
      getById: vi.fn(() => ({ id: 'px-1', label: 'HK', protocol: 'socks5h', host: '1.2.3.4', port: 3333, exitIp: '1.2.3.4' })),
    };

    const mgr = new RemoteLoginManager(mockTransport, mockAccountRepo, mockProxyRepo);

    // 1. Default captcha config
    const capCfg = await mgr.getRaccoonCaptchaConfig();
    expect(capCfg).toMatchObject({ enabled: true, region: 'cn', prefix: 'hk1r5l', sceneId: '1pkmy0x3' });

    // 2. Failed captcha returns captchaFailed=true for in-popup retry
    await expect(
      mgr.sendRaccoonSms({
        proxyMode: 'bound',
        proxyId: 'px-1',
        phone: '+86 138-0013-8000',
        captchaVerifyParam: 'bad-captcha',
      })
    ).rejects.toMatchObject({ captchaFailed: true });

    // 3. Valid captcha sends SMS & verify reuses the EXACT same x-device-id
    const sent = await mgr.sendRaccoonSms({
      proxyMode: 'bound',
      proxyId: 'px-1',
      phone: '13800138000',
      nationCode: '+86',
      captchaVerifyParam: 'good-captcha-param',
    });
    expect(sent.phoneMasked).toBe('138****8000');
    const sendCall = calls[calls.length - 1];
    expect(sendCall.body.nation_code).toBe('86');
    expect(sendCall.body.captcha_param).toBe('good-captcha-param');

    const verified = await mgr.verifyRaccoonSms({ loginId: sent.loginId, code: '123456' });
    const verifyCall = calls[calls.length - 1];
    expect(verifyCall.url).toContain('/api/web/auth/v1/login_with_sms');
    expect(verifyCall.headers['x-device-id']).toBe(sendCall.headers['x-device-id']);
    expect(verifyCall.body.nation_code).toBe('86');
    expect(verifyCall.body.sms_code).toBe('123456');
    expect(verified.account.credentials.accessToken).toBe('rac-sms-tok');
    expect(verified.account.credentials.refreshToken).toBe('rac-sms-ref');
    expect(verified.account.fingerprint.deviceId).toBe(sent.deviceId);

    // 4. Fixed password login uses /api/web/auth/v1/login_with_password with encrypted phone & password
    const pwdRes = await mgr.start({
      channelId: 'raccoon',
      mode: 'phone',
      proxyMode: 'bound',
      proxyId: 'px-1',
      phone: '13800138000',
      password: 'MySecretPassword',
    });
    const pwdCall = calls[calls.length - 1];
    expect(pwdCall.url).toContain('/api/web/auth/v1/login_with_password');
    expect(pwdCall.body.nation_code).toBe('86');
    expect(pwdCall.body.password).not.toBe('MySecretPassword');
    expect(pwdRes.status).toBe('completed');
  });

  it('intercepts Trae authCodeInfo callback, maps www.trae.cn -> api.trae.cn, and verifies DeviceProof refresh', async () => {
    const cryptoMod = await import('node:crypto');
    const {
      RemoteLoginManager,
      isTraeCallbackUrl,
      resolveTraeApiHost,
      buildTraeExchangeCandidateUrls,
    } = await import('../../src/core/auth/remote-login-manager.js');

    // 1. Live callbackMatcher covers authCodeInfo + isRedirect format
    const liveCallback =
      'http://127.0.0.1:57386/authorize?isRedirect=true&scope=solo&authCodeInfo=%7B%22AuthCode%22%3A%22ac_live_999%22%2C%22ExpireAt%22%3A1795530437337%7D&loginTraceID=1ed7ba9f-3464-4f48-9a40-4e7686fbb198';
    expect(isTraeCallbackUrl(liveCallback)).toBe(true);
    expect(isTraeCallbackUrl('https://www.trae.cn/authorization?code_challenge=abc')).toBe(false);
    expect(isTraeCallbackUrl('http://127.0.0.1:57386/authorize')).toBe(false);

    // 2. Host normalization never targets www.trae.cn HTML host for API endpoints
    expect(resolveTraeApiHost('https://www.trae.cn')).toBe('https://api.trae.cn');
    expect(resolveTraeApiHost('www.trae.com.cn')).toBe('https://api.trae.com.cn');
    const candidateUrls = buildTraeExchangeCandidateUrls('https://www.trae.cn');
    expect(candidateUrls[0]).toBe('https://api.trae.cn/trae/api/v3/oauth/ExchangeToken');
    expect(candidateUrls.some((u) => u.includes('www.trae.cn'))).toBe(false);

    // 3. Full start -> submitCallback flow with GetLoginGuidance returning www.trae.cn
    const seenUrls: string[] = [];
    const createdAccounts: any[] = [];
    const mockTransport: any = {
      requestWithExplicitProxy: vi.fn(async (_pm: any, _px: any, opts: any) => {
        seenUrls.push(opts.url);
        if (opts.url.endsWith('/cloudide/api/v3/trae/GetLoginGuidance')) {
          return { status: 200, data: { Result: { LoginHost: 'www.trae.cn' } }, rawText: '{}' };
        }
        if (opts.url.endsWith('/trae/api/v3/oauth/ExchangeToken')) {
          expect(opts.url).toBe('https://api.trae.cn/trae/api/v3/oauth/ExchangeToken');
          expect(opts.body.AuthCode).toBe('ac_live_999');
          expect(opts.body.ClientID).toBe('en1oxy7wnw8j9n');
          return {
            status: 200,
            data: { Result: { Token: 'trae-jwt-live', RefreshToken: 'trae-ref-live', TokenExpireAt: '1900000000000' } },
            rawText: '{}',
          };
        }
        if (opts.url.endsWith('/cloudide/api/v3/trae/GetUserInfo')) {
          expect(opts.url).toBe('https://api.trae.cn/cloudide/api/v3/trae/GetUserInfo');
          return {
            status: 200,
            data: { Result: { UserID: 'uid-8899', ScreenName: 'TraeTester' } },
            rawText: '{}',
          };
        }
        return { status: 404, data: {}, rawText: 'not found' };
      }),
    };
    const mockAccountRepo: any = {
      listByChannel: (id: string) => createdAccounts.filter(a => a.channelId === id),
      create: vi.fn((_cid: string, input: any) => {
        const rec = { id: `trae-${createdAccounts.length + 1}`, channelId: 'trae', ...input };
        createdAccounts.push(rec);
        return rec;
      }),
    };
    const mockProxyRepo: any = {
      getById: vi.fn(() => ({ id: 'px-1', label: 'Aliyun', protocol: 'socks5h', host: '1.2.3.4', port: 1080 })),
    };

    const mgr = new RemoteLoginManager(mockTransport, mockAccountRepo, mockProxyRepo);
    const started = await mgr.start({
      channelId: 'trae',
      mode: 'paste_callback',
      proxyMode: 'bound',
      proxyId: 'px-1',
    });
    expect(started.authUrl).toContain('https://www.trae.cn/authorization?');
    const completed = await mgr.submitCallback('trae', started.loginId, liveCallback);
    expect(completed.session.status).toBe('completed');
    expect(completed.account.name).toBe('TraeTester');
    expect(completed.account.credentials.uid).toBe('uid-8899');
    expect(completed.account.credentials.apiHost).toBe('https://api.trae.cn');
    expect(seenUrls.some((u) => u.startsWith('https://www.trae.cn'))).toBe(false);

    // 4. RefreshCredentials with devicePrivateKey uses DeviceProof on api.trae.cn even if legacy apiHost was www.trae.cn
    const { publicKey, privateKey } = cryptoMod.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    let verifiedSig = false;
    const refreshTransport: any = {
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        expect(opts.url).toBe('https://api.trae.cn/trae/api/v3/oauth/ExchangeToken');
        expect(opts.headers['x-cloudide-token']).toBe('');
        const dp = opts.body.DeviceProof;
        expect(dp).toBeTruthy();
        const payload = `POST\n/trae/api/v3/oauth/ExchangeToken\n${opts.body.ClientID}\n${opts.body.RefreshToken}\n${dp.Timestamp}\n${dp.Nonce}`;
        verifiedSig = cryptoMod.verify(
          'sha256',
          Buffer.from(payload, 'utf-8'),
          { key: publicKey, dsaEncoding: 'der' },
          Buffer.from(dp.Signature, 'base64')
        );
        return {
          status: 200,
          data: { Result: { Token: 'trae-jwt-2', RefreshToken: 'trae-ref-2', TokenExpireAt: '1910000000000' } },
          rawText: '{}',
        };
      }),
    };
    const traePod = createTraeChannel(refreshTransport);
    const refreshed = await traePod.refreshCredentials!({
      id: 'trae-1',
      channelId: 'trae',
      proxyMode: 'bound',
      proxyId: 'px-1',
      credentials: {
        accessToken: 'trae-jwt-1',
        refreshToken: 'trae-ref-1',
        apiHost: 'https://www.trae.cn',
        authClientId: 'en1oxy7wnw8j9n',
      },
      fingerprint: {
        devicePublicKey: publicKey,
        devicePrivateKey: privateKey,
        deviceId: '1234567890123456',
        machineId: 'mach-1',
      },
    } as any);
    expect(verifiedSig).toBe(true);
    expect(refreshed?.credentials.accessToken).toBe('trae-jwt-2');
    expect(refreshed?.credentials.apiHost).toBe('https://api.trae.cn');
  });
});
