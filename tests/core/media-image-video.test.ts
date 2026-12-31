import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  adaptGeminiVeoOperationToOpenAi,
  buildGeminiVeoRequest,
  decodeVeoVideoId,
  encodeVeoVideoId,
  extractGeminiVeoVideoAsset,
  extractMediaResourceId,
  openAiQualityToGeminiImageSize,
  openAiSizeToGeminiAspectRatio,
} from '../../src/core/protocol/multipart.js';
import { executeModelScopeAsyncImage } from '../../src/core/protocol/modelscope-images.js';
import { buildCustomApiUrl, createCustomApiChannel } from '../../src/channels/custom-api/index.js';
import { createModelScopeChannel } from '../../src/channels/modelscope-shared/core.js';
import { createMoBookChannel } from '../../src/channels/mobook/index.js';
import { createGeminiChannel } from '../../src/channels/gemini/index.js';
import { createDoubaoChannel, DOUBAO_DEFAULT_MODELS } from '../../src/channels/doubao/index.js';
import { createJimengChannel, JIMENG_DEFAULT_MODELS, parseJimengSessionInput } from '../../src/channels/jimeng/index.js';
import { createMuseChannel, MUSE_DEFAULT_MODELS } from '../../src/channels/muse/index.js';
import { createMuseAiChannel, MUSE_AI_DEFAULT_MODELS, parseMuseAiAuthInput } from '../../src/channels/muse-ai/index.js';
import { createCodexChannel, CODEX_DEFAULT_MODELS, CODEX_IMAGE_MODEL } from '../../src/channels/codex/index.js';
import {
  NoiseSymmetricState,
  decodeProtoFields,
  encodeNoiseTransportFrame,
  getMuseAiWssExpiry,
  mergeMuseAiSetCookies,
  writeBytesField,
  writeVarintField,
} from '../../src/core/protocol/muse-ai-hatch.js';
import { signJimengRequest } from '../../src/core/protocol/jimeng-media.js';
import { parseUpstreamStreamToCanonical } from '../../src/core/protocol/stream-translator.js';
import { buildApp } from '../../src/app.js';

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
const TINY_PNG_BUF = Buffer.from(TINY_PNG_B64, 'base64');
const FAKE_MP4_BUF = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0xde, 0xad, 0xbe, 0xef]);

function startMockServer(handler: http.RequestListener): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

