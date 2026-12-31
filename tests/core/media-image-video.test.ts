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
});
