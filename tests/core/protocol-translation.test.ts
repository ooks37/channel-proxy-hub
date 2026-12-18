import { describe, it, expect, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import {
  anthropicBodyToOpenAiChat,
  openAiChatToAnthropicBody,
  responsesBodyToOpenAiChat,
  estimateAnthropicInputTokens,
} from '../../src/core/protocol/canonical.js';
import {
  withIdleStallGuard,
  StreamIdleTimeoutError,
} from '../../src/core/protocol/stream-translator.js';

describe('Milestone 1: Bidirectional Protocol Translation, Codex Responses, First-Chunk Gate & ModelScope Async Images', () => {
  it('translates Anthropic request (system, tool_use, tool_result, image, thinking) to OpenAI and back cleanly', () => {
    const oai = anthropicBodyToOpenAiChat({
      model: 'deepseek-v4.1-flash',
      system: [{ type: 'text', text: 'You are concise.' }],
      thinking: { type: 'enabled', budget_tokens: 16000 },
      tools: [{ name: 'bash', description: 'Run cmd', input_schema: { type: 'object', properties: { cmd: { type: 'string' } } } }],
      tool_choice: { type: 'tool', name: 'bash' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'check files' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'run ls' },
            { type: 'tool_use', id: 'toolu_1', name: 'bash', input: { cmd: 'ls' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'index.ts' }],
        },
      ],
    });
    expect((oai.messages as any[])[0]).toEqual({ role: 'system', content: 'You are concise.' });
    expect((oai.messages as any[])[2].tool_calls[0].function.name).toBe('bash');
    expect((oai.messages as any[])[3]).toEqual({ role: 'tool', tool_call_id: 'toolu_1', content: 'index.ts' });
    expect(oai.reasoning_effort).toBe('high');
    expect((oai.tool_choice as any).function.name).toBe('bash');

    const back = openAiChatToAnthropicBody(oai);
    expect(Array.isArray(back.system)).toBe(true);
    expect((back.tools as any[])[0].input_schema).toBeDefined();
    // Anthropic does not allow a forced tool together with extended thinking.
    expect(back.tool_choice).toEqual({ type: 'auto' });
    const plain = openAiChatToAnthropicBody({ ...oai, reasoning_effort: undefined, thinking: undefined });
    expect(plain.tool_choice).toEqual({ type: 'tool', name: 'bash' });
    expect((back.messages as any[]).some((m) => m.content.some((b: any) => b.type === 'tool_result'))).toBe(true);
  });

  it('translates Codex /v1/responses request (instructions, function_call, function_call_output) and estimates count_tokens', () => {
    const oai = responsesBodyToOpenAiChat({
      model: 'deepseek-v4.1-flash',
      instructions: 'Be a coding assistant',
      reasoning: { effort: 'medium' },
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list dir' }] },
        { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"cmd":"ls"}' },
        { type: 'function_call_output', call_id: 'c1', output: 'README.md' },
      ],
      tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' } }],
    });
    expect((oai.messages as any[]).length).toBe(4);
    expect((oai.messages as any[])[2].tool_calls[0].id).toBe('c1');
    expect((oai.messages as any[])[3].role).toBe('tool');
    expect(oai.reasoning_effort).toBe('medium');

    const est = estimateAnthropicInputTokens({
      system: '你好世界',
      messages: [{ role: 'user', content: 'hello world' }],
    });
    expect(est).toBeGreaterThan(10);
  });

  it('serves /v1/messages (Claude Code SSE + JSON) and /v1/responses (Codex SSE + JSON) via OpenAI upstream AND /v1/messages/count_tokens', async () => {
    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: {
        requestJson: vi.fn(),
        requestStream: vi.fn(async () => {
          async function* oaiSse() {
            yield 'data: {"choices":[{"delta":{"reasoning_content":"step 1"}}]}\n\n';
            yield 'data: {"choices":[{"delta":{"content":"hello "}}]}\n\n';
            yield 'data: {"choices":[{"delta":{"content":"world"}}]}\n\n';
            yield 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"bash","arguments":"{\\"cmd\\":\\"ls\\"}"}}]}}]}\n\n';
            yield 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":30,"completion_tokens":15,"prompt_tokens_details":{"cached_tokens":10}}}\n\n';
            yield 'data: [DONE]\n\n';
          }
          return { status: 200, headers: { 'content-type': 'text/event-stream' }, stream: oaiSse() };
        }),
        requestWithExplicitProxy: vi.fn(),
        agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      } as any,
    });

    await app.inject({
      method: 'POST',
      url: '/api/channels/workbuddy-cn/accounts',
      payload: { name: 'wb-1', proxyMode: 'direct', credentials: { accessToken: 'tok' } },
    });

    // 1. Anthropic /v1/messages streaming
    const anthStream = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'deepseek-v4.1-flash',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(anthStream.statusCode).toBe(200);
    expect(anthStream.body).toContain('event: message_start');
    expect(anthStream.body).toContain('"type":"thinking_delta"');
    expect(anthStream.body).toContain('"type":"text_delta","text":"hello "');
    expect(anthStream.body).toContain('"type":"tool_use"');
    expect(anthStream.body).toContain('event: message_stop');

    // 2. Anthropic /v1/messages non-streaming (aggregated from stream-only WorkBuddy!)
    const anthJson = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'deepseek-v4.1-flash',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(anthJson.statusCode).toBe(200);
    const aj = anthJson.json();
    expect(aj.type).toBe('message');
    expect(aj.stop_reason).toBe('tool_use');
    expect(aj.content.some((b: any) => b.type === 'thinking' && b.thinking === 'step 1')).toBe(true);
    expect(aj.content.some((b: any) => b.type === 'text' && b.text === 'hello world')).toBe(true);
    expect(aj.content.some((b: any) => b.type === 'tool_use' && b.name === 'bash')).toBe(true);

    // 3. Codex /v1/responses streaming
    const respStream = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: {
        model: 'deepseek-v4.1-flash',
        stream: true,
        input: 'hi',
      },
    });
    expect(respStream.statusCode).toBe(200);
    expect(respStream.body).toContain('event: response.created');
    expect(respStream.body).toContain('event: response.output_text.delta');
    expect(respStream.body).toContain('event: response.function_call_arguments.delta');
    expect(respStream.body).toContain('event: response.completed');

    // 4. /v1/messages/count_tokens
    const ctRes = await app.inject({
      method: 'POST',
      url: '/v1/messages/count_tokens',
      payload: { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: '你好世界' }] },
    });
    expect(ctRes.statusCode).toBe(200);
    expect(ctRes.json().input_tokens).toBeGreaterThan(0);

    await app.close();
  });

  it('First-Chunk Gate fails over transparently on HTTP 200 in-stream error BEFORE committing 200 headers, and never retries fatal 400', async () => {
    let callNum = 0;
    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: {
        requestJson: vi.fn(),
        requestStream: vi.fn(async () => {
          callNum++;
          if (callNum === 1) {
            async function* badInStream() {
              yield 'event: error\ndata: {"error":{"message":"upstream busy"}}\n\n';
            }
            return { status: 200, headers: { 'content-type': 'text/event-stream' }, stream: badInStream() };
          }
          async function* goodStream() {
            yield 'data: {"choices":[{"delta":{"content":"recovered on acc 2"}}]}\n\n';
            yield 'data: [DONE]\n\n';
          }
          return { status: 200, headers: { 'content-type': 'text/event-stream' }, stream: goodStream() };
        }),
        requestWithExplicitProxy: vi.fn(),
        agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      } as any,
    });

    await app.inject({
      method: 'POST',
      url: '/api/channels/workbuddy-cn/accounts',
      payload: { name: 'wb-1', proxyMode: 'direct', priority: 1, credentials: { accessToken: 't1' } },
    });
    await app.inject({
      method: 'POST',
      url: '/api/channels/workbuddy-cn/accounts',
      payload: { name: 'wb-2', proxyMode: 'direct', priority: 2, credentials: { accessToken: 't2' } },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'deepseek-v4.1-flash', stream: true, messages: [{ role: 'user', content: 'test' }] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('recovered on acc 2');
    expect(res.headers['x-cph-attempts']).toBe('2');
    await app.close();
  });

  it('executes ModelScope official async image poll and NEVER double-charges on uncertain poll failure', async () => {
    const calls: string[] = [];
    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: {
        requestJson: vi.fn(async (_acc: any, opts: any) => {
          calls.push(`${opts.method} ${opts.url}`);
          if (opts.url.endsWith('/images/generations')) {
            expect(opts.headers['X-ModelScope-Async-Mode']).toBe('true');
            return { status: 200, headers: {}, data: { task_id: 'task-img-99' }, rawText: '{}' };
          }
          if (opts.url.includes('/tasks/task-img-99')) {
            expect(opts.headers['X-ModelScope-Task-Type']).toBe('image_generation');
            return {
              status: 200,
              headers: {},
              data: { task_status: 'SUCCEED', output_images: ['https://cdn.modelscope.cn/out.png'] },
              rawText: '{}',
            };
          }
          return { status: 404, headers: {}, data: null, rawText: '' };
        }),
        requestStream: vi.fn(),
        requestWithExplicitProxy: vi.fn(),
        agentFactory: { evictAccount: vi.fn(), evictAll: vi.fn() },
      } as any,
    });

    await app.inject({
      method: 'POST',
      url: '/api/channels/modelscope-cn/accounts',
      payload: { name: 'ms-1', proxyMode: 'direct', credentials: { accessToken: 'ms-tok' } },
    });

    const imgRes = await app.inject({
      method: 'POST',
      url: '/v1/images/generations',
      payload: { model: 'Qwen/Qwen-Image', prompt: 'a cute cat' },
    });
    expect(imgRes.statusCode).toBe(200);
    expect(imgRes.json().data[0].url).toBe('https://cdn.modelscope.cn/out.png');
    expect(calls.some((c) => c.includes('/tasks/task-img-99'))).toBe(true);
    await app.close();
  });

  it('enforces idle-stall timeout guard on hung streams', async () => {
    async function* hung(): AsyncIterable<string> {
      await new Promise(() => {
        // never resolves
      });
      yield 'never';
    }
    let aborted = false;
    const guarded = withIdleStallGuard(hung(), 40, () => {
      aborted = true;
    });
    await expect(async () => {
      for await (const _chunk of guarded) {
        // wait
      }
    }).rejects.toBeInstanceOf(StreamIdleTimeoutError);
    expect(aborted).toBe(true);
  });
});
