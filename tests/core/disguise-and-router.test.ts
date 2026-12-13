import { describe, it, expect } from 'vitest';
import {
  ensureAccountFingerprint,
  generateTraceIds,
} from '../../src/core/disguise/fingerprint-store.js';
import { sanitizeToolHistory } from '../../src/core/disguise/history-sanitizer.js';
import { GlobalSmartRouter } from '../../src/core/router/global-smart-router.js';
import { SingleFlightRefreshMutex } from '../../src/core/router/single-flight-refresh.js';

describe('Task 3: Client Disguise, Single-Flight Refresh & Global Smart Router', () => {
  it('generates persistent distinct device fingerprints per account and valid W3C/B3 trace headers', () => {
    const acc1: any = { id: 'raccoon-1', channelId: 'raccoon', fingerprint: {} };
    const acc2: any = { id: 'raccoon-2', channelId: 'raccoon', fingerprint: {} };
    const fp1 = ensureAccountFingerprint(acc1);
    const fp2 = ensureAccountFingerprint(acc2);
    expect(fp1.deviceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fp1.deviceMid).toMatch(/^[0-9a-f-]{36}$/);
    expect(fp1.deviceId).not.toBe(fp2.deviceId);
    expect(ensureAccountFingerprint(acc1).deviceId).toBe(fp1.deviceId);

    const trace = generateTraceIds();
    expect(trace.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(trace.b3).toBe(`${trace.traceId}-${trace.spanId}-1`);
  });

  it('drops orphan tool results and pairs tool_calls in history', () => {
    const dirty = [
      { role: 'user', content: 'hi' },
      { role: 'tool', tool_call_id: 'orphan-1', content: 'bad' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'ls', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'tc-1', content: 'ok' },
    ];
    const { messages, repairedCount } = sanitizeToolHistory(dirty);
    expect(repairedCount).toBe(1);
    expect(messages).toHaveLength(3);
  });

  it('deduplicates concurrent token refreshes per account via SingleFlightRefreshMutex', async () => {
    const mutex = new SingleFlightRefreshMutex();
    let executions = 0;
    const refreshFn = async () => {
      executions++;
      await new Promise((r) => setTimeout(r, 30));
      return { accessToken: `fresh-${executions}` };
    };
    const [r1, r2, r3] = await Promise.all([
      mutex.runExclusive('wb-1', refreshFn),
      mutex.runExclusive('wb-1', refreshFn),
      mutex.runExclusive('wb-1', refreshFn),
    ]);
    expect(executions).toBe(1);
    expect(r1.accessToken).toBe('fresh-1');
    expect(r2.accessToken).toBe('fresh-1');
    expect(r3.accessToken).toBe('fresh-1');
  });

  it('routes unified model across channels by priority, picks FEFO earliest-expiring credit, locks sticky session, and overflows concurrency', async () => {
    const now = Date.now();
    const accountsByChannel: Record<string, any[]> = {
      raccoon: [
        {
          id: 'raccoon-slow-expire',
          channelId: 'raccoon',
          enabled: true,
          maxConcurrency: 1,
          priority: 100,
          remainCredits: 500,
          nearestExpiryAt: now + 7 * 86400_000,
        },
        {
          id: 'raccoon-fast-expire',
          channelId: 'raccoon',
          enabled: true,
          maxConcurrency: 1,
          priority: 100,
          remainCredits: 100,
          nearestExpiryAt: now + 2 * 3600_000,
        },
      ],
      'workbuddy-cn': [
        {
          id: 'wb-cn-1',
          channelId: 'workbuddy-cn',
          enabled: true,
          maxConcurrency: 2,
          priority: 100,
          remainCredits: 300,
          nearestExpiryAt: now + 24 * 3600_000,
        },
      ],
    };

    const router = new GlobalSmartRouter({
      findRoute: (model) =>
        ['deepseek-v4.1-flash', 'deepseek-flash'].includes(model.toLowerCase())
          ? {
              id: 'gr-1',
              unifiedModel: 'deepseek-v4.1-flash',
              displayName: 'DeepSeek V4.1 Flash',
              aliases: ['deepseek-flash'],
              strategy: 'channel-then-expiry',
              stickyTtlSec: 1800,
              queueTimeoutMs: 500,
              enabled: true,
              targets: [
                { channelId: 'raccoon', upstreamModel: 'sn-deepseek-v4-1-flash-1017', priority: 1, enabled: true },
                { channelId: 'workbuddy-cn', upstreamModel: 'deepseek-v4.1-flash', priority: 2, enabled: true },
              ],
              createdAt: now,
              updatedAt: now,
            }
          : null,
      listChannelAccounts: (cid) => accountsByChannel[cid] || [],
    });

    // 1. First request -> priority 1 channel (raccoon) + earliest expiring account (2h)
    const lease1 = await router.acquireRouteLease('deepseek-v4.1-flash', { sessionKey: 'sess-A' });
    expect(lease1.channelId).toBe('raccoon');
    expect(lease1.upstreamModel).toBe('sn-deepseek-v4-1-flash-1017');
    expect(lease1.account.id).toBe('raccoon-fast-expire');

    // 2. Concurrent second request -> raccoon-fast-expire is at maxConcurrency=1, overflows to raccoon-slow-expire
    const lease2 = await router.acquireRouteLease('deepseek-flash', { sessionKey: 'sess-B' });
    expect(lease2.channelId).toBe('raccoon');
    expect(lease2.account.id).toBe('raccoon-slow-expire');

    // 3. Concurrent third request -> both raccoon accounts busy, overflows to priority 2 channel workbuddy-cn
    const lease3 = await router.acquireRouteLease('deepseek-v4.1-flash', { sessionKey: 'sess-C' });
    expect(lease3.channelId).toBe('workbuddy-cn');
    expect(lease3.upstreamModel).toBe('deepseek-v4.1-flash');
    expect(lease3.account.id).toBe('wb-cn-1');

    router.releaseLease(lease1);
    router.releaseLease(lease2);
    router.releaseLease(lease3);

    // 4. Sticky session verification: sess-B stays locked on raccoon-slow-expire even though raccoon-fast-expire is now idle
    const stickyB = await router.acquireRouteLease('deepseek-v4.1-flash', { sessionKey: 'sess-B' });
    expect(stickyB.account.id).toBe('raccoon-slow-expire');
    router.releaseLease(stickyB);
  });
});
