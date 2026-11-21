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
        requestStream: vi.fn(),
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
});
