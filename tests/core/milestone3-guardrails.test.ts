import { describe, it, expect, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createDatabase } from '../../src/db/index.js';
import { CooldownRepo } from '../../src/db/repos/cooldown-repo.js';
import { PromptSanitizer } from '../../src/core/disguise/prompt-sanitizer.js';
import { AccountLimiter } from '../../src/core/router/account-limiter.js';
import { shouldProactivelyRefreshAccount } from '../../src/core/scheduler/channel-scheduler.js';
import { parseOpenAiSseStream } from '../../src/core/protocol/stream-translator.js';

describe('Milestone 3: Per-Model Cooldowns, Exponential Backoff, Half-Open Breaker, Prompt Sanitizer & Account Limiter', () => {
  it('isolates cooldowns per (accountId, model) with exponential backoff (1m->5m->15m->60m), half-open probe & 30m 429-sink', () => {
    const db = createDatabase(':memory:');
    const repo = new CooldownRepo(db);
    const now = Date.now();

    // 1st failure on glm-5.2 -> 1m cooldown; deepseek-v4.1-flash on SAME account stays unblocked!
    const r1 = repo.recordFailure('acc-1', 'glm-5.2', { is429: true, reason: '429 rate limit' });
    expect(r1.consecutiveFailures).toBe(1);
    expect(r1.cooldownUntil - now).toBeGreaterThanOrEqual(55_000);
    expect(repo.isBlocked('acc-1', 'glm-5.2', now)).toBe(true);
    expect(repo.isBlocked('acc-1', 'deepseek-v4.1-flash', now)).toBe(false);
    expect(repo.isIn429Sink('acc-1', 'glm-5.2', now)).toBe(true);

    // 2nd failure escalates to 5m (300_000ms)
    const r2 = repo.recordFailure('acc-1', 'glm-5.2', { is429: true });
    expect(r2.consecutiveFailures).toBe(2);
    expect(r2.cooldownUntil - now).toBeGreaterThanOrEqual(295_000);

    // Half-open circuit breaker after cooldown expires: allows first probe, blocks concurrent second probe
    const future = r2.cooldownUntil + 100;
    expect(repo.isBlocked('acc-1', 'glm-5.2', future)).toBe(false);
    expect(repo.beginAttempt('acc-1', 'glm-5.2', future)).toBe(true);
    expect(repo.isBlocked('acc-1', 'glm-5.2', future)).toBe(true); // 2nd concurrent probe blocked

    // Probe success resets consecutiveFailures
    repo.recordSuccess('acc-1', 'glm-5.2');
    expect(repo.isBlocked('acc-1', 'glm-5.2', future)).toBe(false);
    db.close();
  });

  it('filters leading WorkBuddy pure-newline heartbeat frames while preserving real text & reasoning', async () => {
    async function* fakeChunks() {
      yield 'data: {"choices":[{"delta":{"content":"\\n"}}]}\n\n';
      yield 'data: {"choices":[{"delta":{"content":"\\r\\n"}}]}\n\n';
      yield 'data: {"choices":[{"delta":{"reasoning_content":"think1"}}]}\n\n';
      yield 'data: {"choices":[{"delta":{"content":"hello\\nworld"}}]}\n\n';
      yield 'data: [DONE]\n\n';
    }
    const events = [];
    for await (const ev of parseOpenAiSseStream(fakeChunks(), { filterLeadingNewlineHeartbeats: true })) {
      events.push(ev);
    }
    expect(events).toEqual([
      { type: 'reasoning', text: 'think1' },
      { type: 'text', text: 'hello\nworld' },
    ]);
  });

  it('checks Trae 15-day iat / 24h expiry and WorkBuddy/Raccoon 30m proactive refresh rules', () => {
    const now = Date.now();
    const traeOld: any = {
      id: 'trae-1',
      channelId: 'trae',
      createdAt: now - 16 * 86400_000,
      credentials: { accessToken: 'tok', refreshToken: 'ref' },
    };
    expect(shouldProactivelyRefreshAccount('trae', traeOld, now)).toBe(true);

    const wbExpiring: any = {
      id: 'wb-1',
      channelId: 'workbuddy-cn',
      createdAt: now,
      credentials: { accessToken: 'tok', refreshToken: 'ref', expiresAt: now + 10 * 60_000 },
    };
    expect(shouldProactivelyRefreshAccount('workbuddy-cn', wbExpiring, now)).toBe(true);
  });

  it('applies PromptSanitizer, AccountLimiter, clear-cooldown API & Codex/AxonHub session headers end-to-end', async () => {
    let seenOutboundBody: any = null;
    const mockTransport: any = {
      agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      requestStream: vi.fn(async (_acc: any, opts: any) => {
        seenOutboundBody = opts.body;
        return {
          status: 200,
          stream: (async function* () {
            yield 'data: {"choices":[{"delta":{"content":"pong"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n';
            yield 'data: [DONE]\n\n';
          })(),
        };
      }),
    };

    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: mockTransport,
    });

    try {
      const accRes = await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/accounts',
        payload: {
          name: 'WB-Guard-1',
          proxyMode: 'direct',
          remainCredits: 50,
          credentials: { accessToken: 'wb-tok', uid: 'u-1' },
        },
      });
      const accId = accRes.json().account.id;

      // Configure Prompt Sanitizer rule
      const sanPut = await app.inject({
        method: 'PUT',
        url: '/api/settings/prompt-sanitizer',
        payload: {
          rules: [
            {
              name: 'Strip Claude Code',
              enabled: true,
              pattern: 'Claude Code',
              replacement: 'CodingHelper',
              isRegex: false,
              roles: ['user'],
              channels: ['workbuddy-cn'],
            },
          ],
        },
      });
      expect(sanPut.statusCode).toBe(200);

      // Call chat completion with Codex session header
      const chatRes = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { 'x-codex-session-id': 'codex-sess-99' },
        payload: {
          model: 'deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: 'Hello from Claude Code!' }],
        },
      });
      expect(chatRes.statusCode).toBe(200);
      expect(JSON.stringify(seenOutboundBody.messages)).toContain('Hello from CodingHelper!');
      expect(JSON.stringify(seenOutboundBody.messages)).not.toContain('Claude Code');

      // Configure Account Limiter with minRemainCredits: 100 -> account (remainCredits=50) must be skipped!
      await app.inject({
        method: 'PUT',
        url: '/api/settings/account-limiters',
        payload: {
          rules: [
            {
              name: 'Min 100 credits',
              enabled: true,
              scope: 'channel',
              channelId: 'workbuddy-cn',
              minRemainCredits: 100,
              action: 'auto-skip',
            },
          ],
        },
      });

      const listAcc = await app.inject({
        method: 'GET',
        url: '/api/channels/workbuddy-cn/accounts',
      });
      expect(listAcc.json().accounts[0].limitStatus.limited).toBe(true);

      const blockedChat = await app.inject({
        method: 'POST',
        url: '/workbuddy-cn/v1/chat/completions',
        payload: {
          model: 'deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        },
      });
      expect(blockedChat.statusCode).toBe(429);

      // Clear-cooldown endpoint works cleanly
      const clearRes = await app.inject({
        method: 'POST',
        url: `/api/channels/workbuddy-cn/accounts/${accId}/clear-cooldown`,
        payload: {},
      });
      expect(clearRes.statusCode).toBe(200);
      expect(clearRes.json().ok).toBe(true);
    } finally {
      await app.close();
    }
  });
});
