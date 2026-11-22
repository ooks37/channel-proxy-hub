import crypto from 'node:crypto';
import type { ClientProtocol, UpstreamProtocol } from '../../types/channel.js';

export type CanonicalStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'usage'; input: number; output: number; cached: number }
  | { type: 'finish'; reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' }
  | { type: 'error'; message: string; statusCode?: number };

export class UpstreamStreamError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = 'UpstreamStreamError';
    this.statusCode = statusCode;
  }
}

export class StreamIdleTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`上游流式输出超过 ${Math.round(timeoutMs / 1000)} 秒无新数据（已触发假死熔断）`);
    this.name = 'StreamIdleTimeoutError';
  }
}

/** Wraps an async iterable with a per-chunk idle timeout guard so hung upstreams never pin concurrency slots */
export async function* withIdleStallGuard<T>(
  source: AsyncIterable<T>,
  idleTimeoutMs: number,
  onStall?: () => void
): AsyncIterable<T> {
  const iter = source[Symbol.asyncIterator]();
  let stalled = false;
  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const nextPromise = iter.next();
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          stalled = true;
          onStall?.();
          reject(new StreamIdleTimeoutError(idleTimeoutMs));
        }, idleTimeoutMs);
      });
      let res: IteratorResult<T>;
      try {
        res = await Promise.race([nextPromise, timeoutPromise]);
      } catch (err) {
        // Prevent unhandled rejection if the underlying stream rejects after abort/timeout
        nextPromise.catch(() => {});
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (res.done) break;
      yield res.value;
    }
  } finally {
    if (typeof iter.return === 'function') {
      if (stalled) {
        // Do NOT await iter.return() on a stalled generator whose inner await may never settle
        try {
          void Promise.resolve(iter.return()).catch(() => {});
        } catch {
          // ignore
        }
      } else {
        try {
          await iter.return();
        } catch {
          // ignore close race
        }
      }
    }
  }
}

function mapStopReasonToCanonical(raw: unknown): 'stop' | 'length' | 'tool_calls' | 'content_filter' {
  const s = String(raw || '').toLowerCase();
  if (s === 'tool_calls' || s === 'tool_use' || s === 'function_call') return 'tool_calls';
  if (s === 'length' || s === 'max_tokens') return 'length';
  if (s === 'content_filter' || s === 'refusal') return 'content_filter';
  return 'stop';
}

function extractUsage(u: any): { input: number; output: number; cached: number } | null {
  if (!u || typeof u !== 'object') return null;
  const input = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const output = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const cached = Number(
    u.prompt_tokens_details?.cached_tokens ??
      u.cache_read_input_tokens ??
      u.cached_tokens ??
      0
  );
  if (input === 0 && output === 0 && cached === 0) return null;
  return { input, output, cached };
}