describe('Image & Video Generation Complete Stack (v1.28.0)', () => {
  const prevAllowLocal = process.env.ALLOW_LOCAL_UPSTREAM;

  afterEach(() => {
    if (prevAllowLocal === undefined) delete process.env.ALLOW_LOCAL_UPSTREAM;
    else process.env.ALLOW_LOCAL_UPSTREAM = prevAllowLocal;
  });

  it('encodes/decodes Veo operation IDs safely and rejects path traversal', () => {
    const op = 'models/veo-3.0-generate-001/operations/op-xyz-123';
    const encoded = encodeVeoVideoId(op);
    expect(encoded.startsWith('veo_')).toBe(true);
    expect(encoded.includes('/')).toBe(false);
    expect(decodeVeoVideoId(encoded)).toBe(op);

    expect(encodeVeoVideoId('../etc/passwd')).toBe('');
    expect(decodeVeoVideoId('sora_12345')).toBeNull();
    expect(decodeVeoVideoId(`veo_${Buffer.from('models/../secret/operations/1').toString('base64url')}`)).toBeNull();
  });

  it('maps image/video sizes, quality, and extracts resource IDs across schemas', () => {
    expect(openAiSizeToGeminiAspectRatio('1280x720')).toBe('16:9');
    expect(openAiSizeToGeminiAspectRatio('720x1280')).toBe('9:16');
    expect(openAiSizeToGeminiAspectRatio('1920x1080')).toBe('16:9');
    expect(openAiSizeToGeminiAspectRatio('1080x1920')).toBe('9:16');
    expect(openAiQualityToGeminiImageSize('hd')).toBe('2K');
    expect(openAiQualityToGeminiImageSize('4k')).toBe('4K');
    expect(openAiQualityToGeminiImageSize('', '2K')).toBe('2K');

    expect(extractMediaResourceId({ id: 'vid_1' })).toBe('vid_1');
    expect(extractMediaResourceId({ task_id: 'task_99' })).toBe('task_99');
    expect(extractMediaResourceId({ data: { video_id: 'v_nested' } })).toBe('v_nested');
  });

  it('builds Google Gemini Veo I2V requests and adapts LRO states cleanly', () => {
    const reqBody = buildGeminiVeoRequest(
      { prompt: 'Ocean waves in slow motion', size: '720x1280', seconds: '8', negative_prompt: 'blurry' },
      [{ name: 'input_reference', isFile: true, filename: 'ref.png', contentType: 'image/png', buffer: TINY_PNG_BUF }],
    );
    expect(reqBody.instances[0].prompt).toBe('Ocean waves in slow motion');
    expect(reqBody.instances[0].image).toEqual({ bytesBase64Encoded: TINY_PNG_B64, mimeType: 'image/png' });
    expect(reqBody.parameters).toMatchObject({
      aspectRatio: '9:16',
      durationSeconds: 8,
      resolution: '720p',
      negativePrompt: 'blurry',
    });

    const queued = adaptGeminiVeoOperationToOpenAi(
      { name: 'models/veo-3.0-generate-001/operations/op1', done: false },
      { isCreate: true, model: 'veo-3.0-generate-001', seconds: '8', size: '720x1280' },
    );
    expect(queued.status).toBe('queued');
    expect(queued.id.startsWith('veo_')).toBe(true);
    expect(queued.seconds).toBe('8');

    const completedOp = {
      name: 'models/veo-3.0-generate-001/operations/op1',
      done: true,
      response: {
        generateVideoResponse: {
          generatedSamples: [{ video: { uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc:download?alt=media', mimeType: 'video/mp4' } }],
        },
      },
    };
    const doneObj = adaptGeminiVeoOperationToOpenAi(completedOp, { videoId: queued.id, model: 'veo-3.0-generate-001' });
    expect(doneObj.status).toBe('completed');
    expect(doneObj.progress).toBe(100);
    expect(extractGeminiVeoVideoAsset(completedOp)?.uri).toContain('/files/abc:download');

    const raiBlocked = adaptGeminiVeoOperationToOpenAi({
      name: 'models/veo-3.0-generate-001/operations/op2',
      done: true,
      response: { generateVideoResponse: { raiMediaFilteredReasons: ['SAFETY_FILTER'] } },
    });
    expect(raiBlocked.status).toBe('failed');
    expect(raiBlocked.error?.code).toBe('content_policy_violation');
  });

  it('supports Custom API auto-Gemini detection, Veo URLs, image variations & rich media capability inference', async () => {
    expect(buildCustomApiUrl('https://relay.example.com/v1', 'videos-generations')).toBe('https://relay.example.com/v1/videos/generations');
    expect(buildCustomApiUrl('https://generativelanguage.googleapis.com', 'google-gemini-predict-lro', 'veo-3.0-generate-001'))
      .toBe('https://generativelanguage.googleapis.com/v1beta/models/veo-3.0-generate-001:predictLongRunning');
    expect(buildCustomApiUrl('https://generativelanguage.googleapis.com', 'google-gemini-operation', '', false, 'models/veo-3.0-generate-001/operations/op1'))
      .toBe('https://generativelanguage.googleapis.com/v1beta/models/veo-3.0-generate-001/operations/op1');

    const mockTransport = {
      requestJson: async () => ({
        status: 200,
        headers: {},
        data: {
          data: [
            { id: 'veo-3.0-generate-001' },
            { id: 'seedance-1.0-pro' },
            { id: 'wan2.2-t2v-plus' },
            { id: 'qwen-image-edit-2511' },
            { id: 'grok-imagine-image' },
            { id: 'gpt-4o' },
          ],
        },
        rawText: '{}',
      }),
    };
    const pod = createCustomApiChannel(mockTransport);
    const gemAutoAcc = {
      id: 'acc-gem-auto',
      channelId: 'custom-api',
      credentials: { baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'AIza-test-key', upstreamProtocol: 'auto' },
    };

    const imgPrep = pod.prepareChatRequest(gemAutoAcc, {
      protocol: 'images',
      upstreamModel: 'imagen-3.0-generate-002',
      body: { prompt: 'A red fox', n: 2, size: '1792x1024', quality: 'hd', output_format: 'webp' },
    });
    expect(imgPrep.upstreamProtocol).toBe('google-gemini');
    expect(imgPrep.responseAdapter).toBe('gemini-imagen');
    expect(imgPrep.body.parameters).toMatchObject({
      sampleCount: 2,
      aspectRatio: '16:9',
      sampleImageSize: '2K',
      outputOptions: { mimeType: 'image/webp' },
    });

    const varPrep = pod.prepareChatRequest(gemAutoAcc, {
      protocol: 'images-variations',
      upstreamModel: 'gemini-2.5-flash-image',
      body: { image: `data:image/png;base64,${TINY_PNG_B64}` },
    });
    expect(varPrep.responseAdapter).toBe('gemini-inline-image');
    expect(varPrep.body.contents[0].parts[0].inlineData.data).toBe(TINY_PNG_B64);

    const synced = await pod.syncModels(gemAutoAcc);
    const byId = new Map(synced.map((m: any) => [m.modelId, m.capabilities]));
    expect(byId.get('veo-3.0-generate-001')).toMatchObject({ video: true, videoGeneration: true, chat: false });
    expect(byId.get('seedance-1.0-pro')).toMatchObject({ video: true, videoGeneration: true, chat: false });
    expect(byId.get('wan2.2-t2v-plus')).toMatchObject({ video: true, videoGeneration: true, chat: false });
    expect(byId.get('qwen-image-edit-2511')).toMatchObject({ image: true, imageGeneration: true, imageEditing: true, chat: false });
    expect(byId.get('grok-imagine-image')).toMatchObject({ image: true, imageGeneration: true, chat: false });
    expect(byId.get('gpt-4o')).toMatchObject({ chat: true, vision: true });
  });

  it('upgrades ModelScope edits multipart->image_url + b64_json hydration, MoBook rawPassthrough, and Gemini Web image bridge', async () => {
    const msPod = createModelScopeChannel({ requestJson: async () => ({ status: 200, data: {} }) }, 'cn');
    const msEdit = msPod.prepareChatRequest(
      { id: 'ms1', credentials: { accessToken: 'ms-test' } },
      { protocol: 'images-edits', upstreamModel: 'Qwen/Qwen-Image-Edit-2511', body: { prompt: 'make it night', image: `data:image/png;base64,${TINY_PNG_B64}` } },
    );
    expect(msEdit.body.image_url).toBe(`data:image/png;base64,${TINY_PNG_B64}`);
    expect(msEdit.body.image).toBeUndefined();

    const asyncRes = await executeModelScopeAsyncImage({
      transport: {
        requestJson: async () => ({ status: 200, headers: {}, data: { data: [{ url: 'https://cdn.example.com/out.png' }] }, rawText: '{}' }),
        requestRaw: async () => ({
          status: 200,
          headers: { 'content-type': 'image/png' },
          stream: (async function* () { yield TINY_PNG_BUF; })(),
        }),
      },
      account: { id: 'ms1' },
      baseUrl: 'https://api-inference.modelscope.cn/v1',
      endpointPath: '/images/generations',
      headers: { Authorization: 'Bearer ms-test' },
      body: { model: 'Qwen/Qwen-Image', prompt: 'sunset', response_format: 'b64_json' },
    });
    expect(asyncRes.status).toBe(200);
    expect(asyncRes.data.data[0].b64_json).toBe(TINY_PNG_B64);

    const mbPod = createMoBookChannel({ requestJson: async () => ({ status: 200, data: {} }) });
    const mbImg = await mbPod.prepareChatRequest(
      { id: 'mb1', credentials: { apiKey: 'dcg-test' } },
      { protocol: 'images', upstreamModel: 'flux', body: { model: 'flux', prompt: 'ink wash' } },
    );
    expect(mbImg.url).toBe('https://model-gateway.shuwenda.com/v3/images/generations');
    expect(mbImg.body.model).toBeUndefined();
    expect(mbImg.rawPassthrough).toBe(true);
    expect(mbImg.disguiseReport).toContain('书灵墨宝 Images');

    const gemPod = createGeminiChannel({ requestJson: async () => ({ status: 200, data: {} }) });
    const gemImg = await gemPod.prepareChatRequest(
      { id: 'gw1', credentials: { cookieHeader: '__Secure-1PSID=test-psid', at: 'tok', bl: 'boq', fsid: '123', _tier: 1, _tierAt: Date.now() } },
      { protocol: 'images', upstreamModel: 'gemini-3-pro', body: { prompt: 'draw a glass owl', size: '16:9' } },
    );
    expect(gemImg.responseAdapter).toBe('stream-to-openai-image');
    expect(gemImg.upstreamProtocol).toBe('gemini-web');
  });

  it('runs end-to-end Veo LRO create/poll/content redirect, /v1/videos/generations, persistent SQLite affinity & /api/test-video/*', async () => {
    process.env.ALLOW_LOCAL_UPSTREAM = '1';
    const seenReqs: Array<{ method: string; url: string; body: string }> = [];
    let pollCount = 0;

    const mock = await startMockServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        seenReqs.push({ method: req.method || 'GET', url: req.url || '', body: raw });

        // 1. Gemini Veo :predictLongRunning
        if (req.method === 'POST' && req.url?.includes(':predictLongRunning')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ name: 'models/veo-3.0-generate-001/operations/op-live-1', done: false }));
          return;
        }
        // 2. Gemini Veo LRO operation poll
        if (req.method === 'GET' && req.url?.includes('/models/veo-3.0-generate-001/operations/op-live-1')) {
          pollCount++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (pollCount === 1) {
            res.end(JSON.stringify({ name: 'models/veo-3.0-generate-001/operations/op-live-1', done: false, metadata: { progressPercent: 45 } }));
          } else {
            res.end(JSON.stringify({
              name: 'models/veo-3.0-generate-001/operations/op-live-1',
              done: true,
              response: {
                generateVideoResponse: {
                  generatedSamples: [{ video: { uri: `${mock.baseUrl}/veo-file-redirect`, mimeType: 'video/mp4' } }],
                },
              },
            }));
          }
          return;
        }
        // 3. Veo file 302 redirect -> MP4 binary
        if (req.method === 'GET' && req.url === '/veo-file-redirect') {
          res.writeHead(302, { Location: `${mock.baseUrl}/veo-file.mp4` });
          res.end();
          return;
        }
        if (req.method === 'GET' && req.url === '/veo-file.mp4') {
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(FAKE_MP4_BUF.length) });
          res.end(FAKE_MP4_BUF);
          return;
        }
        // 4. OpenAI-compatible /v1/videos/generations
        if (req.method === 'POST' && req.url === '/v1/videos/generations') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ task_id: 'kling_task_777', status: 'queued', model: 'kling-v2' }));
          return;
        }
        if (req.method === 'GET' && req.url === '/v1/videos/generations/kling_task_777') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ task_id: 'kling_task_777', status: 'completed', progress: 100, video_url: `${mock.baseUrl}/veo-file.mp4` }));
          return;
        }
        // 5. OpenAI /v1/images/edits multipart echo verifying admin fields stripped
        if (req.method === 'POST' && req.url === '/v1/images/edits') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ created: 1700000000, data: [{ b64_json: TINY_PNG_B64, revised_prompt: raw.includes('channelId') ? 'LEAKED_ADMIN_FIELD' : 'clean_multipart' }] }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unhandled mock route: ${req.method} ${req.url}` } }));
      });
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-media-e2e-'));
    const dbPath = path.join(tmpDir, 'test.sqlite');
    let app = await buildApp({ dbPath, disableScheduler: true });
    try {
      // Seed Gemini Veo account + OpenAI relay account
      const gemAccRes = await app.inject({
        method: 'POST',
        url: '/api/channels/custom-api/accounts',
        payload: {
          name: 'Gemini Veo Upstream',
          credentials: { baseUrl: mock.baseUrl, apiKey: 'AIza-mock-1', upstreamProtocol: 'google-gemini', supportedModels: 'veo-3.0-generate-001' },
        },
      });
      expect(gemAccRes.statusCode).toBe(200);
      const gemAccId = gemAccRes.json().account.id;

      const relayAccRes = await app.inject({
        method: 'POST',
        url: '/api/channels/custom-api/accounts',
        payload: {
          name: 'Kling & Image Relay',
          credentials: { baseUrl: `${mock.baseUrl}/v1`, apiKey: 'sk-relay-1', upstreamProtocol: 'openai-chat', supportedModels: 'kling-v2,gpt-image-1' },
        },
      });
      expect(relayAccRes.statusCode).toBe(200);
      const relayAccId = relayAccRes.json().account.id;

      // Register models with explicit capabilities to verify /v1/models exposure
      await app.inject({
        method: 'POST',
        url: '/api/channels/custom-api/models',
        payload: {
          modelId: 'veo-3.0-generate-001',
          upstreamId: 'veo-3.0-generate-001',
          displayName: 'Veo 3.0',
          capabilities: { chat: false, video: true, videoGeneration: true },
        },
      });
      await app.inject({
        method: 'POST',
        url: '/api/channels/custom-api/models',
        payload: {
          modelId: 'gpt-image-1',
          upstreamId: 'gpt-image-1',
          displayName: 'GPT Image 1',
          capabilities: { chat: false, image: true, imageGeneration: true, imageEditing: true },
        },
      });

      const listRes = await app.inject({ method: 'GET', url: '/custom-api/v1/models' });
      expect(listRes.statusCode).toBe(200);
      const listData = listRes.json().data;
      expect(listData.find((m: any) => m.id === 'veo-3.0-generate-001')?.supports_video_generation).toBe(true);
      expect(listData.find((m: any) => m.id === 'gpt-image-1')).toMatchObject({
        supports_image_generation: true,
        supports_image_editing: true,
      });

      // Veo Create via /v1/videos (multipart with input_reference)
      const boundary = '----testVeoMp1234';
      const mpBody = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nveo-3.0-generate-001\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nA rocket lifting off\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="seconds"\r\n\r\n6\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="input_reference"; filename="frame.png"\r\nContent-Type: image/png\r\n\r\n`),
        TINY_PNG_BUF,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const createVeoRes = await app.inject({
        method: 'POST',
        url: '/v1/videos',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: mpBody,
      });
      expect(createVeoRes.statusCode).toBe(200);
      const createdVeo = createVeoRes.json();
      expect(createdVeo.id.startsWith('veo_')).toBe(true);
      expect(createdVeo.status).toBe('queued');
      expect(createdVeo.seconds).toBe('6');

      // Verify I2V image was forwarded into Veo predictLongRunning body
      const veoCreateUpstream = seenReqs.find((r) => r.url.includes(':predictLongRunning'));
      expect(veoCreateUpstream).toBeTruthy();
      expect(JSON.parse(veoCreateUpstream!.body).instances[0].image.bytesBase64Encoded).toBe(TINY_PNG_B64);

      // Poll #1 (in_progress 45%)
      const poll1 = await app.inject({ method: 'GET', url: `/v1/videos/${createdVeo.id}` });
      expect(poll1.statusCode).toBe(200);
      expect(poll1.json()).toMatchObject({ id: createdVeo.id, status: 'in_progress', progress: 45, seconds: '6' });

      // Simulate server restart: close & reopen buildApp on the SAME SQLite dbPath -> affinity must survive!
      await app.close();
      app = await buildApp({ dbPath, disableScheduler: true });

      // Poll #2 via admin test endpoint AFTER restart (completed 100%)
      const poll2 = await app.inject({ method: 'GET', url: `/api/test-video/${createdVeo.id}` });
      expect(poll2.statusCode).toBe(200);
      expect(poll2.json()).toMatchObject({ id: createdVeo.id, status: 'completed', progress: 100 });

      // Download binary MP4 content through 302 redirect via /api/test-video/:id/content
      const dlRes = await app.inject({ method: 'GET', url: `/api/test-video/${createdVeo.id}/content` });
      expect(dlRes.statusCode).toBe(200);
      expect(dlRes.headers['content-type']).toContain('video/mp4');
      expect(dlRes.rawPayload.equals(FAKE_MP4_BUF)).toBe(true);

      // Alternate /v1/videos/generations create + poll (task_id affinity)
      const genRes = await app.inject({
        method: 'POST',
        url: '/v1/videos/generations',
        payload: { model: 'kling-v2', prompt: 'Cyberpunk rain' },
      });
      expect(genRes.statusCode).toBe(200);
      expect(genRes.json().task_id).toBe('kling_task_777');

      const genPoll = await app.inject({ method: 'GET', url: '/v1/videos/generations/kling_task_777' });
      expect(genPoll.statusCode).toBe(200);
      expect(genPoll.json().status).toBe('completed');

      // Admin /api/test-model images-edits multipart strips admin fields (channelId/protocol)
      const editMp = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="protocol"\r\n\r\nimages-edits\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="channelId"\r\n\r\ncustom-api\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="accountId"\r\n\r\n${relayAccId}\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\ngpt-image-1\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nadd snow\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="in.png"\r\nContent-Type: image/png\r\n\r\n`),
        TINY_PNG_BUF,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const testEditRes = await app.inject({
        method: 'POST',
        url: '/api/test-model',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: editMp,
      });
      expect(testEditRes.statusCode).toBe(200);
      expect(testEditRes.json().data[0].revised_prompt).toBe('clean_multipart');

      // Custom API per-account test-chat supporting protocol='videos'
      const capiVidTest = await app.inject({
        method: 'POST',
        url: `/api/channels/custom-api/accounts/${gemAccId}/test-chat`,
        payload: { model: 'veo-3.0-generate-001', protocol: 'videos', prompt: 'Sunrise timelapse', seconds: '5' },
      });
      expect(capiVidTest.statusCode).toBe(200);
      expect(capiVidTest.json().ok).toBe(true);
      expect(capiVidTest.json().video?.id?.startsWith('veo_')).toBe(true);
    } finally {
      await app.close();
      await closeServer(mock.server);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports Jimeng (即梦) image/video pod, Doubao block_type=2074 creation_block & ModelScope AIGC catalog preservation (v1.29.0)', async () => {
    process.env.ALLOW_LOCAL_UPSTREAM = '1';

    // 1. Jimeng signing, session parsing & default image/video catalog
    expect(parseJimengSessionInput('sessionid=abc1234567890xyz; other=1').credentials.sessionid).toBe('abc1234567890xyz');
    expect(parseJimengSessionInput('abc1234567890xyz').credentials.sessionid).toBe('abc1234567890xyz');
    expect(signJimengRequest('/mweb/v1/aigc_draft/generate', 1700000000)).toMatch(/^[0-9a-f]{32}$/);
    expect(JIMENG_DEFAULT_MODELS.some((m) => m.modelId === 'jimeng-4.0' && m.capabilities.imageGeneration)).toBe(true);
    expect(JIMENG_DEFAULT_MODELS.some((m) => m.modelId === 'jimeng-video-3.0' && m.capabilities.videoGeneration)).toBe(true);

    // 2. Doubao media models & block_type 2074 creation_block stream parser (image + video)
    expect(DOUBAO_DEFAULT_MODELS.some((m) => m.modelId === 'doubao-seedream' && m.capabilities.imageGeneration)).toBe(true);
    expect(DOUBAO_DEFAULT_MODELS.some((m) => m.modelId === 'doubao-seedance' && m.capabilities.videoGeneration)).toBe(true);
    const dbPod = createDoubaoChannel({ requestJson: async () => ({ status: 200, data: {} }) });
    const dbImgPrep = dbPod.prepareChatRequest(
      { id: 'db1', credentials: { cookieHeader: 'sessionid=db-sess-1', deviceId: '7312345678901234567' } },
      { protocol: 'images', upstreamModel: 'doubao-seedream', body: { prompt: 'A snowy owl', size: '1024x1024' } },
    );
    expect(dbImgPrep.responseAdapter).toBe('stream-to-openai-image');
    expect(JSON.parse(dbImgPrep.body.ext.input_skill).skill_type).toBe(3);
    const dbVidPrep = dbPod.prepareChatRequest(
      { id: 'db1', credentials: { cookieHeader: 'sessionid=db-sess-1', deviceId: '7312345678901234567' } },
      { protocol: 'videos', upstreamModel: 'doubao-seedance', body: { prompt: 'Ocean sunset', seconds: '5' } },
    );
    expect(dbVidPrep.responseAdapter).toBe('stream-to-openai-video');
    expect(JSON.parse(dbVidPrep.body.ext.input_skill).skill_type).toBe(17);

    const ssePayload = [
      'event: STREAM_MSG_NOTIFY\n',
      `data: ${JSON.stringify({
        meta: { message_id: 'm1' },
        content: {
          content_block: [{
            block_type: 2074,
            content: {
              creation_block: {
                creations: [
                  { prompt: 'snowy owl', image: { image_ori: { url: 'https://cdn.byteimg.com/owl.png' } } },
                  { video: { play_url: 'https://cdn.byteimg.com/ocean.mp4', cover_url: 'https://cdn.byteimg.com/cover.jpg', task_id: 'dbv1' } },
                ],
              },
            },
          }],
        },
      })}\n\n`,
      'event: SSE_REPLY_END\ndata: {"end_type":3}\n\n',
    ];
    const events: any[] = [];
    for await (const ev of parseUpstreamStreamToCanonical('doubao-native', (async function* () { for (const s of ssePayload) yield s; })())) {
      events.push(ev);
    }
    expect(events.some((e) => e.type === 'image' && e.url === 'https://cdn.byteimg.com/owl.png')).toBe(true);
    expect(events.some((e) => e.type === 'video' && e.url === 'https://cdn.byteimg.com/ocean.mp4')).toBe(true);

    // 3. ModelScope syncModels preserves curated AIGC image models even when /v1/models omits them
    const msPod = createModelScopeChannel({
      requestJson: async () => ({ status: 200, headers: {}, data: { data: [{ id: 'Qwen/Qwen3.5-27B' }] }, rawText: '{}' }),
    }, 'cn');
    const msSynced = await msPod.syncModels({ id: 'ms1', credentials: { accessToken: 'ms-tok' } });
    expect(msSynced.some((m: any) => m.modelId === 'Qwen/Qwen-Image' && m.capabilities.imageGeneration)).toBe(true);
    expect(msSynced.some((m: any) => m.modelId === 'Tongyi-MAI/Z-Image-Turbo' && m.capabilities.imageGeneration)).toBe(true);
    expect(msSynced.some((m: any) => m.modelId === 'Qwen/Qwen-Image-Edit' && m.capabilities.imageEditing)).toBe(true);

    // 4. Jimeng full Fastify E2E: checkin + balance + async image + async video create/poll/content
    let jmMockBase = '';
    const jmServer = await startMockServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (req.url?.startsWith('/commerce/v1/benefits/user_credit')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ret: '0', data: { credit: { gift_credit: 66, purchase_credit: 0, vip_credit: 20 } } }));
          return;
        }
        if (req.url?.startsWith('/commerce/v1/benefits/credit_receive')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ret: '0', data: { cur_total_credits: 86 } }));
          return;
        }
        if (req.url?.startsWith('/mweb/v1/aigc_draft/generate')) {
          const parsed = JSON.parse(raw || '{}');
          const isVid = String(parsed.draft_content || '').includes('video_base_component');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ret: '0', data: { aigc_data: { history_record_id: isVid ? 'jmhistvid01' : 'jmhistimg01' } } }));
          return;
        }
        if (req.url?.startsWith('/mweb/v1/get_history_by_ids')) {
          const parsed = JSON.parse(raw || '{}');
          const hid = parsed.history_ids?.[0] || '';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (hid === 'jmhistvid01') {
            res.end(JSON.stringify({ ret: '0', data: { jmhistvid01: { status: 50, item_list: [{ video: { transcoded_video: { origin: { video_url: `${jmMockBase}/jm.mp4` } } } }] } } }));
          } else {
            res.end(JSON.stringify({ ret: '0', data: { jmhistimg01: { status: 50, item_list: [{ image: { large_images: [{ image_url: `${jmMockBase}/jm.png` }] } }] } } }));
          }
          return;
        }
        if (req.url === '/jm.mp4') {
          res.writeHead(200, { 'Content-Type': 'video/mp4' });
          res.end(FAKE_MP4_BUF);
          return;
        }
        res.writeHead(404).end('{}');
      });
    });
    jmMockBase = jmServer.baseUrl;

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
      const addRes = await app.inject({
        method: 'POST',
        url: '/api/channels/jimeng/accounts',
        payload: { name: '即梦测试号', credentials: { sessionid: 'jm-sess-mock-123456', baseUrl: jmMockBase } },
      });
      expect(addRes.statusCode).toBe(200);
      const jmAcc = addRes.json().account;

      const jmPod = createJimengChannel({
        requestJson: async (_acc: any, o: any) => {
          const r = await fetch(o.url, { method: o.method, headers: o.headers, body: JSON.stringify(o.body) });
          return { status: r.status, headers: {}, data: await r.json(), rawText: '' };
        },
      });
      const bal = await jmPod.executeActivity('get_balance', { id: jmAcc.id, credentials: { sessionid: 'jm-sess-mock-123456', baseUrl: jmMockBase } });
      expect(bal.success).toBe(true);
      expect(bal.quotaUpdate?.remainCredits).toBe(86);

      // Jimeng /v1/videos create -> poll -> content
      const vCreate = await app.inject({
        method: 'POST',
        url: '/v1/videos',
        payload: { model: 'jimeng-video-3.0', prompt: 'Mountain river drone shot', seconds: '5' },
      });
      expect(vCreate.statusCode).toBe(200);
      expect(vCreate.json().id).toBe('jm_jmhistvid01');

      const vPoll = await app.inject({ method: 'GET', url: '/v1/videos/jm_jmhistvid01' });
      expect(vPoll.statusCode).toBe(200);
      expect(vPoll.json().status).toBe('completed');
      expect(vPoll.json().video_url).toBe(`${jmMockBase}/jm.mp4`);

      const vContent = await app.inject({ method: 'GET', url: '/v1/videos/jm_jmhistvid01/content' });
      expect(vContent.statusCode).toBe(200);
      expect(vContent.rawPayload.equals(FAKE_MP4_BUF)).toBe(true);

      // Verify /jimeng/v1/models exposes both image & video models
      const mRes = await app.inject({ method: 'GET', url: '/jimeng/v1/models' });
      expect(mRes.statusCode).toBe(200);
      const mList = mRes.json().data;
      expect(mList.find((m: any) => m.id === 'jimeng-4.0')?.supports_image_generation).toBe(true);
      expect(mList.find((m: any) => m.id === 'jimeng-video-3.0')?.supports_video_generation).toBe(true);

      // 5. Meta Muse Code native Responses image_generation + edits + syncModels image/video retention
      expect(MUSE_DEFAULT_MODELS.some((m) => m.modelId === 'muse-image' && m.capabilities.imageGeneration && m.capabilities.imageEditing)).toBe(true);
      const musePod = createMuseChannel({
        requestJson: async () => ({
          status: 200,
          headers: {},
          data: {
            data: [
              { id: 'muse-spark-1.3', metadata: { 'muse-code': { name: 'Muse Spark 1.3', modalities: { input: ['text', 'image'], output: ['text'] } } } },
              { id: 'muse-imagine-2', metadata: { 'muse-code': { name: 'Muse Imagine 2', modalities: { input: ['text'], output: ['image'] } } } },
              { id: 'muse-movie-gen', metadata: { 'muse-code': { name: 'Muse Movie Gen', modalities: { input: ['text'], output: ['video'] } } } },
            ],
          },
          rawText: '{}',
        }),
      });
      const museImgPrep = await musePod.prepareChatRequest(
        { id: 'm1', credentials: { apiKey: 'LLM|1|k' } },
        { protocol: 'images-edits', upstreamModel: 'muse-image', body: { prompt: 'Turn into watercolor', size: '1024x1024', image: `data:image/png;base64,${TINY_PNG_B64}` } },
      );
      expect(museImgPrep.responseAdapter).toBe('stream-to-openai-image');
      expect(museImgPrep.upstreamProtocol).toBe('openai-responses');
      expect(museImgPrep.body.tools[0].type).toBe('image_generation');
      expect(museImgPrep.body.input[0].content[0].type).toBe('input_image');

      const museSynced = await musePod.syncModels({ id: 'm1', credentials: { apiKey: 'LLM|1|k' } });
      expect(museSynced.find((m: any) => m.modelId === 'muse-imagine-2')?.capabilities?.imageGeneration).toBe(true);
      expect(museSynced.find((m: any) => m.modelId === 'muse-movie-gen')?.capabilities?.videoGeneration).toBe(true);
      expect(museSynced.some((m: any) => m.modelId === 'muse-image')).toBe(true);
    } finally {
      await app.close();
      await closeServer(jmServer.server);
    }
  });

  it('supports Meta Muse Web (muse.ai) 41st pod: Cookie/WSS parsing, One-Tap + VM wake, live Noise_XX_25519_AESGCM_SHA256 WebSocket Chat, Image & Async Video', async () => {
    // 1. Credential & Cookie rotation helpers
    const p1 = parseMuseAiAuthInput('Cookie: hatch_sess=sess_abc123; __Host-hatch_one_tap=ot_999; hatch_native_auth_device=dev1');
    expect(p1.hasCredential).toBe(true);
    expect(p1.hatchSess).toBe('sess_abc123');
    expect(p1.credentials.hasOneTap).toBe(true);

    const p2 = parseMuseAiAuthInput(JSON.stringify([{ name: 'hatch_sess', value: 'sess_json_456' }, { name: 'hatch_gw', value: 'gw1' }]));
    expect(p2.hasCredential).toBe(true);
    expect(p2.hatchSess).toBe('sess_json_456');

    const p3 = parseMuseAiAuthInput('wss://hatch.metaaivm.com/v1/noise?vm_id=vm_demo_01&auth_token=tok1&notary_token=timeout:1999999999\nhatch_sess=sess_hyb');
    expect(p3.hasCredential).toBe(true);
    expect(p3.vmId).toBe('vm_demo_01');
    expect(p3.hatchSess).toBe('sess_hyb');
    expect(getMuseAiWssExpiry(p3.credentials.wsUrl)).toBe(1999999999000);

    const merged = mergeMuseAiSetCookies('hatch_sess=old_s; datr=abc', ['hatch_sess=; Max-Age=0', 'hatch_sess=new_s; Path=/', 'hatch_vml=v2']);
    expect(merged).toContain('hatch_sess=new_s');
    expect(merged).toContain('hatch_vml=v2');
    expect(merged).toContain('datr=abc');

    expect(MUSE_AI_DEFAULT_MODELS.some((m) => m.modelId === 'muse-ai-chat' && m.capabilities.chat)).toBe(true);
    expect(MUSE_AI_DEFAULT_MODELS.some((m) => m.modelId === 'muse-ai-image' && m.capabilities.imageGeneration && m.capabilities.imageEditing)).toBe(true);
    expect(MUSE_AI_DEFAULT_MODELS.some((m) => m.modelId === 'muse-ai-video' && m.capabilities.videoGeneration)).toBe(true);

    // 2. Real loopback HTTP + RFC 6455 WebSocket + Noise_XX_25519_AESGCM_SHA256 Responder mock
    let sessionStep = 0;
    let oneTapDone = false;
    let wokeVm = false;
    const wc = globalThis.crypto;

    function buildWsServerFrame(payload: Buffer): Buffer {
      const len = payload.length;
      if (len < 126) return Buffer.concat([Buffer.from([0x82, len]), payload]);
      if (len < 65536) {
        const h = Buffer.alloc(4);
        h[0] = 0x82; h[1] = 126; h.writeUInt16BE(len, 2);
        return Buffer.concat([h, payload]);
      }
      const h = Buffer.alloc(10);
      h[0] = 0x82; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2);
      return Buffer.concat([h, payload]);
    }

    function encodeSvcResp(streamId: bigint, status: number, bodyStr: string, endBody = true, isChunk = false): Uint8Array {
      const bodyBytes = new TextEncoder().encode(bodyStr);
      let sf: Uint8Array;
      if (isChunk) {
        const bc = Buffer.concat([
          Buffer.from(writeBytesField(1, bodyBytes)),
          ...(endBody ? [Buffer.from(writeVarintField(2, 1))] : []),
        ]);
        sf = Buffer.concat([Buffer.from(writeVarintField(1, streamId)), Buffer.from(writeBytesField(4, bc))]);
      } else {
        const ar = Buffer.concat([
          Buffer.from(writeVarintField(1, status)),
          Buffer.from(writeBytesField(3, bodyBytes)),
          ...(endBody ? [Buffer.from(writeVarintField(4, 1))] : []),
        ]);
        sf = Buffer.concat([Buffer.from(writeVarintField(1, streamId)), Buffer.from(writeBytesField(3, ar))]);
      }
      return Buffer.from(writeBytesField(1, sf));
    }

    const museServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const url = req.url || '';
        const cookie = String(req.headers.cookie || '');
        if (url.startsWith('/api/session')) {
          sessionStep++;
          if (cookie.includes('hatch_sess=expired_sess') && !oneTapDone) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'unauthorized' }));
            return;
          }
          if (!wokeVm && sessionStep === 2) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ status: 'assigned', vm_id: 'vm_muse_test', vm_name: 'vm_muse_test', vm_state: 'SLEEPING', endpoint_url: 'wss://vm_muse_test.metaaivm.com/' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'hatch_vml=fresh_vml; Path=/' });
          res.end(JSON.stringify({ status: 'assigned', vm_id: 'vm_muse_test', vm_name: 'vm_muse_test', vm_state: 'RUNNING', endpoint_url: 'wss://vm_muse_test.metaaivm.com/' }));
          return;
        }
        if (url === '/api/auth/native/restart') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ csrf_token: 'csrf_test_1', saved_accounts: [{ saved_account_id: 'sa_1', one_tap_available: true, display_label: 'demo@muse.ai' }] }));
          return;
        }
        if (url === '/api/auth/native/one-tap-login') {
          oneTapDone = true;
          res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': ['hatch_sess=renewed_sess_ok; Path=/', '__Host-hatch_one_tap=ot_rotated; Path=/'] });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (url === '/api/hatch/vm/wake') {
          wokeVm = true;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (url === '/api/hatch/token') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ token: 's0:mock_hatch_tok', notary_token: 'timeout:1999999999' }));
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    });

    // Attach real Noise_XX_25519_AESGCM_SHA256 WebSocket responder
    const wsSockets = new Set<any>();
    museServer.on('upgrade', (req, socket) => {
      wsSockets.add(socket);
      socket.once('close', () => wsSockets.delete(socket));
      const wsKey = String(req.headers['sec-websocket-key'] || '');
      const accept = crypto.createHash('sha1').update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );

      let buf = Buffer.alloc(0);
      let phase = 1;
      const sym = new NoiseSymmetricState();
      let rePair: any = null;
      let rsPair: any = null;
      let clientE: Uint8Array | null = null;
      let recvCipher: any = null;
      let sendCipher: any = null;
      let subStreamId = 1n;
      let chunkSeq = 100n;
      let q = Promise.resolve();

      const sendEncrypted = async (svcResp: Uint8Array) => {
        const frame = encodeNoiseTransportFrame(chunkSeq++, 0, 1, svcResp);
        const enc = await sendCipher.encryptWithAd(new Uint8Array(0), frame);
        socket.write(buildWsServerFrame(Buffer.from(enc)));
      };

      const handleClientMessage = async (payload: Buffer) => {
        const u8 = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
        if (phase === 1) {
          await sym.initialize();
          clientE = new Uint8Array(u8.subarray(0, 32));
          await sym.mixHash(clientE);
          await sym.decryptAndHash(u8.subarray(32)); // client nonce
          rePair = await wc.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
          rsPair = await wc.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
          const rePub = new Uint8Array(await wc.subtle.exportKey('raw', rePair.publicKey));
          const rsPub = new Uint8Array(await wc.subtle.exportKey('raw', rsPair.publicKey));
          await sym.mixHash(rePub);
          const cPubKey = await wc.subtle.importKey('raw', clientE, { name: 'X25519' }, false, []);
          const ee = new Uint8Array(await wc.subtle.deriveBits({ name: 'X25519', public: cPubKey }, rePair.privateKey, 256));
          await sym.mixKey(ee);
          const encRs = await sym.encryptAndHash(rsPub);
          const es = new Uint8Array(await wc.subtle.deriveBits({ name: 'X25519', public: cPubKey }, rsPair.privateKey, 256));
          await sym.mixKey(es);
          const encPayload = await sym.encryptAndHash(new Uint8Array(0));
          const msg2 = Buffer.concat([Buffer.from(rePub), Buffer.from(encRs), Buffer.from(encPayload)]);
          socket.write(buildWsServerFrame(msg2));
          phase = 2;
          return;
        }
        if (phase === 2) {
          const clientS = await sym.decryptAndHash(u8.subarray(0, 48));
          const cSKey = await wc.subtle.importKey('raw', clientS, { name: 'X25519' }, false, []);
          const se = new Uint8Array(await wc.subtle.deriveBits({ name: 'X25519', public: cSKey }, rePair.privateKey, 256));
          await sym.mixKey(se);
          await sym.decryptAndHash(u8.subarray(48));
          const [c1, c2] = await sym.split();
          // Initiator sends with c1 and receives with c2; responder receives with c1 and sends with c2
          recvCipher = c1;
          sendCipher = c2;
          phase = 3;
          return;
        }
        const dec = await recvCipher.decryptWithAd(new Uint8Array(0), u8);
        const tf = decodeProtoFields(dec);
        const rawSvcReq = tf.find((f) => f.fieldNum === 4)?.value;
        if (!rawSvcReq) return;
        const srFields = decodeProtoFields(rawSvcReq);
        const sfBytes = srFields.find((f) => f.fieldNum === 2)?.value;
        if (!sfBytes) return;
        const sf = decodeProtoFields(sfBytes);
        const streamId = (sf.find((f) => f.fieldNum === 1)?.value ?? 1n) as bigint;
        const reqBytes = sf.find((f) => f.fieldNum === 2)?.value;
        if (!reqBytes) return;
        const ar = decodeProtoFields(reqBytes);
        const reqPath = new TextDecoder().decode(ar.find((f) => f.fieldNum === 2)?.value || new Uint8Array(0));
        const bodyRaw = new TextDecoder().decode(ar.find((f) => f.fieldNum === 4)?.value || new Uint8Array(0));
        const body = bodyRaw ? JSON.parse(bodyRaw) : {};

        if (reqPath === '/chat/subscribe') {
          subStreamId = streamId;
          await sendEncrypted(encodeSvcResp(streamId, 200, JSON.stringify({ status: 'ok' }) + '\n', false, false));
          return;
        }
        if (reqPath === '/chat/stream') {
          const sid = body.session_id || 's1';
          const textItem = (body.items || []).find((it: any) => it.type === 'text');
          const pText = String(textItem?.text || '');
          await sendEncrypted(encodeSvcResp(streamId, 200, JSON.stringify({ session_id: sid, ok: true }), true, false));
          if (pText.includes('图片') || pText.toLowerCase().includes('image')) {
            await sendEncrypted(encodeSvcResp(subStreamId, 200, JSON.stringify({
              event: 'delta.presentation',
              payload: { session_id: sid, kind: 'image', data: { images: [{ path: 'sandbox://workspace/out/muse_img.png', mime: 'image/png' }] } },
            }) + '\n', false, true));
          } else if (pText.includes('视频') || pText.toLowerCase().includes('video')) {
            await sendEncrypted(encodeSvcResp(subStreamId, 200, JSON.stringify({
              event: 'delta.presentation',
              payload: { session_id: sid, kind: 'video', data: { videos: [{ path: 'sandbox://workspace/out/muse_vid.mp4', mime: 'video/mp4' }] } },
            }) + '\n', false, true));
          } else {
            await sendEncrypted(encodeSvcResp(subStreamId, 200, JSON.stringify({
              event: 'delta.text_append',
              payload: { session_id: sid, text: 'Hello from ' },
            }) + '\n', false, true));
            await sendEncrypted(encodeSvcResp(subStreamId, 200, JSON.stringify({
              event: 'delta.text_append',
              payload: { session_id: sid, text: 'Muse.ai Noise!' },
            }) + '\n', false, true));
            await sendEncrypted(encodeSvcResp(subStreamId, 200, JSON.stringify({
              event: 'delta.message_done',
              payload: { session_id: sid, status: 'completed' },
            }) + '\n', false, true));
          }
          return;
        }
        if (reqPath === '/fs/read') {
          const isVid = String(body.path || '').endsWith('.mp4');
          const dataBuf = isVid ? FAKE_MP4_BUF : TINY_PNG_BUF;
          await sendEncrypted(encodeSvcResp(streamId, 200, JSON.stringify({
            ok: true,
            result: { data_base64: dataBuf.toString('base64'), len: dataBuf.length, eof: true },
          }), true, false));
          return;
        }
        await sendEncrypted(encodeSvcResp(streamId, 200, JSON.stringify({ ok: true, result: { deleted: true } }), true, false));
      };

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const b0 = buf[0];
          const b1 = buf[1];
          const opcode = b0 & 0x0f;
          const masked = Boolean(b1 & 0x80);
          let len = b1 & 0x7f;
          let off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
          const mLen = masked ? 4 : 0;
          if (buf.length < off + mLen + len) return;
          const raw = Buffer.from(buf.subarray(off + mLen, off + mLen + len));
          if (masked) {
            const mask = buf.subarray(off, off + 4);
            for (let i = 0; i < len; i++) raw[i] ^= mask[i & 3];
          }
          buf = buf.subarray(off + mLen + len);
          if (opcode === 0x8) { socket.destroy(); return; }
          if (opcode === 0x9) { socket.write(Buffer.from([0x8a, 0x00])); continue; }
          if (opcode === 0x1 || opcode === 0x2) {
            q = q.then(() => handleClientMessage(raw)).catch(() => {});
          }
        }
      });
    });

    await new Promise<void>((resolve) => museServer.listen(0, '127.0.0.1', () => resolve()));
    const mPort = (museServer.address() as any).port;
    const mockHttpBase = `http://127.0.0.1:${mPort}`;
    const mockWsBase = `ws://127.0.0.1:${mPort}/v1/noise`;

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
      const addRes = await app.inject({
        method: 'POST',
        url: '/api/channels/muse-ai/accounts',
        payload: {
          name: 'MuseWeb 测试号',
          credentials: {
            cookieHeader: 'hatch_sess=expired_sess; __Host-hatch_one_tap=ot_init_1',
            baseUrl: mockHttpBase,
            wsEndpointOverride: mockWsBase,
          },
        },
      });
      expect(addRes.statusCode).toBe(200);
      const maAcc = addRes.json().account;

      // Test keepalive activity: triggers 401 -> One-Tap silent renewal -> VM wake -> RUNNING!
      const actRes = await app.inject({
        method: 'POST',
        url: '/api/channels/muse-ai/activities/keepalive/run',
        payload: { accountId: maAcc.id },
      });
      expect(actRes.statusCode).toBe(200);
      const actPayload = actRes.json().result ?? actRes.json();
      expect(actPayload.success).toBe(true);
      expect(actPayload.message).toContain('One-Tap 已免密续签');
      expect(oneTapDone).toBe(true);
      expect(wokeVm).toBe(true);

      // Test /muse-ai/v1/models flags
      const mRes = await app.inject({ method: 'GET', url: '/muse-ai/v1/models' });
      expect(mRes.statusCode).toBe(200);
      const mData = mRes.json().data;
      expect(mData.find((m: any) => m.id === 'muse-ai-image')?.supports_image_generation).toBe(true);
      expect(mData.find((m: any) => m.id === 'muse-ai-image')?.supports_image_editing).toBe(true);
      expect(mData.find((m: any) => m.id === 'muse-ai-video')?.supports_video_generation).toBe(true);

      // Test real end-to-end Noise_XX WebSocket Chat (non-stream JSON)
      const chatRes = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: { model: 'muse-ai-chat', stream: false, messages: [{ role: 'user', content: 'Say hello' }] },
      });
      expect(chatRes.statusCode).toBe(200);
      expect(chatRes.json().choices[0].message.content).toBe('Hello from Muse.ai Noise!');

      // Test real end-to-end Noise_XX WebSocket Image Generation -> /fs/read -> b64_json
      const imgRes = await app.inject({
        method: 'POST',
        url: '/v1/images/generations',
        payload: { model: 'muse-ai-image', prompt: 'A glowing paper lantern in Kyoto', size: '1024x1024' },
      });
      expect(imgRes.statusCode).toBe(200);
      expect(imgRes.json().data[0].b64_json).toBe(TINY_PNG_B64);

      // Test real end-to-end Noise_XX WebSocket Async Video -> poll -> MP4 content
      const vidCreate = await app.inject({
        method: 'POST',
        url: '/v1/videos',
        payload: { model: 'muse-ai-video', prompt: 'Ocean waves at sunrise', seconds: '6', size: '1280x720' },
      });
      expect(vidCreate.statusCode).toBe(200);
      const vidId = vidCreate.json().id;
      expect(vidId).toMatch(/^ma_[a-f0-9]+$/);

      let polled: any = null;
      for (let i = 0; i < 30; i++) {
        const p = await app.inject({ method: 'GET', url: `/v1/videos/${vidId}` });
        polled = p.json();
        if (polled.status === 'completed' || polled.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(polled?.status).toBe('completed');

      const vidContent = await app.inject({ method: 'GET', url: `/v1/videos/${vidId}/content` });
      expect(vidContent.statusCode).toBe(200);
      expect(vidContent.rawPayload.equals(FAKE_MP4_BUF)).toBe(true);
    } finally {
      for (const s of wsSockets) { try { s.destroy(); } catch {} }
      await app.close();
      await closeServer(museServer);
    }
  });

  it('supports Codex GPT Image 2 (/v1/images/generations & multipart /edits via Responses image_generation) and exposes usable media models on /v1/models alongside global routes (v1.31.0)', async () => {
    process.env.ALLOW_LOCAL_UPSTREAM = '1';
    expect(CODEX_DEFAULT_MODELS.some((m) => m.modelId === 'gpt-image-2-codex' && m.capabilities.imageGeneration && m.capabilities.imageEditing)).toBe(true);
    expect(CODEX_IMAGE_MODEL.aliases).toContain('gpt-image-2');

    const capturedBodies: any[] = [];
    const codexSrv = await startMockServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if ((req.url || '').startsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ models: [{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', supported_in_api: true }] }));
          return;
        }
        if ((req.url || '').endsWith('/responses')) {
          const parsed = JSON.parse(raw || '{}');
          capturedBodies.push(parsed);
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'image_generation_call', id: 'ig_codex_1', status: 'in_progress' } })}\n\n`);
          res.write(`event: response.image_generation_call.completed\ndata: ${JSON.stringify({ type: 'response.image_generation_call.completed', output_index: 0, item_id: 'ig_codex_1' })}\n\n`);
          res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'image_generation_call', id: 'ig_codex_1', status: 'completed', output_format: 'png', revised_prompt: 'A crisp red circle on white', result: TINY_PNG_B64 } })}\n\n`);
          res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_cx1', status: 'completed', usage: { input_tokens: 40, output_tokens: 515, total_tokens: 555 } } })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    });

    const app = await buildApp({ dbPath: ':memory:', disableScheduler: true });
    try {
      // Seed a Codex account pointing at our mock Codex Responses endpoint
      const addCodex = await app.inject({
        method: 'POST',
        url: '/api/channels/codex/accounts',
        payload: {
          name: 'Codex-Img-Test',
          credentials: {
            accessToken: 'eyJhbGciOiJub25lIn0.eyJleHAiOjE5OTk5OTk5OTl9.',
            endpoint: codexSrv.baseUrl,
            planType: 'pro',
          },
        },
      });
      expect(addCodex.statusCode).toBe(200);
      const codexAcc = addCodex.json().account;

      // Also add a global chat route so allRoutes.length > 0 — /v1/models must STILL expose usable Codex image model!
      const routeRes = await app.inject({
        method: 'POST',
        url: '/api/global-router/routes',
        payload: {
          unifiedModel: 'my-chat-route',
          displayName: 'My Chat Route',
          enabled: true,
          targets: [{ channelId: 'codex', upstreamModel: 'gpt-6.1-sol', priority: 1, enabled: true }],
        },
      });
      expect(routeRes.statusCode).toBe(200);

      // 1. Standard GET /v1/models (WITHOUT ?includeChannels=1) surfaces both global route AND usable dedicated media models
      const listRes = await app.inject({ method: 'GET', url: '/v1/models' });
      expect(listRes.statusCode).toBe(200);
      const ids = listRes.json().data.map((m: any) => m.id);
      expect(ids).toContain('my-chat-route');
      expect(ids).toContain('gpt-image-2-codex');
      expect(ids).not.toContain('jimeng-4.0'); // 0 accounts on jimeng -> stays hidden
      expect(ids).not.toContain('gpt-6-luna'); // chat channel models stay hidden unless ?includeChannels=1
      const cxModelMeta = listRes.json().data.find((m: any) => m.id === 'gpt-image-2-codex');
      expect(cxModelMeta?.supports_image_generation).toBe(true);
      expect(cxModelMeta?.supports_image_editing).toBe(true);

      // 2. syncModels preserves gpt-image-2-codex even when upstream /models only returns chat slugs
      const syncRes = await app.inject({ method: 'POST', url: '/api/channels/codex/models/sync', payload: { accountId: codexAcc.id } });
      expect(syncRes.statusCode).toBe(200);
      const chModels = await app.inject({ method: 'GET', url: '/codex/v1/models' });
      expect(chModels.json().data.some((m: any) => m.id === 'gpt-image-2-codex' && m.supports_image_generation)).toBe(true);

      // 3. POST /v1/images/generations with model: 'gpt-image-2-codex' (and alias 'gpt-image-2') -> real PNG b64_json
      const genRes = await app.inject({
        method: 'POST',
        url: '/v1/images/generations',
        payload: { model: 'gpt-image-2-codex', prompt: 'Draw a red circle', size: '1792x1024', quality: 'hd' },
      });
      expect(genRes.statusCode).toBe(200);
      expect(genRes.json().data[0].b64_json).toBe(TINY_PNG_B64);
      expect(genRes.json().data[0].revised_prompt).toBe('A crisp red circle on white');
      expect(capturedBodies[0].tools[0]).toMatchObject({ type: 'image_generation', size: '1536x1024', quality: 'high', output_format: 'png' });

      // 4. POST /v1/images/edits (JSON base64 reference) -> includes input_image in Codex Responses input
      const editRes = await app.inject({
        method: 'POST',
        url: '/v1/images/edits',
        payload: { model: 'gpt-image-2', prompt: 'Turn circle blue', image: `data:image/png;base64,${TINY_PNG_B64}` },
      });
      expect(editRes.statusCode).toBe(200);
      expect(editRes.json().data[0].b64_json).toBe(TINY_PNG_B64);
      const userMsg = capturedBodies[1].input.find((x: any) => x.role === 'user');
      expect(userMsg.content.some((p: any) => p.type === 'input_image')).toBe(true);
    } finally {
      await app.close();
      await closeServer(codexSrv.server);
    }
  });
});
