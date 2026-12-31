import { describe, it, expect, vi } from 'vitest';
import { CHANNEL_IDS } from '../../src/types/channel.js';
import { createChannelRegistry } from '../../src/channels/registry.js';
import {
  parseMuseAuthInput,
  rewriteMuseResponsesBody,
  quotaUpdateFromMuseMint,
  createMuseChannel,
} from '../../src/channels/muse/index.js';
import {
  createMuseAiChannel,
  parseMuseAiAuthInput,
} from '../../src/channels/muse-ai/index.js';
import { createRaccoonChannel, getRaccoonDesktopUa } from '../../src/channels/raccoon/index.js';
import { createWorkBuddyIntlChannel } from '../../src/channels/workbuddy-intl/index.js';
import { shouldProactivelyRefreshAccount } from '../../src/core/scheduler/channel-scheduler.js';
import { evaluateAccountRenewal } from '../../src/db/repos/account-repo.js';
import { buildApp } from '../../src/app.js';

const CORE_CHANNELS = [
  'workbuddy-cn',
  'workbuddy-intl',
  'zcode-cn',
  'zcode-intl',
  'raccoon',
  'trae',
  'modelscope-cn',
  'qoder-cn',
  'qoder-intl',
  'doubao',
  'doubao-work',
  'aws-quick',
  'phanthy-work',
  'codex',
  'muse',
  'muse-ai',
  'custom-api',
];