/** Parses OpenAI SSE streams into canonical events; detects HTTP 200 JSON business errors & in-stream error frames */
export async function* parseOpenAiSseStream(
  chunks: AsyncIterable<string>,
  options: { filterLeadingNewlineHeartbeats?: boolean } = {}
): AsyncIterable<CanonicalStreamEvent> {
  let buf = '';
  let currentEvent = '';
  let sawAnyDataLine = false;
  let sawRealContent = false;
  let nonSseAccum = '';

  const processLine = function* (rawLine: string): Generator<CanonicalStreamEvent> {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') {
      currentEvent = '';
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim().toLowerCase();
      return;
    }
    if (!line.startsWith('data:')) {
      if (!sawAnyDataLine && nonSseAccum.length < 4096) {
        nonSseAccum += line;
      }
      return;
    }

    sawAnyDataLine = true;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;

    let obj: any;
    try {
      obj = JSON.parse(payload);
    } catch {
      return;
    }

    if (currentEvent === 'error' || obj?.error) {
      const msg =
        typeof obj?.error === 'string'
          ? obj.error
          : obj?.error?.message || obj?.message || payload.slice(0, 300);
      const status = Number(obj?.error?.status || obj?.status || 502);
      yield { type: 'error', message: String(msg), statusCode: status >= 400 && status < 600 ? status : 502 };
      return;
    }

    const u = extractUsage(obj?.usage);
    if (u) yield { type: 'usage', ...u };

    const choice = obj?.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? choice.message ?? {};

    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === 'string' && reasoning.length > 0) {
      sawRealContent = true;
      yield { type: 'reasoning', text: reasoning };
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      // Filter WorkBuddy pure-newline heartbeat frames emitted before real output begins
      if (options.filterLeadingNewlineHeartbeats && !sawRealContent && /^[\r\n]+$/.test(delta.content)) {
        return;
      }
      sawRealContent = true;
      yield { type: 'text', text: delta.content };
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number(tc.index ?? 0);
        const fn = tc.function ?? {};
        yield {
          type: 'tool_call',
          index: idx,
          id: tc.id ? String(tc.id) : undefined,
          name: fn.name ? String(fn.name) : undefined,
          argumentsDelta: typeof fn.arguments === 'string' ? fn.arguments : undefined,
        };
      }
    }

    if (choice.finish_reason) {
      yield { type: 'finish', reason: mapStopReasonToCanonical(choice.finish_reason) };
    }
  };

  for await (const chunk of chunks) {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      for (const ev of processLine(line)) yield ev;
    }
  }
  if (buf.trim()) {
    for (const ev of processLine(buf)) yield ev;
  }

  // Handle upstream returning HTTP 200 with a raw JSON error body (e.g. {"code": 11101, "message": "..."})
  if (!sawAnyDataLine && nonSseAccum.trim()) {
    try {
      const obj = JSON.parse(nonSseAccum.trim());
      if (obj?.error || (obj?.code != null && Number(obj.code) !== 0 && Number(obj.code) !== 200)) {
        const msg = obj?.error?.message || obj?.message || obj?.msg || nonSseAccum.slice(0, 300);
        yield { type: 'error', message: String(msg), statusCode: 502 };
      } else if (obj?.choices?.[0]?.message) {
        const msgObj = obj.choices[0].message;
        if (typeof msgObj.reasoning_content === 'string' && msgObj.reasoning_content) {
          yield { type: 'reasoning', text: msgObj.reasoning_content };
        }
        if (typeof msgObj.content === 'string' && msgObj.content) {
          yield { type: 'text', text: msgObj.content };
        }
        if (Array.isArray(msgObj.tool_calls)) {
          for (let idx = 0; idx < msgObj.tool_calls.length; idx++) {
            const tc = msgObj.tool_calls[idx];
            yield {
              type: 'tool_call',
              index: idx,
              id: tc.id,
              name: tc.function?.name,
              argumentsDelta: tc.function?.arguments,
            };
          }
        }
        const u = extractUsage(obj.usage);
        if (u) yield { type: 'usage', ...u };
        yield { type: 'finish', reason: mapStopReasonToCanonical(obj.choices[0].finish_reason) };
      }
    } catch {
      yield { type: 'error', message: `上游返回非 SSE 响应: ${nonSseAccum.slice(0, 200)}`, statusCode: 502 };
    }
  }
}

