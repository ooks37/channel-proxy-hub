import http from 'node:http';
import net from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { startBrowserProxyBridge } from '../../src/core/auth/browser-proxy-bridge.js';
import { RemoteLoginManager } from '../../src/core/auth/remote-login-manager.js';
import { AccountTransport } from '../../src/core/egress/account-transport.js';
import { redactProxyUrl } from '../../src/core/egress/proxy-agent-factory.js';
import { createDatabase } from '../../src/db/index.js';
import { AccountRepo } from '../../src/db/repos/account-repo.js';
import { ProxyRepo } from '../../src/db/repos/proxy-repo.js';
import { WB_WEB_UA } from '../../src/channels/workbuddy-shared/disguise.js';
import { normalizeWorkBuddyOutbound } from '../../src/channels/workbuddy-shared/normalize.js';
import { buildWorkBuddyChatReportEvent } from '../../src/channels/workbuddy-shared/billing.js';
import { zcodeCaptchaPool } from '../../src/channels/zcode-shared/captcha-pool.js';

describe('Anti-Ban Hardening, Fail-Closed Proxy Bridge & Gateway Security Regressions', () => {
  it('tunnels HTTPS CONNECT through explicit upstream proxy and fails closed when unreachable', async () => {
    // 1. Minimal mock upstream HTTP CONNECT proxy that echoes a banner over the tunneled socket
    let connectSeenHost = '';
    let seenProxyAuth = '';
    const upstreamProxy = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    upstreamProxy.on('connect', (req, clientSocket) => {
      connectSeenHost = req.url || '';
      seenProxyAuth = String(req.headers['proxy-authorization'] || '');
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      clientSocket.write('PONG_FROM_UPSTREAM_PROXY');
      clientSocket.end();
    });
    await new Promise<void>((resolve) => upstreamProxy.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamProxy.address() as net.AddressInfo).port;

    const bridge = await startBrowserProxyBridge({
      id: 'px-test-1',
      channelId: 'global',
      label: 'test-http-px',
      groupTag: '',
      url: `http://alice:s3cr3t@127.0.0.1:${upstreamPort}`,
      protocol: 'http',
      host: '127.0.0.1',
      port: upstreamPort,
      username: 'alice',
      password: 's3cr3t',
      exitIp: null,
      exitRegion: null,
      latencyMs: null,
      probeOk: null,
      lastError: null,
      lastCheckedAt: null,
      createdAt: Date.now(),
    });

    try {
      const response = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(bridge.port, '127.0.0.1', () => {
          sock.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
        });
        let buf = '';
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf-8');
        });
        sock.on('end', () => resolve(buf));
        sock.on('error', reject);
      });
      expect(response).toContain('200 Connection Established');
      expect(response).toContain('PONG_FROM_UPSTREAM_PROXY');
      expect(connectSeenHost).toBe('example.com:443');
      expect(seenProxyAuth).toBe(`Basic ${Buffer.from('alice:s3cr3t').toString('base64')}`);
    } finally {
      await bridge.close();
      await new Promise<void>((resolve) => upstreamProxy.close(() => resolve()));
    }

    // 2. Fail-Closed when upstream proxy port is dead (must return 502, never dial target directly)
    const deadBridge = await startBrowserProxyBridge({
      id: 'px-dead',
      channelId: 'global',
      label: 'dead-px',
      groupTag: '',
      url: 'http://127.0.0.1:1',
      protocol: 'http',
      host: '127.0.0.1',
      port: 1,
      username: null,
      password: null,
      exitIp: null,
      exitRegion: null,
      latencyMs: null,
      probeOk: null,
      lastError: null,
      lastCheckedAt: null,
      createdAt: Date.now(),
    });
    try {
      const deadRes = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(deadBridge.port, '127.0.0.1', () => {
          sock.write('CONNECT 127.0.0.1:80 HTTP/1.1\r\nHost: 127.0.0.1:80\r\n\r\n');
        });
        let buf = '';
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf-8');
        });
        sock.on('end', () => resolve(buf));
        sock.on('error', reject);
      });
      expect(deadRes).toContain('502 Bad Gateway');
    } finally {
      await deadBridge.close();
    }
  });

  it('strips leaked tool UAs on Trae login, adds official WorkBuddy login headers, and eliminates cph- telemetry fingerprints', async () => {
    const db = createDatabase(':memory:');
    const accountRepo = new AccountRepo(db);
    const proxyRepo = new ProxyRepo(db);
    const seenHeaders: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockTransport = {
      requestWithExplicitProxy: vi.fn(async (_mode: any, _proxy: any, opts: any) => {
        seenHeaders.push({ url: opts.url, headers: opts.headers || {} });
        if (opts.url.includes('/v2/plugin/auth/state')) {
          return {
            status: 200,
            data: { data: { state: 'wb-state-1', authUrl: 'https://www.workbuddy.cn/login?state=wb-state-1' } },
            rawText: '{}',
          };
        }
        if (opts.url.includes('GetLoginGuidance')) {
          return { status: 200, data: { Result: { LoginHost: 'https://api.trae.cn' } }, rawText: '{}' };
        }
        return { status: 200, data: {}, rawText: '{}' };
      }),
    } as any;

    const mgr = new RemoteLoginManager(mockTransport, accountRepo, proxyRepo);
    try {
      const wbSession = await mgr.start({
        channelId: 'workbuddy-cn',
        proxyMode: 'direct',
        proxyId: null,
      });
      expect(wbSession.status).toBe('pending');
      const wbInit = seenHeaders.find((h) => h.url.includes('/v2/plugin/auth/state'));
      expect(wbInit?.headers['User-Agent']).toMatch(/^WorkBuddy\//);
      expect(wbInit?.headers['X-Product']).toBe('SaaS');
      expect(wbInit?.headers['X-Domain']).toBe('copilot.tencent.com');

      const traeSession = await mgr.start({
        channelId: 'trae',
        proxyMode: 'direct',
        proxyId: null,
      });
      expect(traeSession.authUrl).toContain('code_challenge_method=S256');
      const traeGuidance = seenHeaders.find((h) => h.url.includes('GetLoginGuidance'));
      expect(traeGuidance?.headers['User-Agent']).toBe('Trae/3.6.38');
      expect(traeGuidance?.headers['User-Agent']).not.toContain('antigravity-cockpit-tools');

      // WorkBuddy UA + cache key + telemetry prefix checks
      expect(WB_WEB_UA).toContain('Chrome/159.0.8154.112');
      const normNormal = normalizeWorkBuddyOutbound(
        {
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'system', content: 'late system' },
          ],
        },
        { id: 'acc-1', credentials: { uid: 'uid-999' } },
        false
      );
      expect((normNormal.body.messages as any[])[0].role).toBe('system');
      expect(String(normNormal.body.prompt_cache_key)).not.toContain('cph-');

      const normDeg = normalizeWorkBuddyOutbound(
        { messages: [{ role: 'user', content: 'hi' }] },
        { id: 'acc-1', credentials: { uid: 'uid-999' } },
        true
      );
      expect(String(normDeg.body.prompt_cache_key)).toMatch(/:deg$/);
      expect(normDeg.body.prompt_cache_key).not.toBe(normNormal.body.prompt_cache_key);

      const reportEvt = buildWorkBuddyChatReportEvent('model-x');
      expect(String(reportEvt.conversationId)).not.toMatch(/^cph-/);
    } finally {
      mgr.shutdown();
      db.close();
    }
  });

  it('partitions ZCode captcha pool by cn vs intl region, redacts proxy credentials, and strips devicePrivateKey from public accounts', () => {
    while (zcodeCaptchaPool.take('cn')) {
      // drain
    }
    while (zcodeCaptchaPool.take('intl')) {
      // drain
    }
    zcodeCaptchaPool.push([
      { param: 'cn-tok-1', region: 'cn' },
      { param: 'intl-tok-1', region: 'intl' },
    ]);

    expect(zcodeCaptchaPool.getStats('cn').ready).toBe(1);
    expect(zcodeCaptchaPool.getStats('intl').ready).toBe(1);
    expect(zcodeCaptchaPool.take('cn')?.param).toBe('cn-tok-1');
    expect(zcodeCaptchaPool.take('cn')).toBeNull();
    expect(zcodeCaptchaPool.take('intl')?.param).toBe('intl-tok-1');

    const redacted = redactProxyUrl('socks5h://user:superSecret@1.2.3.4:1080');
    expect(redacted).toBe('socks5h://***@1.2.3.4:1080');
    expect(redacted).not.toContain('superSecret');
    expect(redacted).not.toContain('user');

    const db = createDatabase(':memory:');
    try {
      const repo = new AccountRepo(db);
      const created = repo.create('trae', {
        name: 'trae-sec',
        credentials: { accessToken: 'tok-1234567890', phone: '13800138000' },
        fingerprint: {
          devicePublicKey: 'PUB-KEY',
          devicePrivateKey: '-----BEGIN ' + 'PRIVATE KEY-----SECRET',
        },
      });
      const pub = repo.toPublicAccount(created);
      expect((pub.fingerprint as any).devicePrivateKey).toBeUndefined();
      expect(pub.fingerprint.devicePublicKey).toBe('PUB-KEY');
      expect(pub.credentialsSummary.phone).not.toBe('13800138000');
      expect(pub.credentialsSummary.phone).toContain('****');
    } finally {
      db.close();
    }
  });

  it('preserves Fail-Closed on backup import with missing proxy, revokes admin token on logout, and avoids AbortError misclassification', async () => {
    // 1. AccountTransport must NOT wrap AbortError as EgressProxyUnreachableError
    const transport = new AccountTransport({
      resolveProxy: () => ({
        id: 'px-1',
        channelId: 'global',
        label: 'px',
        groupTag: '',
        url: 'http://127.0.0.1:1',
        protocol: 'http',
        host: '127.0.0.1',
        port: 1,
        username: null,
        password: null,
        exitIp: null,
        exitRegion: null,
        latencyMs: null,
        probeOk: null,
        lastError: null,
        lastCheckedAt: null,
        createdAt: Date.now(),
      }),
    });
    const ac = new AbortController();
    ac.abort();
    let caughtErr: any = null;
    try {
      await transport.requestJson(
        {
          id: 'a1',
          channelId: 'raccoon',
          name: 'a1',
          enabled: true,
          proxyMode: 'bound',
          proxyId: 'px-1',
          maxConcurrency: 2,
          priority: 100,
          remainCredits: null,
          nearestExpiryAt: null,
          cooldownUntil: null,
          lastError: null,
          credentials: {},
          fingerprint: {},
          quotaDetail: null,
          checkinState: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        { method: 'GET', url: 'https://example.com', signal: ac.signal }
      );
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeTruthy();
    expect(caughtErr.name).not.toBe('EgressProxyUnreachableError');

    // 2. Full app test: backup import Fail-Closed + logout token revocation + login capabilities
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
      const capRes = await app.inject({
        method: 'GET',
        url: '/api/channels/workbuddy-cn/login/capabilities',
      });
      expect(capRes.statusCode).toBe(200);
      expect(typeof capRes.json().cloudBrowserAvailable).toBe('boolean');

      // Import a backup where account was bound to a proxyId that does NOT exist in backup/DB
      const importRes = await app.inject({
        method: 'POST',
        url: '/api/backup/import-json',
        payload: {
          proxies: [],
          channels: {
            'workbuddy-cn': {
              accounts: [
                {
                  name: 'bound-orphan',
                  enabled: true,
                  proxyMode: 'bound',
                  proxyId: 'missing-proxy-id',
                  credentials: { accessToken: 'wb-tok-abc' },
                },
              ],
            },
          },
        },
      });
      expect(importRes.statusCode).toBe(200);
      const listRes = await app.inject({ method: 'GET', url: '/api/channels/workbuddy-cn/accounts' });
      const importedAcc = listRes.json().accounts.find((a: any) => a.name === 'bound-orphan');
      expect(importedAcc.proxyMode).toBe('bound');
      expect(importedAcc.proxyId).toBe('missing-proxy-id');
      expect(importedAcc.enabled).toBe(false);
      expect(importedAcc.lastError).toContain('Fail-Closed');

      // Admin logout must immediately revoke old token server-side
      const setPwd = await app.inject({
        method: 'POST',
        url: '/api/auth/password',
        payload: { newPassword: 'logout-test-pwd' },
      });
      expect(setPwd.statusCode).toBe(200);
      const token1 = setPwd.json().token;

      const beforeLogout = await app.inject({
        method: 'GET',
        url: '/api/channels',
        headers: { authorization: `Bearer ${token1}` },
      });
      expect(beforeLogout.statusCode).toBe(200);

      await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: `Bearer ${token1}` },
      });

      const afterLogout = await app.inject({
        method: 'GET',
        url: '/api/channels',
        headers: { authorization: `Bearer ${token1}` },
      });
      expect(afterLogout.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('returns per-account latestByAccount pass/fail summary in GET /api/channels/:channelId/activities', async () => {
    const fakeTransport = {
      agentFactory: { evictAccount: () => {}, evictAll: () => {} },
      requestJson: async (_acc: any, req: any) => {
        if (req.url.includes('claim-gift')) {
          return { status: 200, headers: {}, data: { code: 0, data: { credit: 500 } }, rawText: '{}' };
        }
        if (req.url.includes('claim-compensation')) {
          return { status: 500, headers: {}, data: { code: 500, msg: 'server busy' }, rawText: 'err' };
        }
        return { status: 200, headers: {}, data: { code: 0, data: {} }, rawText: '{}' };
      },
      requestStream: async () => {
        throw new Error('not used');
      },
      requestWithExplicitProxy: async () => ({ status: 200, headers: {}, data: {}, rawText: '{}' }),
    } as any;

    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: fakeTransport,
    });
    try {
      const a1 = (
        await app.inject({
          method: 'POST',
          url: '/api/channels/workbuddy-cn/accounts',
          payload: { name: 'acc-pass', credentials: { accessToken: 'tok-1', uid: 'u1' } },
        })
      ).json().account;
      const a2 = (
        await app.inject({
          method: 'POST',
          url: '/api/channels/workbuddy-cn/accounts',
          payload: { name: 'acc-fail', credentials: {} },
        })
      ).json().account;

      await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/activities/claim_rewards/run',
        payload: { accountId: a1.id },
      });
      await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/activities/checkin/run',
        payload: { accountId: a2.id },
      });

      const actRes = await app.inject({
        method: 'GET',
        url: '/api/channels/workbuddy-cn/activities',
      });
      expect(actRes.statusCode).toBe(200);
      const body = actRes.json();
      expect(body.latestByAccount[a1.id].claim_rewards.success).toBe(true);
      expect(body.latestByAccount[a1.id].claim_rewards.isToday).toBe(true);
      const subItems = body.latestByAccount[a1.id].claim_rewards.rawDetail?.items;
      expect(Array.isArray(subItems)).toBe(true);
      expect(subItems.find((i: any) => i.name === '新手礼包')?.passed).toBe(true);
      expect(subItems.find((i: any) => i.name === '活动补偿')?.passed).toBe(false);
      expect(body.latestByAccount[a2.id].checkin.success).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('supports structured proxy fields and flexible ip:port:user:pass batch import in POST /api/proxies', async () => {
    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
    });
    try {
      const singleRes = await app.inject({
        method: 'POST',
        url: '/api/proxies',
        payload: {
          protocol: 'socks5h',
          host: '10.20.30.40',
          port: 10808,
          username: 'alice',
          password: 'p@ss:word',
          label: 'HK-Structured',
          groupTag: '香港家宽',
        },
      });
      expect(singleRes.statusCode).toBe(200);
      const singleProxy = singleRes.json().proxy;
      expect(singleProxy.protocol).toBe('socks5h');
      expect(singleProxy.host).toBe('10.20.30.40');
      expect(singleProxy.port).toBe(10808);
      expect(singleProxy.username).toBe('alice');
      expect(singleProxy.password).toBe('p@ss:word');
      expect(singleProxy.label).toBe('HK-Structured');

      const badPortRes = await app.inject({
        method: 'POST',
        url: '/api/proxies',
        payload: { protocol: 'http', host: '10.20.30.40', port: 99999 },
      });
      expect(badPortRes.statusCode).toBe(400);

      const batchRes = await app.inject({
        method: 'POST',
        url: '/api/proxies',
        payload: {
          defaultProtocol: 'socks5h',
          groupTag: '美西批导',
          batchText: [
            '192.0.2.10:1080:bob:sec:ret US-Node1',
            'carol:pw123@192.0.2.11:2080 US-Node2',
            '192.0.2.12:3080 US-Node3',
            'http://dave:pw456@192.0.2.13:8080 US-Http',
          ].join('\n'),
        },
      });
      expect(batchRes.statusCode).toBe(200);
      const batch = batchRes.json();
      expect(batch.createdCount).toBe(4);
      expect(batch.errors).toEqual([]);
      expect(batch.proxies[0]).toMatchObject({
        protocol: 'socks5h',
        host: '192.0.2.10',
        port: 1080,
        username: 'bob',
        password: 'sec:ret',
        label: 'US-Node1',
      });
      expect(batch.proxies[1]).toMatchObject({
        protocol: 'socks5h',
        host: '192.0.2.11',
        port: 2080,
        username: 'carol',
        password: 'pw123',
      });
      expect(batch.proxies[2]).toMatchObject({
        protocol: 'socks5h',
        host: '192.0.2.12',
        port: 3080,
        username: null,
      });
      expect(batch.proxies[3]).toMatchObject({
        protocol: 'http',
        host: '192.0.2.13',
        port: 8080,
        username: 'dave',
      });
    } finally {
      await app.close();
    }
  });

  it('syncs upstream model multipliers/context, supports sync-all & batch-toggle, and parses WorkBuddy quota packages cleanly', async () => {
    const fakeTransport = {
      agentFactory: { evictAccount: () => {}, evictAll: () => {} },
      requestJson: async (_acc: any, req: any) => {
        if (req.url.includes('/v3/config')) {
          return {
            status: 200,
            headers: {},
            data: {
              data: {
                agents: [{ id: 'cli', models: ['deepseek-v4.1-flash', 'kimi-k3-1'] }],
                models: [
                  {
                    id: 'deepseek-v4.1-flash',
                    name: 'DeepSeek-V4.1-Flash',
                    credits: 'x0.11',
                    descriptionZh: '低倍率主力模型',
                    maxInputTokens: 1000000,
                    maxOutputTokens: 128000,
                    supportsImages: true,
                    supportsReasoning: true,
                    supportsToolCall: true,
                  },
                  {
                    id: 'kimi-k3-1',
                    name: 'Kimi-K3',
                    credits: 'x1.62',
                    maxInputTokens: 1000000,
                    maxOutputTokens: 32000,
                    supportsImages: false,
                    supportsReasoning: true,
                    supportsToolCall: true,
                  },
                  {
                    id: 'deepseek-v3-1',
                    name: 'DeepSeek-V3.1 (Legacy)',
                    credits: 'x0.52',
                    maxInputTokens: 96000,
                    maxOutputTokens: 32000,
                  },
                  {
                    id: 'wb-lite',
                    name: 'wb-lite',
                    disabled: true,
                  },
                  {
                    id: 'kling-video-v3',
                    name: 'Kling-Video-V3',
                    tags: ['text-to-video'],
                  },
                ],
              },
            },
            rawText: '{}',
          };
        }
        if (req.url.includes('/v2/billing/meter/get-user-resource')) {
          return {
            status: 200,
            headers: {},
            data: {
              code: 0,
              data: {
                Response: {
                  Data: {
                    TotalCount: 2,
                    Accounts: [
                      {
                        ResourceId: 'res-1',
                        PackageCode: 'TCACA_code_007_nzdH5h4Nl0',
                        PackageName: '运营裂变包',
                        CycleCapacitySizePrecise: '100',
                        CycleCapacityRemainPrecise: '99.5',
                        CycleCapacityUsedPrecise: '0.5',
                        DeductionEndTime: Date.now() + 86400_000,
                        AccountAttributes: [{ Key: 'grantSource', Value: 'daily_checkin' }],
                      },
                      {
                        ResourceId: 'res-2',
                        PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
                        CycleCapacitySize: 500,
                        CycleCapacityRemain: 420,
                        CycleCapacityUsed: 80,
                        DeductionEndTime: Date.now() + 5 * 86400_000,
                      },
                    ],
                  },
                },
              },
            },
            rawText: '{}',
          };
        }
        return { status: 200, headers: {}, data: { code: 0, data: {} }, rawText: '{}' };
      },
      requestStream: async () => {
        throw new Error('not used');
      },
      requestWithExplicitProxy: async () => ({ status: 200, headers: {}, data: {}, rawText: '{}' }),
    } as any;

    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: fakeTransport,
    });
    try {
      const acc = (
        await app.inject({
          method: 'POST',
          url: '/api/channels/workbuddy-cn/accounts',
          payload: { name: 'wb-quota-test', credentials: { accessToken: 'tok-1', uid: 'u-1' } },
        })
      ).json().account;

      // 1. Quota probe parses both precise strings and integer CycleCapacity fields + TCACA_code_ paid flags
      const qRes = await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/activities/get_user_resource_summary/run',
        payload: { accountId: acc.id },
      });
      expect(qRes.statusCode).toBe(200);
      expect(qRes.json().result.success).toBe(true);
      expect(qRes.json().result.quotaUpdate.remain).toBe(519.5);
      expect(qRes.json().result.quotaUpdate.packages).toHaveLength(2);
      expect(qRes.json().result.quotaUpdate.packages[0].name).toContain('daily_checkin');
      expect(qRes.json().result.quotaUpdate.packages[1].isPaid).toBe(true);

      // GET /api/channels exposes totalRemainCredits
      const chRes = await app.inject({ method: 'GET', url: '/api/channels' });
      const wbCh = chRes.json().channels.find((c: any) => c.meta.id === 'workbuddy-cn');
      expect(wbCh.stats.totalRemainCredits).toBe(519.5);

      // 2. Sync models keeps only active official picker models, filters legacy/disabled/video models, prunes stale non-manual models, and preserves manual custom models
      await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/models',
        payload: {
          modelId: 'my-custom-model',
          upstreamId: 'my-custom-model',
          displayName: 'Custom Model',
          capabilities: { chat: true, manual: true },
        },
      });
      const syncRes = await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/models/sync',
        payload: { accountId: acc.id },
      });
      expect(syncRes.statusCode).toBe(200);
      const syncJson = syncRes.json();
      expect(syncJson.fetchedCount).toBe(2);
      expect(syncJson.prunedCount).toBeGreaterThan(0);
      const syncedModels = syncJson.models;
      const syncedIds = syncedModels.map((m: any) => m.modelId);
      expect(syncedIds).toContain('deepseek-v4.1-flash');
      expect(syncedIds).toContain('kimi-k3-1');
      expect(syncedIds).toContain('my-custom-model');
      expect(syncedIds).not.toContain('deepseek-v3-1');
      expect(syncedIds).not.toContain('wb-lite');
      expect(syncedIds).not.toContain('kling-video-v3');
      expect(syncedIds).not.toContain('glm-5.2');
      const ds = syncedModels.find((m: any) => m.modelId === 'deepseek-v4.1-flash');
      const kimi = syncedModels.find((m: any) => m.modelId === 'kimi-k3-1');
      expect(ds.capabilities.credits).toBe('x0.11');
      expect(ds.capabilities.maxInputTokens).toBe(1000000);
      expect(ds.capabilities.maxOutputTokens).toBe(128000);
      expect(ds.capabilities.description).toBe('低倍率主力模型');
      expect(kimi.capabilities.credits).toBe('x1.62');

      // 3. /v1/models exposes credits & context length
      const keys = (await app.inject({ method: 'GET', url: '/api/keys' })).json().keys;
      const v1Models = await app.inject({
        method: 'GET',
        url: '/v1/models?includeChannels=1',
        headers: { authorization: `Bearer ${keys[0].keyValue}` },
      });
      const kimiPublic = v1Models.json().data.find((m: any) => m.id === 'kimi-k3-1');
      expect(kimiPublic.credits).toBe('x1.62');
      expect(kimiPublic.max_input_tokens).toBe(1000000);

      // 4. Batch toggle & sync-all
      const toggleRes = await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/models/batch-toggle',
        payload: { enabled: false, modelIds: ['kimi-k3-1'] },
      });
      expect(toggleRes.statusCode).toBe(200);
      expect(toggleRes.json().affected).toBe(1);

      const syncAllRes = await app.inject({
        method: 'POST',
        url: '/api/models/sync-all',
        payload: {},
      });
      expect(syncAllRes.statusCode).toBe(200);
      expect(syncAllRes.json().totalFetched).toBeGreaterThanOrEqual(2);
    } finally {
      await app.close();
    }
  });

  it('supports read-only activity eligibility preview and adjustable model default reasoning_effort (including disabling thinking)', async () => {
    let capturedChatBody: Record<string, any> | null = null;
    const fakeTransport = {
      agentFactory: { evictAccount: () => {}, evictAll: () => {} },
      requestJson: async (_acc: any, req: any) => {
        if (req.url.includes('/billing/meter/checkin-activity-status')) {
          return {
            status: 200,
            headers: {},
            data: { code: 0, data: { active: true, today_checked_in: false, streak_days: 5, daily_credit: 100 } },
            rawText: '{}',
          };
        }
        if (req.url.includes('/v2/activity/growth/tasks')) {
          return {
            status: 200,
            headers: {},
            data: {
              code: 0,
              data: {
                tasks: [
                  { task_code: 't1', title: '可领任务', accept_status: 'claimable', reward_credit: 50 },
                  { task_code: 't2', title: '已领任务', accept_status: 'claimed', reward_credit: 30 },
                ],
              },
            },
            rawText: '{}',
          };
        }
        if (req.url.includes('/activity/growth/buddy/info')) {
          return { status: 200, headers: {}, data: { code: 0, data: { buddy: { instance_id: 99, name: '像素喵' } } }, rawText: '{}' };
        }
        if (req.url.includes('/activity/growth/buddy/travel/status')) {
          return {
            status: 200,
            headers: {},
            data: {
              code: 0,
              data: { state: 'traveling', location: { name: '古镇客栈' }, arrive_at: 2000, server_now: 1400 },
            },
            rawText: '{}',
          };
        }
        if (req.url.includes('/portal/activity/school/config')) {
          return { status: 200, headers: {}, data: { code: 0, data: { in_period: false, end_at: '2026-09-24' } }, rawText: '{}' };
        }
        if (req.url.includes('/portal/activity/school/tasks')) {
          return { status: 200, headers: {}, data: { code: 0, data: { in_period: false, tasks: [] } }, rawText: '{}' };
        }
        if (req.url.includes('/activity/growth/streak')) {
          return { status: 200, headers: {}, data: { code: 0, data: { streak: { days: 2, next_tier: '7d', next_tier_remaining: 5 }, makeup_cards: { balance: 0 }, redemption_status: {} } }, rawText: '{}' };
        }
        if (req.url.includes('/activity/growth/heatmap')) {
          return { status: 200, headers: {}, data: { code: 0, data: { cells: [] } }, rawText: '{}' };
        }
        if (req.url.includes('/activity/growth/lottery/summary')) {
          return { status: 200, headers: {}, data: { code: 0, data: { chances: 0 } }, rawText: '{}' };
        }
        return { status: 200, headers: {}, data: { code: 0, data: {} }, rawText: '{}' };
      },
      requestStream: async (_acc: any, req: any) => {
        capturedChatBody = req.body;
        async function* gen() {
          yield Buffer.from(
            'data: {"id":"1","choices":[{"delta":{"content":"2"}}]}\n\ndata: [DONE]\n\n',
            'utf-8'
          );
        }
        return { status: 200, headers: { 'content-type': 'text/event-stream' }, stream: gen() };
      },
      requestWithExplicitProxy: async () => ({ status: 200, headers: {}, data: {}, rawText: '{}' }),
    } as any;

    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: fakeTransport,
    });
    try {
      const acc = (
        await app.inject({
          method: 'POST',
          url: '/api/channels/workbuddy-cn/accounts',
          payload: { name: 'wb-preview-test', credentials: { accessToken: 'tok-1', uid: 'u-1' } },
        })
      ).json().account;

      // 1. Read-only previewActivities reports exact claimable / ineligible / completed states without mutating
      const prevRes = await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/activities/preview',
        payload: { accountId: acc.id },
      });
      expect(prevRes.statusCode).toBe(200);
      const pv = prevRes.json().previewsByAccount[acc.id];
      expect(pv.checkin.status).toBe('claimable');
      expect(pv.growth_tasks.status).toBe('claimable');
      expect(pv.cat_travel.status).toBe('ineligible');
      expect(pv.school_activity.status).toBe('ineligible');
      expect(pv.streak_manager.status).toBe('ineligible');

      // 2. Model-level reasoningEffort='none' disables thinking on WorkBuddy outbound when client omits reasoning_effort
      await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/models',
        payload: {
          modelId: 'deepseek-v4.1-flash',
          upstreamId: 'deepseek-v4.1-flash',
          displayName: 'DeepSeek V4.1 Flash',
          enabled: true,
          capabilities: { chat: true, reasoning: true, canDisableThinking: true, reasoningEffort: 'none' },
        },
      });
      const keys = (await app.inject({ method: 'GET', url: '/api/keys' })).json().keys;
      const chatRes1 = await app.inject({
        method: 'POST',
        url: '/workbuddy-cn/v1/chat/completions',
        headers: { authorization: `Bearer ${keys[0].keyValue}` },
        payload: { model: 'deepseek-v4.1-flash', stream: false, messages: [{ role: 'user', content: '1+1=?' }] },
      });
      expect(chatRes1.statusCode).toBe(200);
      expect(capturedChatBody?.reasoning_effort).toBe('none');

      // 3. Explicit client reasoning_effort='low' overrides model default
      const chatRes2 = await app.inject({
        method: 'POST',
        url: '/workbuddy-cn/v1/chat/completions',
        headers: { authorization: `Bearer ${keys[0].keyValue}` },
        payload: {
          model: 'deepseek-v4.1-flash',
          stream: false,
          reasoning_effort: 'low',
          messages: [{ role: 'user', content: '1+1=?' }],
        },
      });
      expect(chatRes2.statusCode).toBe(200);
      expect(capturedChatBody?.reasoning_effort).toBe('low');
    } finally {
      await app.close();
    }
  });
});
