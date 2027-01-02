import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { normalizeModelKey } from '../../src/db/repos/model-repo.js';
import { GlobalSmartRouter } from '../../src/core/router/global-smart-router.js';

function sseText(content: string) {
  return (async function* () {
    yield `data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`;
    yield `data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`;
    yield 'data: [DONE]\n\n';
  })();
}

describe('Cross-channel auto-failover, normalization & route sync', () => {
  it('normalizes vendor prefixes and date suffixes without conflating model tiers', () => {
    expect(normalizeModelKey('person-deepseek-v4-1-flash-261017')).toBe('deepseek-v4.1-flash');
    expect(normalizeModelKey('sn-deepseek-v4-1-flash-1017-p')).toBe('deepseek-v4.1-flash');
    expect(normalizeModelKey('deepseek-v4.1-flash-1214')).toBe('deepseek-v4.1-flash');
    expect(normalizeModelKey('deepseek-ai/DeepSeek-V4.1-Flash-1214')).toBe('deepseek-v4.1-flash');
    expect(normalizeModelKey('person-glm-5-3-261111')).toBe('glm-5.3');
    expect(normalizeModelKey('person-glm-5-3-flash-261111')).toBe('glm-5.3-flash');
    expect(normalizeModelKey('sn-glm-5-4-p')).toBe('glm-5.4');
    expect(normalizeModelKey('person-glm-5-4')).toBe('glm-5.4');
    expect(normalizeModelKey('moonshotai/Kimi-K3.1-Pro')).toBe('kimi-k3.1-pro');
    expect(normalizeModelKey('person-kimi-k3-1-pro-261111')).toBe('kimi-k3.1-pro');
    expect(normalizeModelKey('sn-kimi-k3-1-pro-p')).toBe('kimi-k3.1-pro');
    expect(normalizeModelKey('ZhipuAI/GLM-5.2')).toBe('glm-5.2');
    expect(normalizeModelKey('DeepSeek-V4-Pro-Official')).toBe('deepseek-v4-pro');
    expect(normalizeModelKey('glm-5.3')).not.toBe(normalizeModelKey('glm-5.3-flash'));
    expect(normalizeModelKey('glm-5.3')).not.toBe(normalizeModelKey('glm-5.4'));
  });

  it('fails over across channels when workbuddy-cn returns session_revoked or risk_blocked instead of aborting', async () => {
    const hits: string[] = [];
    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: {
        async requestStream(acc: any) {
          hits.push(acc.channelId);
          if (acc.channelId === 'workbuddy-cn') {
            return {
              status: 403,
              headers: {},
              rawErrorText: JSON.stringify({ code: 11140, msg: '检测到异常行为' }),
            };
          }
          return { status: 200, headers: {}, stream: sseText('FROM_INTL_OK') };
        },
        async requestJson(acc: any) {
          hits.push(acc.channelId);
          if (acc.channelId === 'workbuddy-cn') {
            return { status: 403, headers: {}, data: { code: 11140, msg: '检测到异常行为' }, rawText: '{"code":11140}' };
          }
          return {
            status: 200,
            headers: {},
            data: { id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'FROM_INTL_OK' }, finish_reason: 'stop' }] },
            rawText: '{}',
          };
        },
      },
    });
    try {
      await app.inject({ method: 'PATCH', url: '/api/settings', payload: { requireApiKey: false } });
      await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/accounts', payload: { name: 'wb-cn', credentials: { accessToken: 'tok-cn', uid: 'u1' } } });
      await app.inject({ method: 'POST', url: '/api/channels/workbuddy-intl/accounts', payload: { name: 'wb-intl', credentials: { accessToken: 'tok-intl', uid: 'u2' } } });
      await app.inject({
        method: 'POST',
        url: '/api/global-router/routes',
        payload: {
          unifiedModel: 'test-risk-failover',
          strategy: 'channel-then-expiry',
          targets: [
            { channelId: 'workbuddy-cn', upstreamModel: 'deepseek-v4.1-flash', priority: 1, enabled: true },
            { channelId: 'workbuddy-intl', upstreamModel: 'deepseek-v4.1-flash', priority: 2, enabled: true },
          ],
        },
      });

      const res1 = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: { model: 'test-risk-failover', stream: false, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(res1.statusCode, res1.body).toBe(200);
      expect(res1.headers['x-cph-channel']).toBe('workbuddy-intl');
      expect(hits).toEqual(['workbuddy-cn', 'workbuddy-intl']);

      // Subsequent request while workbuddy-cn is in chatPauseMs() must skip workbuddy-cn directly without touching it
      hits.length = 0;
      const res2 = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: { model: 'test-risk-failover', stream: false, messages: [{ role: 'user', content: 'hi again' }] },
      });
      expect(res2.statusCode, res2.body).toBe(200);
      expect(res2.headers['x-cph-channel']).toBe('workbuddy-intl');
      expect(hits).toEqual(['workbuddy-intl']);
    } finally {
      await app.close();
    }
  });

  it('auto-falls back to healthy cross-channel siblings when configured single-channel route fails, and respects toggle', async () => {
    const hits: string[] = [];
    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: {
        async requestStream(acc: any) {
          hits.push(acc.channelId);
          if (acc.channelId === 'workbuddy-cn') {
            return { status: 429, headers: {}, rawErrorText: '{"code":6004,"msg":"usage exceeds frequency limit"}' };
          }
          return { status: 200, headers: {}, stream: sseText('AUTO_FALLBACK_OK') };
        },
        async requestJson(acc: any) {
          hits.push(acc.channelId);
          if (acc.channelId === 'workbuddy-cn') {
            return { status: 429, headers: {}, data: { code: 6004 }, rawText: '{"code":6004}' };
          }
          return {
            status: 200,
            headers: {},
            data: { id: 'c2', choices: [{ index: 0, message: { role: 'assistant', content: 'AUTO_FALLBACK_OK' }, finish_reason: 'stop' }] },
            rawText: '{}',
          };
        },
      },
    });
    try {
      await app.inject({ method: 'PATCH', url: '/api/settings', payload: { requireApiKey: false, autoCrossChannelFallback: true } });
      await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/accounts', payload: { name: 'wb-cn', credentials: { accessToken: 'tok-cn', uid: 'u1' } } });
      await app.inject({ method: 'POST', url: '/api/channels/workbuddy-intl/accounts', payload: { name: 'wb-intl', credentials: { accessToken: 'tok-intl', uid: 'u2' } } });
      // Configure route with ONLY workbuddy-cn for glm-5.3-flash (missing workbuddy-intl!)
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/global-router/routes',
        payload: {
          unifiedModel: 'glm-5.3-flash',
          strategy: 'channel-then-expiry',
          targets: [
            { channelId: 'workbuddy-cn', upstreamModel: 'glm-5.3-flash', priority: 1, enabled: true },
          ],
        },
      });
      expect(createRes.statusCode, createRes.body).toBe(200);

      const resOn = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: { model: 'glm-5.3-flash', stream: false, messages: [{ role: 'user', content: 'ping' }] },
      });
      expect(resOn.statusCode, resOn.body).toBe(200);
      expect(resOn.headers['x-cph-channel']).toBe('workbuddy-intl');
      expect(resOn.headers['x-cph-auto-fallback']).toBe('1');
      expect(hits).toEqual(['workbuddy-cn', 'workbuddy-intl']);

      // When disabled, workbuddy-cn (in cooldown) must NOT cross over to unconfigured workbuddy-intl
      await app.inject({ method: 'PATCH', url: '/api/settings', payload: { autoCrossChannelFallback: false } });
      hits.length = 0;
      const resOff = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: { model: 'glm-5.3-flash', stream: false, messages: [{ role: 'user', content: 'ping2' }] },
      });
      expect(resOff.statusCode).toBe(429);
      expect(hits).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('sync-cross-channel fixes mismatched model IDs and appends healthy cross-channel targets', async () => {
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
      await app.inject({ method: 'POST', url: '/api/channels/workbuddy-cn/accounts', payload: { name: 'wb-cn', remainCredits: 500, credentials: { accessToken: 't1', uid: 'u1' } } });
      await app.inject({ method: 'POST', url: '/api/channels/workbuddy-intl/accounts', payload: { name: 'wb-intl', remainCredits: 300, credentials: { accessToken: 't2', uid: 'u2' } } });
      await app.inject({ method: 'POST', url: '/api/channels/raccoon/accounts', payload: { name: 'rc-1', remainCredits: 1000, credentials: { accessToken: 't3', refreshToken: 'r3' } } });
      await app.inject({ method: 'POST', url: '/api/channels/raccoon/models', payload: { modelId: 'sn-glm-5-3-flash', upstreamId: 'sn-glm-5-3-flash', displayName: 'GLM-5.3-Flash', enabled: true } });

      // Seed a single-channel glm-5.3-flash route pointing only to workbuddy-cn
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/global-router/routes',
        payload: {
          unifiedModel: 'glm-5.3-flash',
          strategy: 'smart-health',
          targets: [{ channelId: 'workbuddy-cn', upstreamModel: 'glm-5.3-flash', priority: 1, enabled: true }],
        },
      });
      expect(createRes.statusCode, createRes.body).toBe(200);
      const routeId = createRes.json().route.id;

      const syncRes = await app.inject({
        method: 'POST',
        url: '/api/global-router/sync-cross-channel',
        payload: { apply: true, routeId },
      });
      expect(syncRes.statusCode, syncRes.body).toBe(200);
      const data = syncRes.json();
      expect(data.appliedCount).toBe(1);
      const addedIds = data.items[0].addedChannels.map((c: any) => c.channelId);
      expect(addedIds).toContain('workbuddy-intl');
      expect(addedIds).toContain('raccoon');
    } finally {
      await app.close();
    }
  });

  it('detaches smart-health sticky session when sticky account becomes severely slow vs clean sibling', async () => {
    const accounts = [
      { id: 'acc-slow', channelId: 'raccoon', name: 'slow', enabled: true, maxConcurrency: 2, remainCredits: 500, priority: 1, weight: 10 },
      { id: 'acc-fast', channelId: 'workbuddy-cn', name: 'fast', enabled: true, maxConcurrency: 2, remainCredits: 500, priority: 2, weight: 10 },
    ];
    const route = {
      id: 'r-smart',
      unifiedModel: 'glm-5.4',
      strategy: 'smart-health',
      enabled: true,
      stickyTtlSec: 600,
      queueTimeoutMs: 0,
      targets: [
        { channelId: 'raccoon', upstreamModel: 'sn-glm-5-4', priority: 1, enabled: true },
        { channelId: 'workbuddy-cn', upstreamModel: 'glm-5.4', priority: 2, enabled: true },
      ],
    };
    const router = new GlobalSmartRouter({
      findRoute: () => route,
      listChannelAccounts: (cid: string) => accounts.filter((a) => a.channelId === cid),
    });

    const l1 = await router.acquireRouteLease('glm-5.4', { sessionKey: 'sess-1' });
    expect(l1.account.id).toBe('acc-slow');
    router.releaseLease(l1, { success: true, latencyMs: 22000, ttftMs: 18000 });
    router.recordAccountHealth('acc-fast', { success: true, latencyMs: 2000, ttftMs: 1500 });

    const l2 = await router.acquireRouteLease('glm-5.4', { sessionKey: 'sess-1' });
    expect(l2.account.id).toBe('acc-fast');
    expect(l2.stickyHit).toBe(false);
    router.releaseLease(l2, { success: true, latencyMs: 1800, ttftMs: 1200 });
  });

  it('uses desktop identity headers on phanthy-work when desktopInferenceToken is present and classifies trae U002 as risk_blocked', async () => {
    const { createPhanthyWorkChannel } = await import('../../src/channels/phanthy-work/index.js');
    const { ensurePhanthyDesktopIdentity, getPhanthyDesktopUserAgent } = await import('../../src/channels/phanthy-work/crypto.js');
    const { createTraeChannel } = await import('../../src/channels/trae/index.js');
    const { classifyQuarantineReason } = await import('../../src/core/scheduler/account-quarantine.js');

    const { identity, credentials } = ensurePhanthyDesktopIdentity({});
    const hdr = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT' })).toString('base64url');
    const pay = Buffer.from(JSON.stringify({ proof_version: 2, inference_public_key: identity.inferencePublicKey, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    const desktopTok = `${hdr}.${pay}.sig`;
    const pwPod = createPhanthyWorkChannel({} as any);
    const prep = pwPod.prepareChatRequest(
      { id: 'pw-1', credentials: { ...credentials, accessToken: 'at-1', desktopInferenceToken: desktopTok } },
      { upstreamModel: 'deepseek-v4.1-flash-1017', stream: true, body: { messages: [{ role: 'user', content: 'hi' }] } },
    );
    expect(prep.headers['User-Agent']).toBe(getPhanthyDesktopUserAgent());
    expect(prep.headers['User-Agent']).not.toContain('launcher');
    expect(prep.headers['X-Phanthy-Client-Source']).toBe('desktop');
    expect(prep.headers['x-phanthy-client']).toBe('desktop');
    expect(prep.headers['x-phanthy-cli-device']).toBeUndefined();
    expect(prep.headers['x-phanthy-desktop-session']).toBe(desktopTok);
    expect(pwPod.classifyUpstreamError(402, { error: { code: 'missing_or_expired_plan', message: '免费用户不支持使用 CLI' } })).toBe('token_expired');

    const traePod = createTraeChannel({} as any);
    expect(traePod.classifyUpstreamError(403, { code: 4011, message: 'access_rejected [U002]' })).toBe('risk_blocked');
    expect(classifyQuarantineReason({ statusCode: 403, errKind: 'risk_blocked', message: '{"code":4011,"message":"access_rejected [U002]"}' })).toBe('risk_blocked');
  });
});