/** Parses Anthropic `/v1/messages` SSE streams into canonical events */
export async function* parseAnthropicSseStream(chunks: AsyncIterable<string>): AsyncIterable<CanonicalStreamEvent> {
  let buf = '';
  let currentEvent = '';
  let toolIndex = -1;
  const blockIndexToToolIdx = new Map<number, number>();
  let sawAnyDataLine = false;
  let nonSseAccum = '';

  const processLine = function* (rawLine: string): Generator<CanonicalStreamEvent> {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') {
      currentEvent = '';
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim().toLowerCase();
      return;
    }
    if (!line.startsWith('data:')) {
      if (!sawAnyDataLine && nonSseAccum.length < 4096) nonSseAccum += line;
      return;
    }
    sawAnyDataLine = true;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;

    let obj: any;
    try {
      obj = JSON.parse(payload);
    } catch {
      return;
    }
    const evType = currentEvent || String(obj?.type || '').toLowerCase();

    if (evType === 'error' || obj?.type === 'error' || obj?.error) {
      const msg = obj?.error?.message || obj?.message || payload.slice(0, 300);
      yield { type: 'error', message: String(msg), statusCode: 502 };
      return;
    }

    if (evType === 'message_start') {
      const u = extractUsage(obj?.message?.usage);
      if (u) yield { type: 'usage', ...u };
      return;
    }

    if (evType === 'content_block_start') {
      const blk = obj?.content_block;
      if (blk?.type === 'tool_use') {
        toolIndex++;
        blockIndexToToolIdx.set(Number(obj.index ?? toolIndex), toolIndex);
        yield {
          type: 'tool_call',
          index: toolIndex,
          id: String(blk.id || `call_${crypto.randomBytes(6).toString('hex')}`),
          name: String(blk.name || ''),
        };
      }
      return;
    }

    if (evType === 'content_block_delta') {
      const d = obj?.delta;
      if (!d) return;
      if (d.type === 'text_delta' && typeof d.text === 'string') {
        yield { type: 'text', text: d.text };
      } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
        yield { type: 'reasoning', text: d.thinking };
      } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
        const tIdx = blockIndexToToolIdx.get(Number(obj.index ?? 0)) ?? Math.max(0, toolIndex);
        yield { type: 'tool_call', index: tIdx, argumentsDelta: d.partial_json };
      }
      return;
    }

    if (evType === 'message_delta') {
      const u = extractUsage(obj?.usage);
      if (u) yield { type: 'usage', ...u };
      if (obj?.delta?.stop_reason) {
        yield { type: 'finish', reason: mapStopReasonToCanonical(obj.delta.stop_reason) };
      }
    }
  };

  for await (const chunk of chunks) {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      for (const ev of processLine(line)) yield ev;
    }
  }
  if (buf.trim()) {
    for (const ev of processLine(buf)) yield ev;
  }

  if (!sawAnyDataLine && nonSseAccum.trim()) {
    try {
      const obj = JSON.parse(nonSseAccum.trim());
      if (obj?.error) {
        yield { type: 'error', message: String(obj.error.message || nonSseAccum.slice(0, 200)), statusCode: 502 };
      }
    } catch {
      yield { type: 'error', message: `Anthropic 上游返回非 SSE 响应: ${nonSseAccum.slice(0, 200)}`, statusCode: 502 };
    }
  }
}

