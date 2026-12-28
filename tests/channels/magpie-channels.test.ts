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
  normalizeGithubDomain,
  getCopilotUrls,
  parseCopilotAuthInput,
  parseCopilotUsage,
  createGitHubCopilotChannel,
} from '../../src/channels/github-copilot/index.js';
import {
  MINIMAX_SITES,
  signMiniMaxAccountRequest,
  createMiniMaxCodeChannel,
} from '../../src/channels/minimax-shared/index.js';
import {
  signMoBookRequest,
  parseMoBookAuthInput,
  createMoBookChannel,
} from '../../src/channels/mobook/index.js';
import { parseMeooAuthInput, createMeooChannel } from '../../src/channels/meoo/index.js';
import {
  normalizeBailuBaseUrl,
  extractBailuWallet,
  createBailuCodeChannel,
} from '../../src/channels/bailucode/index.js';
import { parseOpenDesignAuthInput, createOpenDesignChannel } from '../../src/channels/opendesign/index.js';
import { parseClineAuthInput, createClineChannel } from '../../src/channels/cline/index.js';
import { parseFactoryAuthInput, createFactoryChannel } from '../../src/channels/factory/index.js';
import { normalizeNousInferenceUrl, parseNousAuthInput, createNousChannel } from '../../src/channels/nous/index.js';

const NEW_CHANNELS = [
  'muse',
  'github-copilot',
  'minimax-code-cn',
  'minimax-code-intl',
  'mobook',
  'meoo',
  'bailucode',
  'opendesign',
  'cline',
  'factory',
  'nous',
];

