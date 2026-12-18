import { describe, it, expect, vi } from 'vitest';
import { buildApp } from '../../src/app.js';

// Keep the TCP preflight offline, just like the mocked transport below.
vi.mock('../../src/core/egress/account-transport.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/core/egress/account-transport.js')>(),
  tcpPingHost: vi.fn(async () => ({ ok: true, latencyMs: 1 })),
}));

describe('Milestone 4: Full Account Edit/Batch/Rotate-FP, Proxy Online Edit & Failure Persistence, Route Weight & Model Rename', () => {
  it('supports explicit credential field clearing, fingerprint rotation, batch account ops, online proxy edit & probe failure persistence, and non-duplicating model rename', async () => {
    let shouldFailProbe = false;
    const mockTransport: any = {
      agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      requestWithExplicitProxy: vi.fn(async () => {
        if (shouldFailProbe) {
          throw new Error('SOCKS5 connection refused');
        }
        return {
          status: 200,
          data: {
            success: true,
            ip: '203.0.113.88',
            country: 'HK',
            city: 'Hong Kong',
            connection: { asn: 45102, isp: 'Alibaba' },
          },
        };
      }),
    };

    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: mockTransport,
    });

    try {
      // 1. Proxy creation, GeoIP probe success, online PATCH edit, and probe failure persistence (clears stale exitIp!)
      const pxCreate = await app.inject({
        method: 'POST',
        url: '/api/proxies',
        payload: { label: 'HK-Node-1', groupTag: 'HK-ISP', url: 'socks5h://u1:p1@1.2.3.4:1080' },
      });
      expect(pxCreate.statusCode).toBe(200);
      const pxId = pxCreate.json().proxy.id;
      expect(pxCreate.json().proxy.groupTag).toBe('HK-ISP');
      expect(pxCreate.json().proxy.hasAuth).toBe(true);

      const probeOk = await app.inject({ method: 'POST', url: `/api/proxies/${pxId}/test`, payload: {} });
      expect(probeOk.statusCode).toBe(200);
      expect(probeOk.json().exitIp).toBe('203.0.113.88');
      expect(probeOk.json().exitRegion).toContain('HK');

      // Online edit proxy host/port without losing proxyId
      const pxPatch = await app.inject({
        method: 'PATCH',
        url: `/api/proxies/${pxId}`,
        payload: { label: 'HK-Node-1-Updated', host: '5.6.7.8', port: 2080, groupTag: 'HK-V2' },
      });
      expect(pxPatch.statusCode).toBe(200);
      expect(pxPatch.json().proxy.host).toBe('5.6.7.8');
      expect(pxPatch.json().proxy.port).toBe(2080);
      expect(pxPatch.json().proxy.groupTag).toBe('HK-V2');

      // Failed probe must persist probeOk=false and clear stale exitIp!
      shouldFailProbe = true;
      const probeFail = await app.inject({ method: 'POST', url: `/api/proxies/${pxId}/test`, payload: {} });
      expect(probeFail.statusCode).toBe(502);
      const pxList = await app.inject({ method: 'GET', url: '/api/proxies' });
      const pxAfterFail = pxList.json().proxies.find((p: any) => p.id === pxId);
      expect(pxAfterFail.probeOk).toBe(false);
      expect(pxAfterFail.exitIp).toBeNull();
      expect(pxAfterFail.lastError).toContain('SOCKS5 connection refused');

      // 2. Account explicit credential clearing, fingerprint rotation, and batch ops
      const accCreate = await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/accounts',
        payload: {
          name: 'WB-Edit-Test',
          proxyMode: 'bound',
          proxyId: pxId,
          priority: 50,
          credentials: { accessToken: 'tok-1', refreshToken: 'ref-1', enterpriseId: 'ent-99' },
        },
      });
      const acc = accCreate.json().account;
      expect(acc.credentialsSummary.enterpriseId).toBe('ent-99');

      // Explicitly clear enterpriseId
      const accPatch = await app.inject({
        method: 'PATCH',
        url: `/api/channels/workbuddy-cn/accounts/${acc.id}`,
        payload: {
          priority: 10,
          credentials: { enterpriseId: '' },
          clearCredentialKeys: ['enterpriseId'],
        },
      });
      expect(accPatch.statusCode).toBe(200);
      expect(accPatch.json().account.priority).toBe(10);
      expect(accPatch.json().account.credentialsSummary.enterpriseId).toBeUndefined();

      // Rotate fingerprint
      const oldMid = acc.fingerprint.deviceMid;
      const rotRes = await app.inject({
        method: 'POST',
        url: `/api/channels/workbuddy-cn/accounts/${acc.id}/rotate-fingerprint`,
        payload: {},
      });
      expect(rotRes.statusCode).toBe(200);
      expect(rotRes.json().account.fingerprint.deviceMid).not.toBe(oldMid);

      // Batch disable
      const batchRes = await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/accounts/batch',
        payload: { accountIds: [acc.id], action: 'disable' },
      });
      expect(batchRes.json().affected).toBe(1);

      // 3. Model rename with originalModelId must replace old row and preserve capabilities!
      await app.inject({
        method: 'POST',
        url: '/api/channels/modelscope-cn/models',
        payload: {
          originalModelId: 'Qwen/Qwen-Image',
          modelId: 'Qwen/Qwen-Image-Pro',
          upstreamId: 'Qwen/Qwen-Image',
          displayName: 'Qwen Image Pro',
          enabled: true,
        },
      });
      const modsRes = await app.inject({ method: 'GET', url: '/api/channels/modelscope-cn/models' });
      const mods = modsRes.json().models;
      expect(mods.some((m: any) => m.modelId === 'Qwen/Qwen-Image')).toBe(false);
      const renamed = mods.find((m: any) => m.modelId === 'Qwen/Qwen-Image-Pro');
      expect(renamed).toBeDefined();
      expect(renamed.capabilities.image).toBe(true); // preserved!
    } finally {
      await app.close();
    }
  });
});