/** Parses Trae native `/api/agent/v3/llm_utils_chat` SSE frames (`event: output`, `token_usage`, `done`, `error`) */
export async function* parseTraeSseStream(chunks: AsyncIterable<string>): AsyncIterable<CanonicalStreamEvent> {
  let buf = '';
  let currentEvent = '';
  let sawAnyData = false;
  let nonSseAccum = '';

  const isTraeInputTooLarge = (msg: string) => {
    const low = msg.toLowerCase();
    return (
      low.includes('context length') ||
      low.includes('too long') ||
      low.includes('too large') ||
      low.includes('token limit') ||
      low.includes('maximum context') ||
      low.includes('exceeds the maximum') ||
      low.includes('max_tokens') ||
      low.includes('prompt is too long')
    );
  };

  const processLine = function* (rawLine: string): Generator<CanonicalStreamEvent> {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') {
      currentEvent = '';
      return;
    }
    if (line.startsWith(':') || line.startsWith('id:')) return;
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim().toLowerCase();
      return;
    }
    if (!line.startsWith('data:')) {
      if (!sawAnyData && nonSseAccum.length < 4096) nonSseAccum += line;
      return;
    }
    sawAnyData = true;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;

    if (currentEvent === 'metadata' || currentEvent === 'timing_cost' || currentEvent === 'extra_info') {
      return;
    }

    let obj: any;
    try {
      obj = JSON.parse(payload);
    } catch {
      return;
    }

    if (currentEvent === 'error' || obj?.error || (obj?.code != null && Number(obj.code) !== 0)) {
      const code = Number(obj?.code ?? 0);
      const msg = String(obj?.error?.message || obj?.message || obj?.msg || payload.slice(0, 300));
      let statusCode = 502;
      if (code === 1005 || code === 4008) statusCode = 429;
      else if (isTraeInputTooLarge(msg)) statusCode = 413;
      else if (code === 4001) statusCode = 404;
      yield { type: 'error', message: code ? `Trae SOLO error code=${code}: ${msg}` : msg, statusCode };
      return;
    }

    if (currentEvent === 'token_usage' || obj?.prompt_tokens != null || obj?.completion_tokens != null) {
      const u = extractUsage(obj?.usage?.usage ?? obj?.usage ?? obj?.token_usage ?? obj);
      if (u) yield { type: 'usage', ...u };
      if (currentEvent === 'token_usage') return;
    }

    if (currentEvent === 'done') {
      yield { type: 'finish', reason: mapStopReasonToCanonical(obj?.finish_reason || 'stop') };
      return;
    }

    // `event: output` payload (or standard OpenAI fallback if Trae returns OpenAI frames)
    const reasoning = obj?.reasoning_content ?? obj?.thinking ?? obj?.choices?.[0]?.delta?.reasoning_content;
    if (typeof reasoning === 'string' && reasoning.length > 0) {
      yield { type: 'reasoning', text: reasoning };
    }
    const text = obj?.response ?? obj?.content ?? obj?.choices?.[0]?.delta?.content;
    if (typeof text === 'string' && text.length > 0) {
      yield { type: 'text', text };
    }
    const rawTcs = obj?.tool_calls ?? obj?.choices?.[0]?.delta?.tool_calls;
    const tcs = Array.isArray(rawTcs) ? rawTcs : rawTcs && typeof rawTcs === 'object' ? [rawTcs] : null;
    if (tcs) {
      for (let idx = 0; idx < tcs.length; idx++) {
        const tc = tcs[idx];
        const rawFn = tc.function_call ?? tc.function ?? {};
        // Strip SOLO-only keys (`namespace`, `partial_arguments`) while emitting clean canonical tool_call
        yield {
          type: 'tool_call',
          index: Number(tc.index ?? idx),
          id: tc.id ? String(tc.id) : undefined,
          name: rawFn.name ? String(rawFn.name) : undefined,
          argumentsDelta: typeof rawFn.arguments === 'string' ? rawFn.arguments : undefined,
        };
      }
    }
    if (obj?.finish_reason || obj?.choices?.[0]?.finish_reason) {
      yield {
        type: 'finish',
        reason: mapStopReasonToCanonical(obj?.finish_reason ?? obj?.choices?.[0]?.finish_reason),
      };
    }
  };

  for await (const chunk of chunks) {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      for (const ev of processLine(line)) yield ev;
    }
  }
  if (buf.trim()) {
    for (const ev of processLine(buf)) yield ev;
  }

  if (!sawAnyData && nonSseAccum.trim()) {
    try {
      const obj = JSON.parse(nonSseAccum.trim());
      const msg = obj?.message || obj?.msg || obj?.error?.message || nonSseAccum.slice(0, 200);
      yield { type: 'error', message: String(msg), statusCode: 502 };
    } catch {
      yield { type: 'error', message: `Trae 上游返回异常响应: ${nonSseAccum.slice(0, 200)}`, statusCode: 502 };
    }
  }
}

export function parseUpstreamStreamToCanonical(
  upstreamProtocol: UpstreamProtocol,
  chunks: AsyncIterable<string>,
  options: { filterLeadingNewlineHeartbeats?: boolean } = {}
): AsyncIterable<CanonicalStreamEvent> {
  if (upstreamProtocol === 'anthropic-messages') return parseAnthropicSseStream(chunks);
  if (upstreamProtocol === 'trae-native') return parseTraeSseStream(chunks);
  return parseOpenAiSseStream(chunks, options);
}

/**
 * First-Chunk Gate: pulls events from upstream until the FIRST meaningful content/tool/finish event arrives.
 * If upstream emits an error event or closes empty BEFORE yielding content, throws UpstreamStreamError
 * BEFORE HTTP 200 headers are committed — enabling transparent failover to the next account/channel!
 */
export async function openGatedCanonicalStream(
  source: AsyncIterable<CanonicalStreamEvent>
): Promise<{
  bufferedEvents: CanonicalStreamEvent[];
  stream: AsyncIterable<CanonicalStreamEvent>;
}> {
  const iter = source[Symbol.asyncIterator]();
  const buffered: CanonicalStreamEvent[] = [];

  while (true) {
    const next = await iter.next();
    if (next.done) {
      if (buffered.some((e) => e.type === 'text' || e.type === 'reasoning' || e.type === 'tool_call')) {
        break;
      }
      throw new UpstreamStreamError('上游返回空流（未产生任何内容）', 502);
    }
    const ev = next.value;
    if (ev.type === 'error') {
      if (typeof iter.return === 'function') {
        try {
          await iter.return();
        } catch {
          // ignore
        }
      }
      throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502);
    }
    buffered.push(ev);
    if (ev.type === 'text' || ev.type === 'reasoning' || ev.type === 'tool_call') {
      break;
    }
  }

  async function* combined(): AsyncIterable<CanonicalStreamEvent> {
    for (const ev of buffered) yield ev;
    try {
      while (true) {
        const next = await iter.next();
        if (next.done) break;
        yield next.value;
      }
    } finally {
      if (typeof iter.return === 'function') {
        try {
          await iter.return();
        } catch {
          // ignore
        }
      }
    }
  }

  return { bufferedEvents: buffered, stream: combined() };
}

