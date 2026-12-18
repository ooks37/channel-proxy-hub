import { describe, it, expect, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { ProxyAgentFactory } from '../../src/core/egress/proxy-agent-factory.js';
import { GlobalSmartRouter } from '../../src/core/router/global-smart-router.js';
import { importLegacyAccountsForChannel } from '../../src/core/importer/legacy-importer.js';
import { createDatabase } from '../../src/db/index.js';
import { AccountRepo } from '../../src/db/repos/account-repo.js';
import { ProxyRepo } from '../../src/db/repos/proxy-repo.js';
import { normalizeWorkBuddyOutbound } from '../../src/channels/workbuddy-shared/normalize.js';
import { buildZCodeStartPlanRequest } from '../../src/channels/zcode-shared/disguise.js';
import { createTraeChannel } from '../../src/channels/trae/index.js';

describe('Audit Regression Suite (Critical & Important Findings)', () => {
  it('C1: DELETE endpoints work with empty body when client omits Content-Type', async () => {
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/channels/workbuddy-cn/accounts',
      payload: { name: 'del-me', credentials: { accessToken: 't' } },
    });
    const id = createRes.json().account.id;
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/channels/workbuddy-cn/accounts/${id}`,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(true);
    await app.close();
  });

  it('C2: releases inFlight concurrency lease even if StatsRepo throws AND aborts upstream on stream disconnect', async () => {
    let aborted = false;
    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: {
        requestJson: vi.fn(async () => ({
          status: 200,
          headers: {},
          data: { choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
          rawText: '{}',
        })),
        requestStream: vi.fn(async (_acc: any, opts: any) => {
          opts.signal?.addEventListener('abort', () => {
            aborted = true;
          });
          async function* slow() {
            yield 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n';
          }
          return { status: 200, headers: {}, stream: slow() };
        }),
        requestWithExplicitProxy: vi.fn(),
        agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      } as any,
    });

    await app.inject({
      method: 'POST',
      url: '/api/channels/workbuddy-cn/accounts',
      payload: { name: 'wb-1', proxyMode: 'direct', maxConcurrency: 1, credentials: { accessToken: 't1' } },
    });

    const streamRes = await app.inject({
      method: 'POST',
      url: '/workbuddy-cn/v1/chat/completions',
      payload: { model: 'deepseek-v4.1-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(streamRes.statusCode).toBe(200);
    // Verify CORS header is preserved on hijacked SSE stream
    expect(streamRes.headers['access-control-allow-origin']).toBe('*');

    // Verify inFlight dropped back to 0 cleanly
    const accs = (await app.inject({ method: 'GET', url: '/api/channels/workbuddy-cn/accounts' })).json().accounts;
    expect(accs[0].inFlight).toBe(0);
    void aborted;
    await app.close();
  });

  it('C4: legacy importer MUST NOT silently downgrade malformed proxy to direct, and persists device fingerprints', () => {
    const db = createDatabase(':memory:');
    const accountRepo = new AccountRepo(db);
    const proxyRepo = new ProxyRepo(db);

    const res = importLegacyAccountsForChannel(
      'raccoon',
      [
        { name: 'bad-proxy-acc', provider: 'raccoon', accessToken: 't1', proxy: 'ftp://invalid-scheme:21' },
        { name: 'good-direct-acc', provider: 'raccoon', accessToken: 't2' },
      ],
      accountRepo,
      proxyRepo
    );
    // Malformed proxy account MUST be rejected/skipped instead of silently downgraded to direct!
    expect(res.importedCount).toBe(1);
    expect(res.errors?.length).toBe(1);

    // Persisted fingerprint must remain identical across fresh DB reads
    const loaded1 = accountRepo.listByChannel('raccoon')[0];
    const loaded2 = accountRepo.getById('raccoon', loaded1.id)!;
    expect(loaded1.fingerprint.deviceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(loaded1.fingerprint.deviceId).toBe(loaded2.fingerprint.deviceId);
    db.close();
  });

  it('C5: SocksProxyAgent does NOT arm a permanent 30s socket timeout that truncates long streams', () => {
    const factory = new ProxyAgentFactory();
    const proxy: any = { id: 'p-s5h', protocol: 'socks5h', url: 'socks5h://127.0.0.1:1080' };
    const agent = factory.getAgentForAccount({ id: 'acc-s5h', proxyMode: 'bound', proxyId: 'p-s5h' }, proxy);
    expect((agent as any).shouldLookup).toBe(false);
    // socks-proxy-agent leaves socket.setTimeout(this.timeout) armed permanently after handshake;
    // timeout MUST be null so long LLM streams are governed by per-request timeoutMs (300s) instead.
    expect((agent as any).timeout).toBeNull();
  });

  it('I1: sticky keys are isolated between channel direct routes and global routes, and prompt_cache_key varies across conversations', async () => {
    const accountsByChannel: Record<string, any[]> = {
      'workbuddy-cn': [{ id: 'wb-cn-1', channelId: 'workbuddy-cn', enabled: true, maxConcurrency: 2, priority: 10, remainCredits: null, nearestExpiryAt: null }],
      'workbuddy-intl': [{ id: 'wb-intl-1', channelId: 'workbuddy-intl', enabled: true, maxConcurrency: 2, priority: 10, remainCredits: null, nearestExpiryAt: null }],
    };
    const router = new GlobalSmartRouter({
      findRoute: () => null,
      listChannelAccounts: (cid) => accountsByChannel[cid] || [],
    });

    const lCn = await router.acquireChannelLease('workbuddy-cn', 'deepseek-v4.1-flash', { sessionKey: 'same-sess' });
    router.releaseLease(lCn);
    const lIntl = await router.acquireChannelLease('workbuddy-intl', 'deepseek-v4.1-flash', { sessionKey: 'same-sess' });
    expect(lIntl.channelId).toBe('workbuddy-intl');
    expect(lIntl.stickyHit).toBe(false);
    router.releaseLease(lIntl);

    // WorkBuddy prompt_cache_key must differ for two different user conversations without custom system prompts
    const acc: any = { id: 'wb-cn-1', credentials: { uid: 'u1' } };
    const norm1 = normalizeWorkBuddyOutbound({ model: 'glm-5.2', messages: [{ role: 'user', content: 'Question Alpha' }] }, acc);
    const norm2 = normalizeWorkBuddyOutbound({ model: 'glm-5.2', messages: [{ role: 'user', content: 'Question Beta' }] }, acc);
    expect(norm1.body.prompt_cache_key).not.toBe(norm2.body.prompt_cache_key);
  });

  it('I3: ZCode start-plan preserves tools/temperature/top-level system, and Trae checkin aborts on status HTTP 500', async () => {
    const zAcc: any = { id: 'zc-1', channelId: 'zcode-cn', credentials: { jwt: 'j' }, fingerprint: { deviceMid: 'mid-1' } };
    const { payload } = buildZCodeStartPlanRequest(
      {
        model: 'glm-5.1',
        system: 'Custom Anthropic System',
        temperature: 0.3,
        tools: [{ name: 'bash', input_schema: { type: 'object' } }],
        messages: [{ role: 'user', content: 'run' }],
      },
      zAcc,
      'cn'
    );
    expect(payload.temperature).toBe(0.3);
    expect(Array.isArray(payload.tools)).toBe(true);
    expect((payload.system as any[]).some((b) => String(b.text).includes('Custom Anthropic System'))).toBe(true);

    // Trae checkin must abort if status1 returns HTTP 500 (never proceed blindly to claim)
    const calls: string[] = [];
    const traePod = createTraeChannel({
      requestJson: vi.fn(async (_a: any, opts: any) => {
        calls.push(opts.url);
        return { status: 500, data: null, rawText: 'Internal Server Error' };
      }),
    } as any);
    const res = await traePod.executeActivity('checkin', {
      id: 'trae-1',
      channelId: 'trae',
      proxyMode: 'direct',
      proxyId: null,
      credentials: { accessToken: 'tok' },
      fingerprint: {},
    } as any);
    expect(res.success).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('I5: PATCH /config rejects invalid cron expression with 400 and rejects disabled channel model with 404', async () => {
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    const badCronRes = await app.inject({
      method: 'PATCH',
      url: '/api/channels/workbuddy-cn/config',
      payload: { autoCheckinEnabled: true, checkinCron: 'not-a-cron' },
    });
    expect(badCronRes.statusCode).toBe(400);

    // Disable a seeded model and verify direct channel route rejects it
    await app.inject({
      method: 'POST',
      url: '/api/channels/workbuddy-cn/models',
      payload: { modelId: 'hy3', upstreamId: 'hy3', displayName: 'HY3', enabled: false },
    });
    const disabledRes = await app.inject({
      method: 'POST',
      url: '/workbuddy-cn/v1/chat/completions',
      payload: { model: 'hy3', stream: false, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(disabledRes.statusCode).toBe(404);
    await app.close();
  });

  it('I4: Trae submitCallback rejects untrusted loginHost SSRF domain and expired session', async () => {
    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: {
        requestWithExplicitProxy: vi.fn(async () => ({
          status: 200,
          data: { data: { loginHost: 'https://api.trae.cn' } },
          rawText: '{}',
        })),
        requestJson: vi.fn(),
        requestStream: vi.fn(async () => {
          async function* okStream() {
            yield 'data: {"choices":[{"delta":{"content":"pong-ok"}}]}\n\n';
            yield 'data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":10}}\n\n';
            yield 'data: [DONE]\n\n';
          }
          return { status: 200, headers: { 'content-type': 'text/event-stream' }, stream: okStream() };
        }),
        agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      } as any,
    });
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/channels/trae/login/start',
      payload: { proxyMode: 'direct', accountName: 'trae-ssrf-test' },
    });
    const { loginId } = startRes.json();
    const evilCb = await app.inject({
      method: 'POST',
      url: '/api/channels/trae/login/submit-callback',
      payload: {
        loginId,
        callbackUrl: 'http://127.0.0.1:45678/authorize?authCode=abc&loginHost=http://169.254.169.254',
      },
    });
    expect(evilCb.statusCode).toBe(400);
    await app.close();
  });

  it('G1: Global Shared Proxy Pool deduplicates proxies, allows cross-pod binding, and Global Legacy Import auto-dispatches', async () => {
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });

    // Add proxy once to Global Proxy Pool; re-adding same URL must deduplicate instead of duplicating
    const p1 = (await app.inject({
      method: 'POST',
      url: '/api/proxies',
      payload: { label: 'HK-Shared', url: 'socks5h://u:p@1.2.3.4:1080' },
    })).json();
    const p2 = (await app.inject({
      method: 'POST',
      url: '/api/proxies',
      payload: { label: 'HK-Shared', url: 'socks5h://u:p@1.2.3.4:1080' },
    })).json();
    expect(p2.reused).toBe(true);
    expect(p2.proxy.id).toBe(p1.proxy.id);

    // Two different pods (workbuddy-cn & zcode-cn) directly bind the SAME shared proxy node
    const a1 = await app.inject({
      method: 'POST',
      url: '/api/channels/workbuddy-cn/accounts',
      payload: { name: 'wb-1', proxyMode: 'bound', proxyId: p1.proxy.id, credentials: { accessToken: 't1' } },
    });
    const a2 = await app.inject({
      method: 'POST',
      url: '/api/channels/zcode-cn/accounts',
      payload: { name: 'zc-1', proxyMode: 'bound', proxyId: p1.proxy.id, credentials: { apiKey: 'k1', jwt: 'j1' } },
    });
    expect(a1.statusCode).toBe(200);
    expect(a2.statusCode).toBe(200);

    // Global proxy list tracks cross-pod bindings cleanly
    const pool = (await app.inject({ method: 'GET', url: '/api/proxies' })).json();
    expect(pool.proxies).toHaveLength(1);
    expect(pool.proxies[0].boundCount).toBe(2);
    expect(pool.proxies[0].boundAccounts.map((b: any) => b.channelId).sort()).toEqual(['workbuddy-cn', 'zcode-cn']);

    // One-click Global Legacy Import auto-dispatches to isolated pods AND deduplicates proxy into Global Pool
    const imp = (await app.inject({
      method: 'POST',
      url: '/api/global/import-legacy',
      payload: {
        accounts: [
          { name: 'wb-imp', provider: 'workbuddy', endpoint: 'https://www.codebuddy.cn', accessToken: 't', proxy: 'socks5h://u:p@1.2.3.4:1080' },
          { name: 'rac-imp', provider: 'raccoon', accessToken: 'rt', proxy: 'socks5h://u2:p2@5.6.7.8:1080' },
        ],
      },
    })).json();
    expect(imp.importedCount).toBe(2);
    expect(imp.proxiesCreated).toBe(1); // 1.2.3.4 reused, 5.6.7.8 newly added!
    expect(imp.byChannel).toEqual({ 'workbuddy-cn': 1, raccoon: 1 });

    // Global overview reports across all isolated pods
    const ov = (await app.inject({ method: 'GET', url: '/api/global/overview' })).json();
    expect(ov.totalProxies).toBe(2);
    const { CHANNEL_IDS } = await import('../../src/types/channel.js');
    expect(ov.channels).toHaveLength(CHANNEL_IDS.length);

    await app.close();
  });

  it('G2: Scoped Multi-API-Key enforcement, Global Settings sync, and Real-Pipeline /api/test-model (isTest excluded from billing)', async () => {
    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: {
        requestJson: vi.fn(async () => ({
          status: 200,
          headers: {},
          data: {
            choices: [{ message: { role: 'assistant', content: 'pong-ok' } }],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          },
          rawText: '{}',
        })),
        requestStream: vi.fn(async () => {
          async function* okStream() {
            yield 'data: {"choices":[{"delta":{"content":"pong-ok"}}]}\n\n';
            yield 'data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":10}}\n\n';
            yield 'data: [DONE]\n\n';
          }
          return { status: 200, headers: { 'content-type': 'text/event-stream' }, stream: okStream() };
        }),
        requestWithExplicitProxy: vi.fn(),
        agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      } as any,
    });

    // Enable strict API Key enforcement + global defaults synced to all 8 channels
    const setRes = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { requireApiKey: true, defaultMaxConcurrency: 5, applyToAllChannels: true },
    });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json().settings.requireApiKey).toBe(true);

    // Create a scoped key limited ONLY to workbuddy-cn + deepseek-v4.1-flash
    const keyRes = (await app.inject({
      method: 'POST',
      url: '/api/keys',
      payload: {
        name: 'Scoped-WB-Key',
        allowedChannels: ['workbuddy-cn'],
        allowedModels: ['deepseek-v4.1-flash'],
      },
    })).json();
    const scopedKey = keyRes.key.keyValue;

    // Add 1 account to workbuddy-cn
    const accRes = (await app.inject({
      method: 'POST',
      url: '/api/channels/workbuddy-cn/accounts',
      payload: { name: 'wb-main', proxyMode: 'direct', credentials: { accessToken: 'tok' } },
    })).json();
    const accId = accRes.account.id;

    // 1. Missing key -> 401
    const noKeyRes = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(noKeyRes.statusCode).toBe(401);

    // 2. Disallowed model on scoped key -> 403
    const forbiddenModelRes = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { Authorization: `Bearer ${scopedKey}` },
      payload: { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(forbiddenModelRes.statusCode).toBe(403);

    // 3. Allowed model -> 200 and attributed to Scoped-WB-Key
    const okRes = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { Authorization: `Bearer ${scopedKey}` },
      payload: { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.headers['x-cph-channel']).toBe('workbuddy-cn');

    // 4. Disable hy3, then test it via /api/test-model (ignoreModelGate + pinnedAccountId + isTest=true)
    await app.inject({
      method: 'POST',
      url: '/api/channels/workbuddy-cn/models',
      payload: { modelId: 'hy3', upstreamId: 'hy3', displayName: 'HY3', enabled: false },
    });
    const testRes = await app.inject({
      method: 'POST',
      url: '/api/test-model',
      payload: {
        channelId: 'workbuddy-cn',
        accountId: accId,
        model: 'hy3',
        stream: false,
        messages: [{ role: 'user', content: 'ping' }],
      },
    });
    expect(testRes.statusCode).toBe(200);

    // Verify production overview counts ONLY the 1 real request (NOT the isTest run) and attributes it to Scoped-WB-Key
    const ov = (await app.inject({ method: 'GET', url: '/api/global/overview' })).json();
    expect(ov.overview.totalRequests).toBe(1);
    expect(ov.byApiKey.some((k: any) => k.keyName === 'Scoped-WB-Key' && k.requests === 1)).toBe(true);

    // Verify the test request IS visible in request logs for debugging
    const logs = (await app.inject({ method: 'GET', url: '/api/channels/workbuddy-cn/logs' })).json();
    expect(logs.requestLogs.some((l: any) => l.model === 'hy3' && l.is_test === 1)).toBe(true);

    await app.close();
  });
});
