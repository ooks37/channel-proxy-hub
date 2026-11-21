import { describe, it, expect, vi } from 'vitest';
import { buildApp } from '../../src/app.js';

describe('Task 7: Isolated Channel Admin APIs, Remote Headless Linux Login, Legacy Importer & Dual Gateway', () => {
  it('enforces channel isolation on accounts/activities and filters legacy accounts strictly to target channel', async () => {
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });

    const importRes = await app.inject({
      method: 'POST',
      url: '/api/channels/workbuddy-cn/accounts/import-legacy',
      payload: {
        accounts: [
          { name: 'wb-cn-1', provider: 'workbuddy', endpoint: 'https://www.codebuddy.cn', accessToken: 't1', uid: 'u1' },
          { name: 'wb-intl-1', provider: 'workbuddy-intl', endpoint: 'https://www.workbuddy.ai', accessToken: 't2', uid: 'u2' },
          { name: 'zcode-cn-1', provider: 'zcode', region: 'cn', jwt: 'j1', apiKey: 'k1' },
        ],
      },
    });
    expect(importRes.statusCode).toBe(200);
    expect(importRes.json().importedCount).toBe(1);

    const cnAccounts = (await app.inject({ method: 'GET', url: '/api/channels/workbuddy-cn/accounts' })).json();
    const intlAccounts = (await app.inject({ method: 'GET', url: '/api/channels/workbuddy-intl/accounts' })).json();
    expect(cnAccounts.accounts).toHaveLength(1);
    expect(cnAccounts.accounts[0].name).toBe('wb-cn-1');
    // Public projection MUST NOT expose raw accessToken
    expect(cnAccounts.accounts[0].credentials).toBeUndefined();
    expect(intlAccounts.accounts).toHaveLength(0);

    // Channel activities are completely isolated per channel
    const zcodeCnActs = (await app.inject({ method: 'GET', url: '/api/channels/zcode-cn/activities' })).json();
    const wbCnActs = (await app.inject({ method: 'GET', url: '/api/channels/workbuddy-cn/activities' })).json();
    expect(zcodeCnActs.activities.map((a: any) => a.id)).toContain('daily_claim');
    expect(zcodeCnActs.activities.map((a: any) => a.id)).toContain('weekly_claim');
    expect(wbCnActs.activities.map((a: any) => a.id)).toContain('cat_travel');
    expect(wbCnActs.activities.map((a: any) => a.id)).not.toContain('weekly_claim');

    await app.close();
  });

  it('supports remote headless Linux login with upfront proxy binding and callback URL paste for Trae & Raccoon', async () => {
    const mockReqWithProxy = vi.fn(async (_mode: any, proxy: any, opts: any) => {
      if (opts.url.includes('GetLoginGuidance')) {
        return { status: 200, data: { data: { loginHost: 'https://api.trae.cn' } }, rawText: '{}' };
      }
      if (opts.url.includes('ExchangeToken')) {
        return {
          status: 200,
          data: {
            data: {
              accessToken: 'trae-exchanged-jwt',
              refreshToken: 'trae-ref-tok',
              expiredAt: Date.now() + 3600_000,
              uid: 'trae-uid-88',
            },
          },
          rawText: '{}',
        };
      }
      if (opts.url.includes('login_with_authorization_code')) {
        return {
          status: 200,
          data: {
            code: 0,
            data: { access_token: 'rac-tok-99', refresh_token: 'rac-ref-99', user_id: 'rac-u99' },
          },
          rawText: '{}',
        };
      }
      return { status: 200, data: { code: 0, data: {} }, rawText: '{}' };
    });

    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: {
        requestWithExplicitProxy: mockReqWithProxy,
        requestJson: vi.fn(async () => ({ status: 200, data: { code: 0, data: {} }, rawText: '{}' })),
        requestStream: vi.fn(),
        agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      } as any,
    });

    // Add a socks5h proxy to Trae pod first
    const pxRes = await app.inject({
      method: 'POST',
      url: '/api/channels/trae/proxies',
      payload: { label: 'JP-Socks5h', url: 'socks5h://u:p@127.0.0.1:1080' },
    });
    const proxyId = pxRes.json().proxy.id;

    // Step 1: Start remote Trae login bound to socks5h proxy
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/channels/trae/login/start',
      payload: { proxyMode: 'bound', proxyId, accountName: 'trae-remote-1' },
    });
    expect(startRes.statusCode).toBe(200);
    const { loginId, mode, authUrl } = startRes.json();
    expect(mode).toBe('paste_callback');
    expect(authUrl).toContain('http://127.0.0.1:');
    // Confirm GetLoginGuidance went through our chosen socks5h proxy
    expect(mockReqWithProxy).toHaveBeenCalledWith(
      'bound',
      expect.objectContaining({ id: proxyId, protocol: 'socks5h' }),
      expect.objectContaining({ url: expect.stringContaining('GetLoginGuidance') })
    );

    // Step 2: Paste local browser callback URL back to remote Linux server
    const cbRes = await app.inject({
      method: 'POST',
      url: '/api/channels/trae/login/submit-callback',
      payload: {
        loginId,
        callbackUrl: 'http://127.0.0.1:45678/authorize?authCode=code-xyz&loginHost=https://api.trae.cn',
      },
    });
    expect(cbRes.statusCode).toBe(200);
    expect(cbRes.json().account.proxyMode).toBe('bound');
    expect(cbRes.json().account.proxyId).toBe(proxyId);

    await app.close();
  });

  it('routes /v1/chat/completions through GlobalSmartRouter with heterogeneous model rewrite and records per-channel report stats', async () => {
    const upstreamCalls: Array<{ url: string; model: string; ua: string }> = [];
    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: {
        requestJson: vi.fn(async (_acc: any, opts: any) => {
          upstreamCalls.push({
            url: opts.url,
            model: opts.body?.model,
            ua: opts.headers?.['User-Agent'] || '',
          });
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            data: {
              id: 'chatcmpl-1',
              object: 'chat.completion',
              model: opts.body?.model,
              choices: [{ index: 0, message: { role: 'assistant', content: 'hello from raccoon' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 60 } },
            },
            rawText: '{}',
          };
        }),
        requestStream: vi.fn(),
        requestWithExplicitProxy: vi.fn(),
        agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      } as any,
    });

    // Add 1 account to raccoon
    await app.inject({
      method: 'POST',
      url: '/api/channels/raccoon/accounts',
      payload: { name: 'rac-1', proxyMode: 'direct', credentials: { accessToken: 'rac-tok' }, remainCredits: 500 },
    });

    // Configure global route: deepseek-v4.1-flash -> Priority 1 raccoon (sn-deepseek-v4-1-flash-1017)
    await app.inject({
      method: 'POST',
      url: '/api/global-router/routes',
      payload: {
        unifiedModel: 'deepseek-v4.1-flash',
        aliases: ['deepseek-flash'],
        strategy: 'channel-then-expiry',
        targets: [
          { channelId: 'raccoon', upstreamModel: 'sn-deepseek-v4-1-flash-1017', priority: 1, enabled: true },
          { channelId: 'workbuddy-cn', upstreamModel: 'deepseek-v4.1-flash', priority: 2, enabled: true },
        ],
      },
    });

    // Call unified /v1/chat/completions
    const chatRes = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'deepseek-flash',
        stream: false,
        messages: [{ role: 'user', content: 'ping' }],
      },
    });
    expect(chatRes.statusCode).toBe(200);
    expect(chatRes.json().choices[0].message.content).toBe('hello from raccoon');
    expect(upstreamCalls[0].model).toBe('sn-deepseek-v4-1-flash-1017');
    expect(upstreamCalls[0].ua).toBe('@raccoon/office-desktop/1.1.3');

    // Verify stats landed in raccoon's isolated report (and NOT in workbuddy-cn)
    const racReport = (await app.inject({ method: 'GET', url: '/api/channels/raccoon/reports' })).json();
    const wbReport = (await app.inject({ method: 'GET', url: '/api/channels/workbuddy-cn/reports' })).json();
    expect(racReport.overview.totalRequests).toBe(1);
    expect(racReport.overview.totalCachedTokens).toBe(60);
    expect(wbReport.overview.totalRequests).toBe(0);

    await app.close();
  });
});