/** Formats canonical stream events into spec-compliant OpenAI Chat SSE chunks */
export async function* formatCanonicalToOpenAiSse(
  events: AsyncIterable<CanonicalStreamEvent>,
  requestedModel: string,
  onUsage?: (u: { input: number; output: number; cached: number }) => void
): AsyncIterable<string> {
  const id = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  let sentRole = false;
  let sawToolCall = false;
  let finishSent = false;
  const usage = { input: 0, output: 0, cached: 0 };

  const emitChunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model: requestedModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;

  for await (const ev of events) {
    if (ev.type === 'error') {
      throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502);
    }
    if (ev.type === 'usage') {
      if (ev.input > 0) usage.input = ev.input;
      if (ev.output > 0) usage.output = ev.output;
      if (ev.cached > 0) usage.cached = ev.cached;
      onUsage?.({ ...usage });
      continue;
    }
    if (!sentRole && (ev.type === 'text' || ev.type === 'reasoning' || ev.type === 'tool_call')) {
      sentRole = true;
      yield emitChunk({ role: 'assistant' });
    }
    if (ev.type === 'reasoning') {
      yield emitChunk({ reasoning_content: ev.text });
    } else if (ev.type === 'text') {
      yield emitChunk({ content: ev.text });
    } else if (ev.type === 'tool_call') {
      sawToolCall = true;
      const tcDelta: Record<string, unknown> = { index: ev.index };
      if (ev.id) {
        tcDelta.id = ev.id;
        tcDelta.type = 'function';
      }
      const fn: Record<string, unknown> = {};
      if (ev.name) fn.name = ev.name;
      if (ev.argumentsDelta !== undefined) fn.arguments = ev.argumentsDelta;
      if (Object.keys(fn).length > 0) tcDelta.function = fn;
      yield emitChunk({ tool_calls: [tcDelta] });
    } else if (ev.type === 'finish') {
      finishSent = true;
      yield emitChunk({}, sawToolCall && ev.reason === 'stop' ? 'tool_calls' : ev.reason);
    }
  }

  if (!finishSent) {
    yield emitChunk({}, sawToolCall ? 'tool_calls' : 'stop');
  }
  if (usage.input > 0 || usage.output > 0 || usage.cached > 0) {
    yield `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model: requestedModel,
      choices: [],
      usage: {
        prompt_tokens: usage.input,
        completion_tokens: usage.output,
        total_tokens: usage.input + usage.output,
        prompt_tokens_details: { cached_tokens: usage.cached },
      },
    })}\n\n`;
  }
  yield 'data: [DONE]\n\n';
}

