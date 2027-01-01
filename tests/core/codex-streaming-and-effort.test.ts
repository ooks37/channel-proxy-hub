import { describe, expect, it } from 'vitest';
import { toCodexBackendBody } from '../../src/channels/codex/body.js';
import { createCodexChannel, CODEX_DEFAULT_MODELS } from '../../src/channels/codex/index.js';
import { createCustomApiChannel } from '../../src/channels/custom-api/index.js';
import { createPhanthyWorkChannel } from '../../src/channels/phanthy-work/index.js';
import { extractResponsesCustomToolNames, responsesBodyToOpenAiChat } from '../../src/core/protocol/canonical.js';
import {
    aggregateCanonicalStreamToJson,
    openGatedCanonicalStream,
    parseUpstreamStreamToCanonical,
    formatCanonicalStreamForClient,
} from '../../src/core/protocol/stream-translator.js';
import { computeOutputTps } from '../../src/db/repos/stats-repo.js';

describe('Codex streaming fast-release, service_tier, max effort & accurate TPS', () => {
    it('preserves max/ultra/persistent effort, service_tier priority/fast, and reasoning.summary in Codex backend body', () => {
        const res1 = toCodexBackendBody(
            {
                model: 'gpt-6.3-astra',
                input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
                reasoning: { effort: 'max', summary: 'detailed' },
                service_tier: 'priority',
            },
            { model: 'gpt-6.3-astra' },
        );
        expect(res1.body.reasoning).toEqual({ effort: 'max', summary: 'detailed' });
        expect(res1.body.service_tier).toBe('priority');

        const res2 = toCodexBackendBody(
            {
                model: 'gpt-6.3-astra',
                input: 'hello',
                service_tier: 'fast',
            },
            { model: 'gpt-6.3-astra', effort: 'persistent' },
        );
        expect(res2.body.reasoning).toEqual({ effort: 'persistent', summary: 'auto' });
        expect(res2.body.service_tier).toBe('priority');

        const res3 = toCodexBackendBody(
            {
                model: 'gpt-6.3-astra',
                input: 'hello',
                service_tier: 'unknown_bogus',
            },
            { model: 'gpt-6.3-astra', effort: 'max' },
        );
        expect(res3.body.service_tier).toBeUndefined();
        expect(res3.body.reasoning).toEqual({ effort: 'max', summary: 'auto' });
    });

    it('passes service_tier and max effort cleanly through Codex, Custom API, and PhanthyWork prepareChatRequest', async () => {
        const fakeTransport = { requestJson: async () => ({ status: 200, data: {} }), requestStream: async () => ({ status: 200 }) };
        const codexPod = createCodexChannel(fakeTransport);
        const codexPrep = await codexPod.prepareChatRequest(
            { id: 'cx-1', credentials: { accessToken: 'tok', installationId: 'inst-1' } },
            {
                model: 'gpt-6.3-astra',
                upstreamModel: 'gpt-6.3-astra',
                rawProtocol: 'responses',
                rawBody: {
                    model: 'gpt-6.3-astra',
                    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'test' }] }],
                    reasoning: { effort: 'max', summary: 'concise' },
                    service_tier: 'priority',
                    stream: true,
                },
                body: { model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'test' }], reasoning_effort: 'max' },
                stream: true,
            },
        );
        expect(codexPrep.body.reasoning).toEqual({ effort: 'max', summary: 'concise' });
        expect(codexPrep.body.service_tier).toBe('priority');

        const customPod = createCustomApiChannel(fakeTransport);
        const customPrep = await customPod.prepareChatRequest(
            { id: 'ca-1', credentials: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', upstreamProtocol: 'openai-responses' } },
            {
                model: 'gpt-6.3-astra',
                upstreamModel: 'gpt-6.3-astra',
                rawProtocol: 'responses',
                rawBody: { model: 'gpt-6.3-astra', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }], stream: true },
                body: { model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'max' },
                applyReasoningOverrideToRaw: true,
                stream: true,
            },
        );
        expect(customPrep.body.reasoning?.effort).toBe('max');

        const phanthyPod = createPhanthyWorkChannel(fakeTransport);
        const phanthyPrep = await phanthyPod.prepareChatRequest(
            { id: 'pw-1', credentials: { accessToken: 'tok-pw' } },
            {
                model: 'gpt-6.3-astra',
                upstreamModel: 'gpt-6.3-astra',
                body: { model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'max' },
                stream: true,
            },
        );
        expect(phanthyPrep.body.reasoning?.effort).toBe('max');
    });

    it('releases openGatedCanonicalStream immediately on response.created when releaseOnUpstreamAccepted=true while keeping default strict', async () => {
        let releaseText!: () => void;
        const textReady = new Promise<void>((r) => { releaseText = r; });

        async function* slowReasoningStream() {
            yield 'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}\n\n';
            await textReady;
            yield 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello"}\n\n';
            yield 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":10,"output_tokens":5}}}\n\n';
        }

        const canonical = parseUpstreamStreamToCanonical('openai-responses', slowReasoningStream());
        // Must resolve immediately upon response.created WITHOUT waiting for textReady!
        const gated = await openGatedCanonicalStream(canonical, { releaseOnUpstreamAccepted: true });
        releaseText();

        let text = '';
        const frames: string[] = [];
        for await (const frame of formatCanonicalStreamForClient('responses', gated.stream, 'gpt-6.3-astra')) {
            frames.push(frame);
            if (frame.includes('"delta":"hello"')) text += 'hello';
        }
        expect(text).toBe('hello');
        expect(frames.some((f) => f.includes('response.created'))).toBe(true);
        expect(frames.some((f) => f.includes('response.completed'))).toBe(true);

        // Default strict mode still rejects an upstream that only emits response.created and closes empty
        async function* emptyCreatedOnly() {
            yield 'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_empty","status":"in_progress"}}\n\n';
        }
        await expect(
            openGatedCanonicalStream(parseUpstreamStreamToCanonical('openai-responses', emptyCreatedOnly())),
        ).rejects.toThrow();
    });

    it('prevents bogus 2000-4000+ t/s spikes in computeOutputTps caused by hidden pre-TTFT reasoning', () => {
        // Hidden reasoning burst: 362 tokens total, ttft=9438ms, total=9522ms (decodeMs=84ms -> would be 4309.5 t/s!)
        expect(computeOutputTps(362, 9522, 9438)).toBe(38.0);
        // Normal stream after fast response.created TTFT: 362 tokens, ttft=746ms, total=9522ms -> 41.2 t/s
        expect(computeOutputTps(362, 9522, 746)).toBe(41.2);
        // Fast genuine stream (e.g. DeepSeek 180 t/s over 2s) stays exact
        expect(computeOutputTps(360, 2800, 800)).toBe(180.0);
    });

    it('preserves reasoning.encrypted_content (even when summary is empty), message.phase, and tool namespace in Responses SSE & JSON', async () => {
        async function* upstreamCodexSse() {
            yield 'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_up","status":"in_progress"}}\n\n';
            // Encrypted-only reasoning item (empty summary — default on gpt-6.3-astra!)
            yield `event: response.output_item.done\ndata: ${JSON.stringify({
                type: 'response.output_item.done',
                output_index: 0,
                item: { id: 'rs_up_1', type: 'reasoning', status: 'completed', summary: [], encrypted_content: 'gAAAAAB_ENC_ONLY_123' },
            })}\n\n`;
            // Commentary message + custom_tool_call with namespace
            yield `event: response.output_item.added\ndata: ${JSON.stringify({
                type: 'response.output_item.added',
                output_index: 1,
                item: { id: 'msg_1', type: 'message', role: 'assistant', phase: 'commentary', status: 'in_progress', content: [] },
            })}\n\n`;
            yield 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_1","delta":"Checking..."}\n\n';
            yield `event: response.output_item.done\ndata: ${JSON.stringify({
                type: 'response.output_item.done',
                output_index: 1,
                item: { id: 'msg_1', type: 'message', role: 'assistant', phase: 'commentary', status: 'completed', content: [{ type: 'output_text', text: 'Checking...' }] },
            })}\n\n`;
            yield `event: response.output_item.added\ndata: ${JSON.stringify({
                type: 'response.output_item.added',
                output_index: 2,
                item: { id: 'ctc_1', type: 'custom_tool_call', call_id: 'call_exec_1', name: 'exec', namespace: 'functions', input: '', status: 'in_progress' },
            })}\n\n`;
            yield 'event: response.custom_tool_call_input.delta\ndata: {"type":"response.custom_tool_call_input.delta","item_id":"ctc_1","delta":"await tools.exec_command({cmd:\\"ls\\"})"}\n\n';
            yield `event: response.output_item.done\ndata: ${JSON.stringify({
                type: 'response.output_item.done',
                output_index: 2,
                item: { id: 'ctc_1', type: 'custom_tool_call', call_id: 'call_exec_1', name: 'exec', namespace: 'functions', input: 'await tools.exec_command({cmd:"ls"})', status: 'completed' },
            })}\n\n`;
            yield 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_up","status":"completed","usage":{"input_tokens":100,"output_tokens":40,"output_tokens_details":{"reasoning_tokens":12}}}}\n\n';
        }

        const frames: any[] = [];
        for await (const raw of formatCanonicalStreamForClient('responses', parseUpstreamStreamToCanonical('openai-responses', upstreamCodexSse()), 'gpt-6.3-astra')) {
            for (const line of raw.split('\n')) {
                if (line.startsWith('data: ')) frames.push(JSON.parse(line.slice(6)));
            }
        }
        const rsDone = frames.find((f) => f.type === 'response.output_item.done' && f.item?.type === 'reasoning');
        expect(rsDone?.item?.encrypted_content).toBe('gAAAAAB_ENC_ONLY_123');
        expect(rsDone?.item?.summary).toEqual([]);
        const msgDone = frames.find((f) => f.type === 'response.output_item.done' && f.item?.type === 'message');
        expect(msgDone?.item?.phase).toBe('commentary');
        const ctcDone = frames.find((f) => f.type === 'response.output_item.done' && f.item?.type === 'custom_tool_call');
        expect(ctcDone?.item?.namespace).toBe('functions');
        expect(ctcDone?.item?.name).toBe('exec');
        const completed = frames.find((f) => f.type === 'response.completed');
        expect(completed?.response?.output?.find((o: any) => o.type === 'reasoning')?.encrypted_content).toBe('gAAAAAB_ENC_ONLY_123');

        // Summary + encrypted_content together in non-streaming JSON aggregation
        async function* summaryPlusEncSse() {
            yield 'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","item_id":"rs_2","delta":"Thinking deeply"}\n\n';
            yield `event: response.output_item.done\ndata: ${JSON.stringify({
                type: 'response.output_item.done',
                output_index: 0,
                item: { id: 'rs_2', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: 'Thinking deeply' }], encrypted_content: 'gAAAAAB_BOTH_456' },
            })}\n\n`;
            yield `event: response.output_item.done\ndata: ${JSON.stringify({
                type: 'response.output_item.done',
                output_index: 1,
                item: { id: 'msg_2', type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: 'Done!' }] },
            })}\n\n`;
            yield 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_2","status":"completed","usage":{"input_tokens":50,"output_tokens":20}}}\n\n';
        }
        const agg = await aggregateCanonicalStreamToJson('responses', parseUpstreamStreamToCanonical('openai-responses', summaryPlusEncSse()), 'gpt-6.3-astra');
        const rsJson = agg.payload.output.find((o: any) => o.type === 'reasoning');
        expect(rsJson?.encrypted_content).toBe('gAAAAAB_BOTH_456');
        expect(rsJson?.summary).toEqual([{ type: 'summary_text', text: 'Thinking deeply' }]);
        expect(agg.payload.output.find((o: any) => o.type === 'message')?.phase).toBe('final_answer');
    });

    it('extracts Codex 0.180.0 additional_tools and namespace tools for custom tool detection and chat translation', () => {
        const responsesLiteReq = {
            model: 'deepseek-v4.1-flash',
            stream: true,
            input: [
                {
                    type: 'additional_tools',
                    role: 'developer',
                    tools: [
                        {
                            type: 'namespace',
                            name: 'functions',
                            tools: [
                                { type: 'custom', name: 'exec', description: 'Run JS orchestrator' },
                                { type: 'function', name: 'wait', description: 'Wait', parameters: { type: 'object', properties: {} } },
                            ],
                        },
                        {
                            type: 'namespace',
                            name: 'mcp__deck_browser',
                            tools: [
                                { type: 'function', name: 'browser_status', description: 'Check browser', parameters: { type: 'object', properties: {} } },
                            ],
                        },
                    ],
                },
                { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'check status' }] },
            ],
        };
        const customNames = extractResponsesCustomToolNames(responsesLiteReq);
        expect(customNames.has('exec')).toBe(true);
        const chatBody = responsesBodyToOpenAiChat(responsesLiteReq);
        expect(chatBody.messages).toHaveLength(1);
        expect(chatBody.messages[0]).toEqual({ role: 'user', content: 'check status' });
        const toolNames = (chatBody.tools || []).map((t: any) => t.function?.name);
        expect(toolNames).toContain('exec');
        expect(toolNames).toContain('wait');
        expect(toolNames).toContain('browser_status');
    });

    it('preserves reasoning.context, parallel_tool_calls=false, x-codex-turn-state on sticky turns, syncModels context_window, and Cloudflare 403 retryability', async () => {
        const bodyRes = toCodexBackendBody(
            {
                model: 'gpt-6.3-astra',
                input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
                reasoning: { effort: 'high', summary: 'detailed', context: 'all_turns' },
                parallel_tool_calls: false,
            },
            { model: 'gpt-6.3-astra' },
        );
        expect(bodyRes.body.reasoning).toEqual({ effort: 'high', summary: 'detailed', context: 'all_turns' });
        expect(bodyRes.body.parallel_tool_calls).toBe(false);

        const fakeTransport = {
            requestJson: async () => ({
                status: 200,
                data: {
                    models: [
                        {
                            slug: 'gpt-6.3-astra',
                            display_name: 'GPT-6.3 Astra',
                            context_window: 272000,
                            supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
                        },
                        {
                            slug: 'gpt-6.2-sol',
                            display_name: 'GPT-6.2 Sol',
                            context_window: 500000,
                            supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
                        },
                    ],
                },
            }),
            requestStream: async () => ({ status: 200 }),
        };
        const pod = createCodexChannel(fakeTransport);
        expect(CODEX_DEFAULT_MODELS.some((m) => m.modelId === 'gpt-6.3-astra' && m.capabilities.maxInputTokens === 272000)).toBe(true);
        expect(CODEX_DEFAULT_MODELS.some((m) => m.modelId === 'gpt-6.2-sol' && m.capabilities.maxInputTokens === 500000)).toBe(true);

        const synced = await pod.syncModels({ id: 'cx-1', credentials: { accessToken: 'tok' } });
        const astra = synced.find((m) => m.modelId === 'gpt-6.3-astra');
        const sol = synced.find((m) => m.modelId === 'gpt-6.2-sol');
        expect(astra?.capabilities?.maxInputTokens).toBe(272000);
        expect(astra?.capabilities?.reasoningEfforts).toContain('persistent');
        expect(sol?.capabilities?.maxInputTokens).toBe(500000);

        const stickyPrep = await pod.prepareChatRequest(
            { id: 'cx-1', credentials: { accessToken: 'tok' } },
            {
                model: 'gpt-6.3-astra',
                upstreamModel: 'gpt-6.3-astra',
                body: { model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'hi' }] },
                stream: true,
                isFailoverAttempt: false,
                clientHeaders: { 'x-codex-turn-state': 'turn-tok-123', 'x-codex-beta-features': 'remote_compaction_v2' },
            },
        );
        expect(stickyPrep.headers['x-codex-turn-state']).toBe('turn-tok-123');
        expect(stickyPrep.headers['x-codex-beta-features']).toBe('remote_compaction_v2');

        const failoverPrep = await pod.prepareChatRequest(
            { id: 'cx-2', credentials: { accessToken: 'tok2' } },
            {
                model: 'gpt-6.3-astra',
                upstreamModel: 'gpt-6.3-astra',
                body: { model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'hi' }] },
                stream: true,
                isFailoverAttempt: true,
                clientHeaders: { 'x-codex-turn-state': 'turn-tok-123' },
            },
        );
        expect(failoverPrep.headers['x-codex-turn-state']).toBeUndefined();

        expect(pod.classifyUpstreamError(403, '<html><title>Just a moment...</title>cloudflare</html>')).toBe('transient');
        expect(pod.classifyUpstreamError(403, '{"error":{"code":"account_deactivated"}}')).toBe('fatal');
    });

    it('preserves authentic upstream reasoning item_id across SSE & JSON when summary + encrypted_content coexist (prevents invalid_encrypted_content)', async () => {
        const realId1 = 'rs_0a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef01';
        const realId2 = 'rs_ff112233445566778899aabbccddeeff001122334455667788';

        // Case 1: summary deltas + encrypted_content in SSE (with explicit item_id on delta AND fallback from output_item.added)
        async function* twoReasoningItemsSse() {
            yield 'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_rs_id","status":"in_progress"}}\n\n';
            yield `event: response.output_item.added\ndata: ${JSON.stringify({
                type: 'response.output_item.added',
                output_index: 0,
                item: { id: realId1, type: 'reasoning', status: 'in_progress', summary: [] },
            })}\n\n`;
            yield `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({
                type: 'response.reasoning_summary_text.delta',
                item_id: realId1,
                delta: '**Inspecting test setup**',
            })}\n\n`;
            yield `event: response.output_item.done\ndata: ${JSON.stringify({
                type: 'response.output_item.done',
                output_index: 0,
                item: {
                    id: realId1,
                    type: 'reasoning',
                    status: 'completed',
                    summary: [{ type: 'summary_text', text: '**Inspecting test setup**' }],
                    encrypted_content: 'gAAAAAB_REAL_CIPHER_1',
                },
            })}\n\n`;
            // Second reasoning item where delta omits item_id (must inherit from output_item.added)
            yield `event: response.output_item.added\ndata: ${JSON.stringify({
                type: 'response.output_item.added',
                output_index: 1,
                item: { id: realId2, type: 'reasoning', status: 'in_progress', summary: [] },
            })}\n\n`;
            yield `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({
                type: 'response.reasoning_summary_text.delta',
                delta: '**Planning next call**',
            })}\n\n`;
            yield `event: response.output_item.done\ndata: ${JSON.stringify({
                type: 'response.output_item.done',
                output_index: 1,
                item: {
                    id: realId2,
                    type: 'reasoning',
                    status: 'completed',
                    summary: [{ type: 'summary_text', text: '**Planning next call**' }],
                    encrypted_content: 'gAAAAAB_REAL_CIPHER_2',
                },
            })}\n\n`;
            yield `event: response.output_item.done\ndata: ${JSON.stringify({
                type: 'response.output_item.done',
                output_index: 2,
                item: { id: 'msg_ok', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK' }] },
            })}\n\n`;
            yield 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_rs_id","status":"completed","usage":{"input_tokens":80,"output_tokens":25}}}\n\n';
        }

        const sseFrames: any[] = [];
        for await (const raw of formatCanonicalStreamForClient('responses', parseUpstreamStreamToCanonical('openai-responses', twoReasoningItemsSse()), 'gpt-6.3-astra')) {
            for (const line of raw.split('\n')) {
                if (line.startsWith('data: ')) sseFrames.push(JSON.parse(line.slice(6)));
            }
        }
        const rsAdded = sseFrames.filter((f) => f.type === 'response.output_item.added' && f.item?.type === 'reasoning');
        const rsDeltas = sseFrames.filter((f) => f.type === 'response.reasoning_summary_text.delta');
        const rsDoneList = sseFrames.filter((f) => f.type === 'response.output_item.done' && f.item?.type === 'reasoning');
        expect(rsAdded.map((f) => f.item.id)).toEqual([realId1, realId2]);
        expect(rsDeltas.map((f) => f.item_id)).toEqual([realId1, realId2]);
        expect(rsDoneList).toHaveLength(2);
        expect(rsDoneList[0].item).toMatchObject({
            id: realId1,
            summary: [{ type: 'summary_text', text: '**Inspecting test setup**' }],
            encrypted_content: 'gAAAAAB_REAL_CIPHER_1',
        });
        expect(rsDoneList[1].item).toMatchObject({
            id: realId2,
            summary: [{ type: 'summary_text', text: '**Planning next call**' }],
            encrypted_content: 'gAAAAAB_REAL_CIPHER_2',
        });
        const completed = sseFrames.find((f) => f.type === 'response.completed');
        const completedRs = completed?.response?.output?.filter((o: any) => o.type === 'reasoning') || [];
        expect(completedRs.map((o: any) => [o.id, o.encrypted_content])).toEqual([
            [realId1, 'gAAAAAB_REAL_CIPHER_1'],
            [realId2, 'gAAAAAB_REAL_CIPHER_2'],
        ]);

        // Case 2: Non-streaming JSON aggregation preserves BOTH reasoning items with exact IDs & ciphertexts
        const agg = await aggregateCanonicalStreamToJson('responses', parseUpstreamStreamToCanonical('openai-responses', twoReasoningItemsSse()), 'gpt-6.3-astra');
        const aggRs = agg.payload.output.filter((o: any) => o.type === 'reasoning');
        expect(aggRs).toHaveLength(2);
        expect(aggRs[0]).toMatchObject({ id: realId1, encrypted_content: 'gAAAAAB_REAL_CIPHER_1' });
        expect(aggRs[1]).toMatchObject({ id: realId2, encrypted_content: 'gAAAAAB_REAL_CIPHER_2' });

        // Case 3: Defensive isolation — if a reasoning delta had NO item_id, encrypted_content is NEVER attached to the synthetic ID
        async function* mismatchedIdStream() {
            yield { type: 'reasoning', text: 'anonymous summary' };
            yield { type: 'reasoning_encrypted', id: realId1, encryptedContent: 'gAAAAAB_STRICT_BIND' };
            yield { type: 'text', text: 'done' };
            yield { type: 'finish', reason: 'stop' };
        }
        const defFrames: any[] = [];
        for await (const raw of formatCanonicalStreamForClient('responses', mismatchedIdStream(), 'gpt-6.3-astra')) {
            for (const line of raw.split('\n')) {
                if (line.startsWith('data: ')) defFrames.push(JSON.parse(line.slice(6)));
            }
        }
        const defRsDone = defFrames.filter((f) => f.type === 'response.output_item.done' && f.item?.type === 'reasoning');
        expect(defRsDone).toHaveLength(2);
        expect(defRsDone[0].item.encrypted_content).toBeUndefined();
        expect(defRsDone[1].item.id).toBe(realId1);
        expect(defRsDone[1].item.encrypted_content).toBe('gAAAAAB_STRICT_BIND');

        // Case 4: toCodexBackendBody auto-heals poisoned legacy 20-hex synthetic rs_ IDs while preserving real OpenAI rs_ IDs
        const healed = toCodexBackendBody(
            {
                model: 'gpt-6.3-astra',
                input: [
                    { type: 'reasoning', id: 'rs_65950532c6986693fbc9', summary: [{ type: 'summary_text', text: 'old' }], encrypted_content: 'gAAAAAB_POISONED' },
                    { type: 'reasoning', id: realId1, summary: [{ type: 'summary_text', text: 'valid' }], encrypted_content: 'gAAAAAB_VALID' },
                    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] },
                ],
            },
            { model: 'gpt-6.3-astra' },
        );
        expect(healed.body.input[0].encrypted_content).toBeUndefined();
        expect(healed.body.input[0].summary).toEqual([{ type: 'summary_text', text: 'old' }]);
        expect(healed.body.input[1].id).toBe(realId1);
        expect(healed.body.input[1].encrypted_content).toBe('gAAAAAB_VALID');
    });
});
