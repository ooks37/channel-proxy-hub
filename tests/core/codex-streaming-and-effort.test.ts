import { describe, expect, it } from 'vitest';
import { toCodexBackendBody } from '../../src/channels/codex/body.js';
import { createCodexChannel } from '../../src/channels/codex/index.js';
import { createCustomApiChannel } from '../../src/channels/custom-api/index.js';
import { createPhanthyWorkChannel } from '../../src/channels/phanthy-work/index.js';
import { openGatedCanonicalStream, parseUpstreamStreamToCanonical, formatCanonicalStreamForClient } from '../../src/core/protocol/stream-translator.js';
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
});