describe('Magpie Reverse-Proxy Channel Expansion (11 pods)', () => {
  it('registers all 11 new pods in CHANNEL_IDS and registry with valid meta/loginModes/defaultModels', () => {
    const registry = createChannelRegistry({ requestJson: vi.fn() } as any);
    expect(CHANNEL_IDS.length).toBe(39);
    for (const cid of NEW_CHANNELS) {
      expect(CHANNEL_IDS).toContain(cid);
      const pod = (registry as any)[cid];
      expect(pod).toBeTruthy();
      expect(pod.meta.id).toBe(cid);
      expect(Array.isArray(pod.meta.defaultModels) && pod.meta.defaultModels.length).toBeGreaterThan(0);
      expect(Array.isArray(pod.meta.loginModes) && pod.meta.loginModes.length).toBeGreaterThan(0);
      expect(Array.isArray(pod.meta.activities) && pod.meta.activities.length).toBeGreaterThan(0);
    }
  });

  const transport = { requestJson: vi.fn() } as any;
  it.each([
    ['Muse', createMuseChannel(transport), { apiKey: 'LLM|111|abc' }],
    ['Copilot', createGitHubCopilotChannel(transport), { accessToken: 'test' }],
    ['Factory', createFactoryChannel(transport), { apiKey: 'fk-test' }],
    ['Bailu', createBailuCodeChannel(transport), { apiKey: 'sk-test' }],
  ] as const)('%s preserves native Responses input using gateway fields', async (_, pod, credentials) => {
    const input = [{ type: 'message', role: 'user', content: 'native input' }];
    const prep = await pod.prepareChatRequest({ id: 'test', credentials } as any, {
      protocol: 'responses', rawProtocol: 'responses', model: 'gpt-5.2-codex',
      rawBody: { input }, body: { messages: [] }, stream: false,
    });
    expect(prep.url).toMatch(/\/responses$/);
    expect(prep.body).toMatchObject({ input, stream: false });
  });

  it.each([
    ['MiniMax CN', createMiniMaxCodeChannel(transport, 'cn')],
    ['MiniMax Intl', createMiniMaxCodeChannel(transport, 'intl')],
    ['Factory', createFactoryChannel(transport)],
  ] as const)('%s preserves native Messages parameters', async (_, pod) => {
    const prep = await pod.prepareChatRequest({ id: 'test', credentials: { accessToken: 'test' } } as any, {
      protocol: 'anthropic', rawProtocol: 'anthropic', model: 'claude-sonnet-4-6', stream: false,
      rawBody: { max_tokens: 721, messages: [{ role: 'user', content: 'hello' }] }, body: { messages: [] },
    });
    expect(prep.body).toMatchObject({ max_tokens: 721, stream: false });
  });

  it.each([
    ['Bailu', createBailuCodeChannel(transport)],
    ['Nous', createNousChannel(transport)],
  ] as const)('%s routes embeddings without chat parameters', async (_, pod) => {
    const prep = await pod.prepareChatRequest({ id: 'test', credentials: { apiKey: 'sk-test', accessToken: 'test' } } as any, {
      protocol: 'embeddings', rawProtocol: 'embeddings', model: 'embed', rawBody: { input: ['one', 'two'] },
    });
    expect(prep.url).toMatch(/\/embeddings$/);
    expect(prep.body).toEqual({ input: ['one', 'two'], model: 'embed' });
  });

  it('Factory honors non-streaming Chat when converting to Responses after a protocol override', async () => {
    const prep = await createFactoryChannel(transport).prepareChatRequest({ id: 'test', credentials: { apiKey: 'fk-test' } } as any, {
      protocol: 'responses', rawProtocol: 'openai', model: 'gpt-5.2-codex', stream: false,
      body: { messages: [{ role: 'user', content: 'converted' }] }, rawBody: { messages: [] },
    });
    expect(prep.body.stream).toBe(false);
    expect(prep.body.input[0].content[0].text).toBe('converted');
  });

  it('Muse Code: parses auth.json/LLM|/dca:, rewrites Responses body, signs contributor headers, parses 5h/7d quota', async () => {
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

    const prep = await pod.prepareChatRequest(
      { id: 'acc-m1', credentials: { apiKey: 'LLM|111|abc', baseUrl: 'https://api.meta.ai/v1' } } as any,
      { model: 'muse-spark-1.3-contributor', upstreamModel: 'muse-spark-1.3-contributor', body: { messages: [{ role: 'user', content: 'hi' }] }, stream: true },
    );
    expect(prep.url).toBe('https://api.meta.ai/v1/responses');
    expect(prep.upstreamProtocol).toBe('openai-responses');
    expect(prep.headers['x-api-version']).toBe('1.0.0');
    expect(prep.headers['x-client-id']).toBe('tbh:cli');
    expect(prep.headers['x-tbh-contributor-mode']).toBe('1');

    const bal = await pod.executeActivity({ id: 'acc-m1', credentials: { accessToken: 'dca:ok' } } as any, 'get_balance');
    expect(bal.ok).toBe(true);
    expect(bal.quotaUpdate.planName).toBe('Meta One Pro');
    expect(bal.quotaUpdate.remain).toBe(60); // 100 - max(25, 40)
    expect(quotaUpdateFromMuseMint({ subsActive: true, subsUsage: { window: { used_percent: 10, window_duration_mins: 300 } } }).quotaUpdate.remain).toBe(90);
  });

  it('GitHub Copilot: handles Enterprise URLs, initiator/vision headers, and premium usage parsing', async () => {
    expect(normalizeGithubDomain('https://corp.ghe.com')).toBe('corp.ghe.com');
    expect(getCopilotUrls('corp.ghe.com').copilotBase).toBe('https://copilot-api.corp.ghe.com');
    const p = parseCopilotAuthInput({ refreshToken: 'gho_test123', enterpriseUrl: 'corp.ghe.com' });
    expect(p.credentials.enterpriseUrl).toBe('corp.ghe.com');

    const pod = createGitHubCopilotChannel({ requestJson: vi.fn() } as any);
    const prep = await pod.prepareChatRequest(
      { id: 'cp-1', credentials: { accessToken: 'tid=short_tok', expiresAt: Date.now() + 600_000 } } as any,
      {
        model: 'gpt-5.2',
        upstreamModel: 'gpt-5.2',
        body: {
          messages: [
            { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
            { role: 'assistant', content: 'calling tool' },
          ],
        },
        stream: true,
      },
    );
    expect(prep.url).toBe('https://api.githubcopilot.com/chat/completions');
    expect(prep.headers['X-Initiator']).toBe('agent');
    expect(prep.headers['Copilot-Vision-Request']).toBe('true');

    const usage = parseCopilotUsage({
      copilot_plan: 'individual_pro',
      login: 'octocat',
      quota_snapshots: {
        premium_interactions: { entitlement: 300, quota_remaining: 245.5 },
      },
    });
    expect(usage.quotaUpdate.remain).toBe(245.5);
    expect(usage.quotaUpdate.total).toBe(300);
  });

  it('MiniMax Code CN/Intl: computes yy & x-signature, builds Anthropic Messages request with identity encoding, and runs checkin', async () => {
    const signed = signMiniMaxAccountRequest(MINIMAX_SITES.cn, '/minimax-cloud/api/v1/signin/status', {
      accessToken: 'mm-tok',
      userId: '10086',
      now: 1700000000000,
    });
    expect(signed.headers.yy).toMatch(/^[0-9a-f]{32}$/);
    expect(signed.headers['x-signature']).toMatch(/^[0-9a-f]{32}$/);

    const pod = createMiniMaxCodeChannel({
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        if (opts.url.includes('/signin/status')) {
          return { status: 200, data: { data: { days: [{ day_no: 1, is_today: true, status: 2, points: 50 }] } } };
        }
        if (opts.url.includes('/signin/claim')) {
          return { status: 200, data: { data: { claim_result: 1, points: 50 } } };
        }
        return { status: 200, data: {} };
      }),
    } as any, 'cn');
    const prep = await pod.prepareChatRequest(
      { id: 'mm-1', credentials: { accessToken: 'mm-tok' } } as any,
      { model: 'MiniMax-M4', upstreamModel: 'MiniMax-M4', body: { messages: [{ role: 'user', content: 'hi' }] }, stream: true },
    );
    expect(prep.url).toBe('https://agent.minimax.cn/mavis/api/v1/llm/v1/messages');
    expect(prep.upstreamProtocol).toBe('anthropic-messages');
    expect(prep.headers['Accept-Encoding']).toBe('identity');

    const chk = await pod.executeActivity({ id: 'mm-1', credentials: { accessToken: 'mm-tok', realUserId: '10086' } } as any, 'checkin');
    expect(chk.ok).toBe(true);
    expect(chk.message).toContain('+50');
  });

  it('MoBook, Meoo, BailuCode, OpenDesign, Cline, Factory, Nous: request building & parsers work accurately', async () => {
    // MoBook
    expect(signMoBookRequest({ a: 1 }, 1700000000000, '/user/login')).toMatch(/^[0-9A-F]{32}$/);
    const mb = parseMoBookAuthInput('_tk=tok_mb; _uid=42');
    expect(mb.credentials.tk).toBe('tok_mb');
    expect(mb.credentials.uid).toBe('42');
    const mbPod = createMoBookChannel({ requestJson: vi.fn() } as any);
    const mbImg = await mbPod.prepareChatRequest(
      { id: 'mb-1', credentials: { apiKey: 'dcg-test' } } as any,
      { protocol: 'images', rawProtocol: 'images', model: 'mobook-img', rawBody: { model: 'mobook-img', prompt: 'a cat' } },
    );
    expect(mbImg.url).toBe('https://model-gateway.shuwenda.com/v3/images/generations');
    expect(mbImg.body.model).toBeUndefined();

    // Meoo
    const meooParsed = parseMeooAuthInput({ apiKey: 'meoo_ak_123', projectAk: 'proj_ak_456', cookieHeader: 'sid=1' });
    expect(meooParsed.credentials.projectAk).toBe('proj_ak_456');
    const meooPod = createMeooChannel({ requestJson: vi.fn() } as any);
    const meooReq = await meooPod.prepareChatRequest(
      { id: 'me-1', credentials: meooParsed.credentials } as any,
      { model: 'deepseek-v3.2', upstreamModel: 'deepseek-v3.2', body: { messages: [{ role: 'user', content: 'hi' }] }, stream: true },
    );
    expect(meooReq.url).toBe('https://api.meoo.host/meoo-ai/compatible-mode/v1/chat/completions');
    expect(meooReq.headers.Authorization).toBe('Bearer proj_ak_456');

    // BailuCode
    expect(normalizeBailuBaseUrl('https://bailucode.com')).toBe('https://bailucode.com/openapi/v1');
    const wallet = extractBailuWallet('<script id="wl-boot-data" type="application/json">{"tokensPerCredit":1000,"state":{"api_quota":500000,"api_used":100000}}</script>');
    expect(wallet?.wallet.api_quota).toBe(500000);
    const blPod = createBailuCodeChannel({ requestJson: vi.fn() } as any);
    const blMsg = await blPod.prepareChatRequest(
      { id: 'bl-1', credentials: { apiKey: 'sk-bailu' } } as any,
      { protocol: 'anthropic', rawProtocol: 'anthropic', model: 'claude-sonnet-4-6', upstreamModel: 'claude-sonnet-4-6', rawBody: { model: 'claude-sonnet-4-6', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] } },
    );
    expect(blMsg.url).toBe('https://bailucode.com/openapi/v1/messages');
    expect(blMsg.upstreamProtocol).toBe('anthropic-messages');

    // OpenDesign
    const odParsed = parseOpenDesignAuthInput({ apiKey: 'sk-amr-run1', controlKey: 'vela_ctrl_1' });
    const odPod = createOpenDesignChannel({ requestJson: vi.fn() } as any);
    const odReq = await odPod.prepareChatRequest(
      { id: 'od-1', credentials: { ...odParsed.credentials, workspaceId: 'ws_9' } } as any,
      { model: 'glm-5.3-flash', upstreamModel: 'glm-5.3-flash', body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 200000 }, stream: true },
    );
    expect(odReq.body.max_tokens).toBe(131072);
    expect(odReq.headers['X-Workspace-Id']).toBe('ws_9');

    // Cline
    const clParsed = parseClineAuthInput({ accessToken: 'tok_c', refreshToken: 'rt_c' });
    const clPod = createClineChannel({ requestJson: vi.fn() } as any);
    const clReq = await clPod.prepareChatRequest(
      { id: 'cl-1', credentials: clParsed.credentials } as any,
      { model: 'cline-free/deepseek-v4.1-flash', upstreamModel: 'cline-free/deepseek-v4.1-flash', body: { messages: [{ role: 'user', content: 'hi' }] }, stream: false },
    );
    expect(clReq.headers.Authorization).toBe('Bearer workos:tok_c');
    expect(clReq.responseAdapter).toBe('unwrap-data-envelope');

    // Factory Droid
    const faParsed = parseFactoryAuthInput({ accessToken: 'wk_tok', orgId: 'org_1', region: 'eu' });
    const faPod = createFactoryChannel({ requestJson: vi.fn() } as any);
    const faAnth = await faPod.prepareChatRequest(
      { id: 'fa-1', credentials: faParsed.credentials } as any,
      { model: 'claude-opus-4-6', upstreamModel: 'claude-opus-4-6', body: { messages: [{ role: 'user', content: 'hi' }] }, stream: true },
    );
    expect(faAnth.url).toBe('https://api.eu.factory.ai/api/llm/a/v1/messages');
    expect(faAnth.headers['X-Factory-Org-Id']).toBe('org_1');
    const faGpt = await faPod.prepareChatRequest(
      { id: 'fa-1', credentials: faParsed.credentials } as any,
      { model: 'gpt-5.2-codex', upstreamModel: 'gpt-5.2-codex', body: { messages: [{ role: 'user', content: 'hi' }] }, stream: true },
    );
    expect(faGpt.url).toBe('https://api.eu.factory.ai/api/llm/o/v1/responses');
    expect(faGpt.upstreamProtocol).toBe('openai-responses');

    // Nous Portal
    expect(normalizeNousInferenceUrl('https://evil.example/v1')).toBe('https://inference-api.nousresearch.com/v1');
    expect(normalizeNousInferenceUrl('https://welcome-api.nousresearch.com/v1')).toBe('https://welcome-api.nousresearch.com/v1');
    const npParsed = parseNousAuthInput({ accessToken: 'jwt.a.b', refreshToken: 'rt_nous' });
    const npPod = createNousChannel({ requestJson: vi.fn() } as any);
    const npReq = await npPod.prepareChatRequest(
      { id: 'np-1', credentials: npParsed.credentials } as any,
      { model: 'Hermes-4-70B', upstreamModel: 'Hermes-4-70B', body: { messages: [{ role: 'user', content: 'hi' }] }, stream: true },
    );
    expect(npReq.url).toBe('https://inference-api.nousresearch.com/v1/chat/completions');
  });
});