/** Formats canonical stream events into spec-compliant Anthropic Messages SSE chunks (for Claude Code!) */
export async function* formatCanonicalToAnthropicSse(
  events: AsyncIterable<CanonicalStreamEvent>,
  requestedModel: string,
  onUsage?: (u: { input: number; output: number; cached: number }) => void
): AsyncIterable<string> {
  const msgId = `msg_${crypto.randomBytes(12).toString('hex')}`;
  const usage = { input: 0, output: 0, cached: 0 };
  let nextBlockIdx = 0;
  let openBlockType: 'thinking' | 'text' | 'tool_use' | null = null;
  let openBlockIdx = -1;
  let openToolCallIdx = -1;
  let stopReason = 'end_turn';
  let sawTool = false;

  const sse = (event: string, data: Record<string, unknown>) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  const closeCurrentBlock = () => {
    if (openBlockType === null) return '';
    const idx = openBlockIdx;
    openBlockType = null;
    openBlockIdx = -1;
    openToolCallIdx = -1;
    return sse('content_block_stop', { type: 'content_block_stop', index: idx });
  };

  yield sse('message_start', {
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: requestedModel,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  for await (const ev of events) {
    if (ev.type === 'error') {
      throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502);
    }
    if (ev.type === 'usage') {
      if (ev.input > 0) usage.input = ev.input;
      if (ev.output > 0) usage.output = ev.output;
      if (ev.cached > 0) usage.cached = ev.cached;
      onUsage?.({ ...usage });
      continue;
    }
    if (ev.type === 'reasoning') {
      if (openBlockType !== 'thinking') {
        const closed = closeCurrentBlock();
        if (closed) yield closed;
        openBlockType = 'thinking';
        openBlockIdx = nextBlockIdx++;
        yield sse('content_block_start', {
          type: 'content_block_start',
          index: openBlockIdx,
          content_block: { type: 'thinking', thinking: '' },
        });
      }
      yield sse('content_block_delta', {
        type: 'content_block_delta',
        index: openBlockIdx,
        delta: { type: 'thinking_delta', thinking: ev.text },
      });
    } else if (ev.type === 'text') {
      if (openBlockType !== 'text') {
        const closed = closeCurrentBlock();
        if (closed) yield closed;
        openBlockType = 'text';
        openBlockIdx = nextBlockIdx++;
        yield sse('content_block_start', {
          type: 'content_block_start',
          index: openBlockIdx,
          content_block: { type: 'text', text: '' },
        });
      }
      yield sse('content_block_delta', {
        type: 'content_block_delta',
        index: openBlockIdx,
        delta: { type: 'text_delta', text: ev.text },
      });
    } else if (ev.type === 'tool_call') {
      sawTool = true;
      if (openBlockType !== 'tool_use' || openToolCallIdx !== ev.index) {
        const closed = closeCurrentBlock();
        if (closed) yield closed;
        openBlockType = 'tool_use';
        openBlockIdx = nextBlockIdx++;
        openToolCallIdx = ev.index;
        yield sse('content_block_start', {
          type: 'content_block_start',
          index: openBlockIdx,
          content_block: {
            type: 'tool_use',
            id: ev.id || `toolu_${crypto.randomBytes(8).toString('hex')}`,
            name: ev.name || 'tool',
            input: {},
          },
        });
      }
      if (ev.argumentsDelta) {
        yield sse('content_block_delta', {
          type: 'content_block_delta',
          index: openBlockIdx,
          delta: { type: 'input_json_delta', partial_json: ev.argumentsDelta },
        });
      }
    } else if (ev.type === 'finish') {
      stopReason =
        ev.reason === 'tool_calls'
          ? 'tool_use'
          : ev.reason === 'length'
          ? 'max_tokens'
          : 'end_turn';
    }
  }

  const closed = closeCurrentBlock();
  if (closed) yield closed;

  yield sse('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: sawTool && stopReason === 'end_turn' ? 'tool_use' : stopReason, stop_sequence: null },
    usage: {
      input_tokens: usage.input,
      output_tokens: usage.output,
      cache_read_input_tokens: usage.cached,
    },
  });
  yield sse('message_stop', { type: 'message_stop' });
}