describe('Slim 17-Channel Core, Muse / Muse.ai Usability & Rolling Token Renewal (v1.34.0)', () => {
  it('registers exactly the 17 active core channels with valid meta/loginModes/defaultModels', () => {
    const registry = createChannelRegistry({ requestJson: vi.fn() } as any);
    expect(CHANNEL_IDS).toEqual(CORE_CHANNELS);
    expect(CHANNEL_IDS.length).toBe(17);
    for (const cid of CORE_CHANNELS) {
      const pod = (registry as any)[cid];
      expect(pod).toBeTruthy();
      expect(pod.meta.id).toBe(cid);
      expect(Array.isArray(pod.meta.defaultModels)).toBe(true);
      expect(Array.isArray(pod.meta.loginModes) && pod.meta.loginModes.length).toBeGreaterThan(0);
    }
  });

  it('Muse Code: parses auth.json/LLM|/dca:, preserves native Responses, wraps refreshCredentials as { credentials }, and persists updatedCredentials on get_balance', async () => {
    const p1 = parseMuseAuthInput(JSON.stringify({
      providers: { meta: { access_token: 'dca:tok123', api_key: 'LLM|987654|secret', user_email: 'dev@meta.test' } },
    }));
    expect(p1.hasCredential).toBe(true);
    expect(p1.credentials.accessToken).toBe('dca:tok123');
    expect(p1.credentials.apiKey).toBe('LLM|987654|secret');
    expect(p1.credentials.uid).toBe('987654');

    const rewritten = rewriteMuseResponsesBody({
      tool_choice: 'required',
      tools: [
        { type: 'custom', name: 'apply_patch', description: 'patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: "a"' } },
        { type: 'local_shell' },
        { type: 'web_search', external_web_access: true },
      ],
      input: [
        { type: 'reasoning', id: 'rs_drop', summary: [] },
        { type: 'reasoning', id: 'rs_keep', encrypted_content: 'enc123', content: null },
        { type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: 'diff' },
      ],
    }, 'muse-wonder-1.0-contributor');
    expect(rewritten.tool_choice).toBe('auto');
    expect(rewritten.tools).toHaveLength(2);
    expect(rewritten.tools[0].type).toBe('function');
    expect(rewritten.tools[1].external_web_access).toBeUndefined();
    expect(rewritten.input).toHaveLength(2);
    expect(rewritten.input[0].id).toBe('rs_keep');
    expect('content' in rewritten.input[0]).toBe(false);
    expect(rewritten.input[1].type).toBe('function_call');
    expect(rewritten.include).toContain('reasoning.encrypted_content');

    const pod = createMuseChannel({
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        if (opts.url.endsWith('/muse-code/key')) {
          return {
            status: 200,
            data: {
              api_key: 'LLM|111|fresh',
              subs_tier_name: 'Meta One Pro',
              is_subs_active: true,
              subs_usage: {
                window: { used_percent: 25, window_duration_mins: 300, resets_at: Math.floor(Date.now() / 1000) + 3600 },
                weekly: { used_percent: 40, resets_at: Math.floor(Date.now() / 1000) + 86400 },
              },
            },
          };
        }
        return { status: 200, data: { data: [] } };
      }),
    } as any);

    const nativePrep = await pod.prepareChatRequest({ id: 'test', credentials: { apiKey: 'LLM|111|abc' } } as any, {
      protocol: 'responses', rawProtocol: 'responses', model: 'muse-spark-1.3',
      rawBody: { input: [{ type: 'message', role: 'user', content: 'native input' }] }, body: { messages: [] }, stream: false,
    });
    expect(nativePrep.url).toMatch(/\/responses$/);
    expect(nativePrep.body).toMatchObject({ stream: false });

    const prep = await pod.prepareChatRequest(
      { id: 'acc-m1', credentials: { apiKey: 'LLM|111|abc', baseUrl: 'https://api.meta.ai/v1' } } as any,
      { model: 'muse-spark-1.3-contributor', upstreamModel: 'muse-spark-1.3-contributor', body: { messages: [{ role: 'user', content: 'hi' }] }, stream: true },
    );
    expect(prep.url).toBe('https://api.meta.ai/v1/responses');
    expect(prep.upstreamProtocol).toBe('openai-responses');
    expect(prep.headers['x-api-version']).toBe('1.0.0');
    expect(prep.headers['x-client-id']).toBe('tbh:cli');
    expect(prep.headers['x-tbh-contributor-mode']).toBe('1');

    // Critical v1.34.0 fix: refreshCredentials returns { credentials } so ChannelScheduler persists apiKey instead of treating it as empty
    const refreshed = await pod.refreshCredentials({ id: 'acc-m1', credentials: { accessToken: 'dca:ok' } } as any);
    expect(refreshed?.credentials?.apiKey).toBe('LLM|111|fresh');
    expect(refreshed?.credentials?.refreshedAt).toBeGreaterThan(0);

    // Critical v1.34.0 fix: executeActivity('get_balance') returns updatedCredentials + success + ok
    const bal = await pod.executeActivity('get_balance', { id: 'acc-m1', credentials: { accessToken: 'dca:ok' } } as any);
    expect(bal.success).toBe(true);
    expect(bal.ok).toBe(true);
    expect(bal.updatedCredentials?.apiKey).toBe('LLM|111|fresh');
    expect(bal.quotaUpdate.planName).toBe('Meta One Pro');
    expect(bal.quotaUpdate.remain).toBe(60); // 100 - max(25, 40)
    expect(quotaUpdateFromMuseMint({ subsActive: true, subsUsage: { window: { used_percent: 10, window_duration_mins: 300 } } }).quotaUpdate.remain).toBe(90);
  });

  it('Muse.ai: supports refreshCredentials session keepalive & honest renewal status', async () => {
    const parsed = parseMuseAiAuthInput('hatch_sess=sess_abc123; other=1');
    expect(parsed.hasCredential).toBe(true);
    const pod = createMuseAiChannel({
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        if (String(opts.url).includes('/api/session')) {
          return {
            status: 200,
            headers: { 'set-cookie': ['hatch_sess=sess_rotated_999; Path=/; HttpOnly'] },
            data: {
              status: 'assigned',
              vm_id: 'vm1',
              vm_state: 'RUNNING',
              endpoint_url: 'wss://vm1.metaaivm.com/',
            },
          };
        }
        return { status: 200, headers: {}, data: { ok: true } };
      }),
    } as any);
    expect(typeof pod.refreshCredentials).toBe('function');
    const res = await pod.refreshCredentials({ id: 'ma-1', credentials: { cookieHeader: 'hatch_sess=sess_abc123' } } as any);
    expect(res?.credentials?.cookieHeader).toContain('hatch_sess=sess_rotated_999');
    expect(res?.credentials?.wsUrl || res?.credentials?.vmId).toBeTruthy();
    expect(evaluateAccountRenewal({ channelId: 'muse-ai', credentials: { cookieHeader: 'hatch_sess=abc' } }).renewable).toBe(true);
  });

  it('WorkBuddy Intl & Raccoon: rolling proactive renewal windows, transient 502 retryable throw, and runtime disguise UA', async () => {
    const now = Date.now();
    // WorkBuddy CN/Intl refreshes 5d before AT or RT expiry, or every 14d
    expect(shouldProactivelyRefreshAccount('workbuddy-intl', {
      credentials: { accessToken: 'a', refreshToken: 'r', expiresAt: now + 4 * 86400_000, refreshedAt: now - 86400_000 },
    }, now)).toBe(true);
    expect(shouldProactivelyRefreshAccount('workbuddy-cn', {
      credentials: { accessToken: 'a', refreshToken: 'r', expiresAt: now + 20 * 86400_000, refreshedAt: now - 15 * 86400_000 },
    }, now)).toBe(true);

    // Raccoon refreshes 7d before expiry or every 10d (preventing simultaneous AT+RT expiry)
    expect(shouldProactivelyRefreshAccount('raccoon', {
      credentials: { accessToken: 'a', refreshToken: 'r', expiresAt: now + 6 * 86400_000, refreshedAt: now - 86400_000 },
    }, now)).toBe(true);
    expect(shouldProactivelyRefreshAccount('raccoon', {
      credentials: { accessToken: 'a', refreshToken: 'r', expiresAt: now + 25 * 86400_000, refreshedAt: now - 11 * 86400_000 },
    }, now)).toBe(true);

    // Codex with missing lastRefresh uses createdAt fallback and refreshes after 7d
    expect(shouldProactivelyRefreshAccount('codex', {
      createdAt: now - 8 * 86400_000,
      credentials: { accessToken: 'a', refreshToken: 'r', expiresAt: now + 5 * 86400_000 },
    }, now)).toBe(true);

    // Transient 502 on WorkBuddy Intl & Raccoon throws retryable error instead of returning null
    const wbIntl = createWorkBuddyIntlChannel({
      requestJson: vi.fn(async () => ({ status: 502, data: { message: 'bad gateway' }, rawText: '502' })),
    } as any);
    await expect(wbIntl.refreshCredentials({
      id: 'wb-1',
      credentials: { accessToken: 'a', refreshToken: 'r', uid: 'u1' },
    } as any)).rejects.toThrow(/HTTP 502|502/);

    const rcPod = createRaccoonChannel({
      requestJson: vi.fn(async () => ({ status: 503, data: { message: 'service unavailable' }, rawText: '503' })),
    } as any);
    await expect(rcPod.refreshCredentials({
      id: 'rc-1',
      credentials: { accessToken: 'a', refreshToken: 'r' },
    } as any)).rejects.toThrow(/503/);

    expect(getRaccoonDesktopUa()).toContain('1.3.9');
    const soonEval = evaluateAccountRenewal({
      channelId: 'raccoon',
      credentials: { accessToken: 'a', refreshToken: 'r', expiresAt: now + 2 * 86400_000 },
    });
    expect(soonEval.renewable).toBe(true);
    expect(soonEval.expiringSoon).toBe(true);
    expect(soonEval.daysLeft).toBeGreaterThan(1.5);
  });

  it('prunes retired-channel global routes and app_meta states cleanly on boot', async () => {
    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
      const h = await app.inject({ method: 'GET', url: '/health' });
      expect(h.statusCode).toBe(200);
      expect(h.json().channels).toBe(17);
    } finally {
      await app.close();
    }
  });
});
