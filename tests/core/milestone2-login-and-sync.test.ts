import { describe, it, expect, vi } from 'vitest';
import { buildApp } from '../../src/app.js';

describe('Milestone 2: RemoteLoginManager token mode, ModelScope batch probe, Trae PKCE & Unified Model Sync', () => {
  it('honors mode=token across non-ModelScope channels, batch-imports ModelScope ms- tokens, and syncs models incrementally without clobbering user toggles', async () => {
    const mockTransport: any = {
      agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      requestWithExplicitProxy: vi.fn(async (_pm: any, _px: any, opts: any) => {
        if (opts.url.includes('/v1/chat/completions')) return { status: 401, data: { error: { message: 'invalid token' } } };
        if (opts.url.includes('/api/v1/users/login/info')) {
          const cookie = String(opts.headers?.Cookie || '');
          if (cookie.includes('ms-good-1')) {
            return { status: 200, data: { Success: true, Data: { HavanaId: '10001', NickName: 'AliceMS' } } };
          }
          if (cookie.includes('ms-good-2')) {
            return { status: 200, data: { Success: true, Data: { HavanaId: '10002', NickName: 'BobMS' } } };
          }
          return { status: 401, data: { Success: false, Message: 'bad token' } };
        }
        if (opts.url.includes('/openapi/v1/magicubes/balance')) {
          return { status: 200, data: { Success: true, Data: { available_balance: 88 } } };
        }
        if (opts.url.includes('/cloudide/api/v3/trae/GetLoginGuidance')) {
          return { status: 200, data: { Result: { LoginHost: 'https://www.trae.cn' } } };
        }
        return { status: 200, data: {} };
      }),
      requestJson: vi.fn(async (_acc: any, opts: any) => {
        if (opts.url.includes('/v1/models')) {
          return {
            status: 200,
            data: {
              object: 'list',
              data: [
                { id: 'deepseek-ai/DeepSeek-V3.2' },
                { id: 'Qwen/Qwen3-235B-A22B' },
                { id: 'Qwen/Qwen-Image-Edit' },
              ],
            },
          };
        }
        return { status: 200, data: {} };
      }),
    };

    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: mockTransport,
    });

    try {
      // 1. P0 fix: WorkBuddy CN mode=token directly creates account instead of starting OAuth polling!
      const wbTok = await app.inject({
        method: 'POST',
        url: '/api/channels/workbuddy-cn/login/start',
        payload: {
          mode: 'token',
          proxyMode: 'direct',
          accountName: 'WB手动号',
          accessToken: 'wb-direct-tok',
          refreshToken: 'wb-ref-tok',
        },
      });
      expect(wbTok.statusCode).toBe(200);
      const wbJson = wbTok.json();
      expect(wbJson.status).toBe('completed');
      expect(wbJson.mode).toBe('token');
      expect(wbJson.account?.name).toBe('WB手动号');

      // 2. Trae PKCE authUrl carries all 22 params and keeps auth_callback_url unencoded
      const traeStart = await app.inject({
        method: 'POST',
        url: '/api/channels/trae/login/start',
        payload: { mode: 'paste_callback', proxyMode: 'direct', accountName: 'TraeSolo' },
      });
      expect(traeStart.statusCode).toBe(200);
      const tJson = traeStart.json();
      expect(tJson.authUrl).toContain('https://www.trae.cn/authorization?');
      expect(tJson.authUrl).toContain('login_version=1');
      expect(tJson.authUrl).toContain('login_channel=native_ide');
      expect(tJson.authUrl).toContain('plugin_version=1.0.0');
      expect(tJson.authUrl).toContain('auth_type=local');
      expect(tJson.authUrl).toContain('redirect=0');
      expect(tJson.authUrl).toMatch(/auth_callback_url=http:\/\/127\.0\.0\.1:\d+\/authorize/);

      // 3. ModelScope multi-line batch import via Cookie: m_session_id=...
      const msBatch = await app.inject({
        method: 'POST',
        url: '/api/channels/modelscope-cn/login/start',
        payload: {
          mode: 'token',
          proxyMode: 'direct',
          accessToken: 'ms-good-1\nms-bad-x\nms-good-2',
        },
      });
      expect(msBatch.statusCode).toBe(200);
      const msJson = msBatch.json();
      expect(msJson.status).toBe('completed');
      expect(msJson.batchReport).toHaveLength(3);
      expect(msJson.batchReport.filter((r: any) => r.ok)).toHaveLength(2);
      expect(msJson.batchReport.filter((r: any) => !r.ok)).toHaveLength(1);

      // 4. Unified remote model catalog sync preserves user's disabled flag & custom aliases!
      await app.inject({
        method: 'POST',
        url: '/api/channels/modelscope-cn/models',
        payload: {
          modelId: 'deepseek-ai/DeepSeek-V3.2',
          upstreamId: 'deepseek-ai/DeepSeek-V3.2',
          displayName: 'My Custom DS',
          aliases: ['my-ds'],
          enabled: false,
        },
      });
      const syncRes = await app.inject({
        method: 'POST',
        url: '/api/channels/modelscope-cn/models/sync',
        payload: {},
      });
      expect(syncRes.statusCode).toBe(200);
      const syncJson = syncRes.json();
      expect(syncJson.fetchedCount).toBe(9); // 3 from /v1/models + 6 curated ModelScope AIGC image models
      expect(syncJson.addedCount).toBeGreaterThanOrEqual(1);
      expect(syncJson.models.some((m: any) => m.modelId === 'Qwen/Qwen3-235B-A22B')).toBe(true);
      expect(syncJson.models.some((m: any) => m.modelId === 'Qwen/Qwen-Image' && m.capabilities?.imageGeneration)).toBe(true);
      const ds = syncJson.models.find((m: any) => m.modelId === 'deepseek-ai/DeepSeek-V3.2');
      expect(ds.enabled).toBe(false); // preserved!
      expect(ds.aliases).toContain('my-ds'); // preserved!
      const imgEdit = syncJson.models.find((m: any) => m.modelId === 'Qwen/Qwen-Image-Edit');
      expect(imgEdit?.capabilities?.imageEditing).toBe(true);

      // 5. ZCode Captcha Pool endpoints
      const capPost = await app.inject({
        method: 'POST',
        url: '/api/zcode/captcha',
        payload: { param: 'verify-param-xyz', region: 'cn' },
      });
      expect(capPost.statusCode).toBe(200);
      expect(capPost.json().accepted).toBe(1);
      expect(capPost.json().ready).toBeGreaterThanOrEqual(1);
    } finally {
      await app.close();
    }
  });
});