/** Formats canonical stream events into OpenAI Responses SSE chunks (for Codex CLI `/v1/responses`) */
export async function* formatCanonicalToResponsesSse(
  events: AsyncIterable<CanonicalStreamEvent>,
  requestedModel: string,
  onUsage?: (u: { input: number; output: number; cached: number }) => void
): AsyncIterable<string> {
  const respId = `resp_${crypto.randomBytes(12).toString('hex')}`;
  const msgItemId = `msg_${crypto.randomBytes(10).toString('hex')}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const usage = { input: 0, output: 0, cached: 0 };
  let fullText = '';
  let textItemStarted = false;
  const toolMap = new Map<number, { itemId: string; callId: string; name: string; args: string }>();

  const sse = (event: string, data: Record<string, unknown>) =>
    `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;

  const baseResp = (status: string, output: unknown[] = []) => ({
    id: respId,
    object: 'response',
    created_at: createdAt,
    status,
    model: requestedModel,
    output,
    usage: {
      input_tokens: usage.input,
      output_tokens: usage.output,
      total_tokens: usage.input + usage.output,
      input_tokens_details: { cached_tokens: usage.cached },
    },
  });

  yield sse('response.created', { response: baseResp('in_progress') });
  yield sse('response.in_progress', { response: baseResp('in_progress') });

  for await (const ev of events) {
    if (ev.type === 'error') {
      throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502);
    }
    if (ev.type === 'usage') {
      if (ev.input > 0) usage.input = ev.input;
      if (ev.output > 0) usage.output = ev.output;
      if (ev.cached > 0) usage.cached = ev.cached;
      onUsage?.({ ...usage });
      continue;
    }
    if (ev.type === 'reasoning') {
      yield sse('response.reasoning_summary_text.delta', {
        item_id: `rs_${msgItemId}`,
        output_index: 0,
        summary_index: 0,
        delta: ev.text,
      });
    } else if (ev.type === 'text') {
      if (!textItemStarted) {
        textItemStarted = true;
        yield sse('response.output_item.added', {
          output_index: 0,
          item: { id: msgItemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
        });
        yield sse('response.content_part.added', {
          item_id: msgItemId,
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        });
      }
      fullText += ev.text;
      yield sse('response.output_text.delta', {
        item_id: msgItemId,
        output_index: 0,
        content_index: 0,
        delta: ev.text,
      });
    } else if (ev.type === 'tool_call') {
      let entry = toolMap.get(ev.index);
      if (!entry) {
        entry = {
          itemId: `fc_${crypto.randomBytes(8).toString('hex')}`,
          callId: ev.id || `call_${crypto.randomBytes(8).toString('hex')}`,
          name: ev.name || 'tool',
          args: '',
        };
        toolMap.set(ev.index, entry);
        yield sse('response.output_item.added', {
          output_index: (textItemStarted ? 1 : 0) + ev.index,
          item: {
            id: entry.itemId,
            type: 'function_call',
            call_id: entry.callId,
            name: entry.name,
            arguments: '',
            status: 'in_progress',
          },
        });
      } else {
        if (ev.name) entry.name = ev.name;
        if (ev.id) entry.callId = ev.id;
      }
      if (ev.argumentsDelta) {
        entry.args += ev.argumentsDelta;
        yield sse('response.function_call_arguments.delta', {
          item_id: entry.itemId,
          output_index: (textItemStarted ? 1 : 0) + ev.index,
          delta: ev.argumentsDelta,
        });
      }
    }
  }

  const finalOutput: Record<string, unknown>[] = [];
  if (textItemStarted) {
    const msgDone = {
      id: msgItemId,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: fullText, annotations: [] }],
    };
    yield sse('response.output_text.done', {
      item_id: msgItemId,
      output_index: 0,
      content_index: 0,
      text: fullText,
    });
    yield sse('response.output_item.done', { output_index: 0, item: msgDone });
    finalOutput.push(msgDone);
  }
  for (const [idx, fc] of toolMap.entries()) {
    const outIdx = (textItemStarted ? 1 : 0) + idx;
    const fcDone = {
      id: fc.itemId,
      type: 'function_call',
      call_id: fc.callId,
      name: fc.name,
      arguments: fc.args,
      status: 'completed',
    };
    yield sse('response.function_call_arguments.done', {
      item_id: fc.itemId,
      output_index: outIdx,
      arguments: fc.args,
    });
    yield sse('response.output_item.done', { output_index: outIdx, item: fcDone });
    finalOutput.push(fcDone);
  }

  yield sse('response.completed', { response: baseResp('completed', finalOutput) });
}

export function formatCanonicalStreamForClient(
  clientProtocol: ClientProtocol,
  events: AsyncIterable<CanonicalStreamEvent>,
  requestedModel: string,
  onUsage?: (u: { input: number; output: number; cached: number }) => void
): AsyncIterable<string> {
  if (clientProtocol === 'anthropic') {
    return formatCanonicalToAnthropicSse(events, requestedModel, onUsage);
  }
  if (clientProtocol === 'responses') {
    return formatCanonicalToResponsesSse(events, requestedModel, onUsage);
  }
  return formatCanonicalToOpenAiSse(events, requestedModel, onUsage);
}

/** Collects a canonical stream into a complete non-streaming JSON payload for OpenAI / Anthropic / Responses */
export async function aggregateCanonicalStreamToJson(
  clientProtocol: ClientProtocol,
  events: AsyncIterable<CanonicalStreamEvent>,
  requestedModel: string
): Promise<{ payload: Record<string, unknown>; usage: { input: number; output: number; cached: number } }> {
  let content = '';
  let reasoning = '';
  let finishReason: 'stop' | 'length' | 'tool_calls' | 'content_filter' = 'stop';
  const usage = { input: 0, output: 0, cached: 0 };
  const toolCallsMap = new Map<number, { id: string; name: string; arguments: string }>();

  for await (const ev of events) {
    if (ev.type === 'error') {
      throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502);
    }
    if (ev.type === 'text') content += ev.text;
    else if (ev.type === 'reasoning') reasoning += ev.text;
    else if (ev.type === 'usage') {
      if (ev.input > 0) usage.input = ev.input;
      if (ev.output > 0) usage.output = ev.output;
      if (ev.cached > 0) usage.cached = ev.cached;
    } else if (ev.type === 'tool_call') {
      const existing = toolCallsMap.get(ev.index) ?? {
        id: ev.id || `call_${crypto.randomBytes(6).toString('hex')}`,
        name: ev.name || '',
        arguments: '',
      };
      if (ev.id) existing.id = ev.id;
      if (ev.name) existing.name = ev.name;
      if (ev.argumentsDelta) existing.arguments += ev.argumentsDelta;
      toolCallsMap.set(ev.index, existing);
    } else if (ev.type === 'finish') {
      finishReason = ev.reason;
    }
  }

  const toolCalls = [...toolCallsMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc);
  if (toolCalls.length > 0 && finishReason === 'stop') {
    finishReason = 'tool_calls';
  }

  if (clientProtocol === 'anthropic') {
    const blocks: Record<string, unknown>[] = [];
    if (reasoning) blocks.push({ type: 'thinking', thinking: reasoning });
    if (content || toolCalls.length === 0) blocks.push({ type: 'text', text: content });
    for (const tc of toolCalls) {
      let parsedInput: Record<string, unknown> = {};
      try {
        parsedInput = tc.arguments ? JSON.parse(tc.arguments) : {};
      } catch {
        parsedInput = { raw: tc.arguments };
      }
      blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: parsedInput });
    }
    return {
      usage,
      payload: {
        id: `msg_${crypto.randomBytes(12).toString('hex')}`,
        type: 'message',
        role: 'assistant',
        model: requestedModel,
        content: blocks,
        stop_reason:
          finishReason === 'tool_calls'
            ? 'tool_use'
            : finishReason === 'length'
            ? 'max_tokens'
            : 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: usage.input,
          output_tokens: usage.output,
          cache_read_input_tokens: usage.cached,
        },
      },
    };
  }

  if (clientProtocol === 'responses') {
    const output: Record<string, unknown>[] = [];
    if (content || toolCalls.length === 0) {
      output.push({
        id: `msg_${crypto.randomBytes(10).toString('hex')}`,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: content, annotations: [] }],
      });
    }
    for (const tc of toolCalls) {
      output.push({
        id: `fc_${crypto.randomBytes(8).toString('hex')}`,
        type: 'function_call',
        call_id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
        status: 'completed',
      });
    }
    return {
      usage,
      payload: {
        id: `resp_${crypto.randomBytes(12).toString('hex')}`,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'completed',
        model: requestedModel,
        output_text: content,
        output,
        usage: {
          input_tokens: usage.input,
          output_tokens: usage.output,
          total_tokens: usage.input + usage.output,
          input_tokens_details: { cached_tokens: usage.cached },
        },
      },
    };
  }

  // OpenAI Chat Completions JSON
  const message: Record<string, unknown> = {
    role: 'assistant',
    content: content || (toolCalls.length > 0 ? null : ''),
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.arguments },
    }));
  }
  return {
    usage,
    payload: {
      id: `chatcmpl-${crypto.randomBytes(12).toString('hex')}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: requestedModel,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage: {
        prompt_tokens: usage.input,
        completion_tokens: usage.output,
        total_tokens: usage.input + usage.output,
        prompt_tokens_details: { cached_tokens: usage.cached },
      },
    },
  };
}
