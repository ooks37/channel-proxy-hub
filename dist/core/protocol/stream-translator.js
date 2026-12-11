import crypto from 'node:crypto';
import { encodeCompactionCapsule } from './canonical.js';
export class UpstreamStreamError extends Error {
    statusCode;
    rawPayload;
    constructor(message, statusCode = 502, rawPayload = null) {
        super(message);
        this.name = 'UpstreamStreamError';
        this.statusCode = statusCode;
        this.rawPayload = rawPayload;
    }
}
const MAX_NON_SSE_BYTES = 2 * 1024 * 1024;
export function inferJsonErrorStatus(obj, msg) {
    const hwCode = typeof obj?.error_code === 'string' ? obj.error_code.trim() : '';
    if (hwCode) {
        const hwUpper = hwCode.toUpperCase();
        if (hwUpper.includes('APIG.0301') || hwUpper.includes('APIG.0303') || hwUpper.includes('APIG.0602') || hwUpper.includes('STS5.1804') || hwUpper.includes('STS5.1806') || hwUpper === 'INVALID_GRANT')
            return 401;
        if (hwUpper === 'TM.00001041')
            return 429;
        if (/^\d{3}$/.test(hwCode)) {
            const n = Number(hwCode);
            if (n >= 400 && n <= 599)
                return n;
        }
        const dotIdx = hwCode.lastIndexOf('.');
        if (dotIdx >= 0) {
            const tail = hwCode.slice(dotIdx + 1);
            if (/^\d{3}$/.test(tail)) {
                const n = Number(tail);
                if (n >= 400 && n <= 599)
                    return n;
            }
        }
    }
    const rawCode = Number(obj?.error?.status ?? obj?.error?.status_code ?? obj?.status ?? obj?.code ?? obj?.Code ?? obj?.errorCode ?? obj?.error?.code ?? obj?.error?.Code ?? 0);
    if (rawCode >= 400 && rawCode < 600)
        return rawCode;
    if (rawCode === 1001 || rawCode === 410000 || rawCode === 400000 || rawCode === 1006)
        return 401;
    if (rawCode === 6004 || rawCode === 1302 || rawCode === 1005 || rawCode === 4008 || rawCode === 810000)
        return 429;
    if (rawCode === 11101 || rawCode === 100004)
        return 400;
    const errType = String(obj?.error?.type || obj?.error?.code || obj?.errorCode || obj?.error_code || obj?.Code || '').toLowerCase();
    const lowMsg = String(msg || '').toLowerCase();
    if (errType.includes('rate_limit') || /rate.?limit|too many requests|quota|余额不足|积分不足|额度|超出频率|已用完/.test(lowMsg))
        return 429;
    if (errType.includes('authentication') || errType.includes('invalid_api_key') || errType === 'token_invalid' || /unauthor|invalid.?token|token.?expired|jwt|登录已?过期|未登录/.test(lowMsg))
        return 401;
    if (errType.includes('permission'))
        return 403;
    if (errType.includes('context') || errType.includes('invalid_request') || errType.includes('bad_request') || errType === 'badrequest' || /context.?length|context.?window|maximum context|prompt is too long|input is too long|too many tokens|max_tokens_exceeded|token limit|上下文.*超|超过最大|非法模型|模型不存在|param model unsupport|model unsupport|model.*not.?found|does not exist/.test(lowMsg))
        return 400;
    if (hwCode)
        return 400;
    return 502;
}
export class StreamIdleTimeoutError extends Error {
    constructor(timeoutMs) {
        super(`上游流式输出超过 ${Math.round(timeoutMs / 1000)} 秒无新数据（已触发假死熔断）`);
        this.name = 'StreamIdleTimeoutError';
    }
}
/** Wraps an async iterable with a per-chunk idle timeout guard so hung upstreams never pin concurrency slots */
export async function* withIdleStallGuard(source, idleTimeoutMs, onStall) {
    const iter = source[Symbol.asyncIterator]();
    let stalled = false;
    try {
        while (true) {
            let timer;
            const nextPromise = iter.next();
            const timeoutPromise = new Promise((_resolve, reject) => {
                timer = setTimeout(() => {
                    stalled = true;
                    onStall?.();
                    reject(new StreamIdleTimeoutError(idleTimeoutMs));
                }, idleTimeoutMs);
            });
            let res;
            try {
                res = await Promise.race([nextPromise, timeoutPromise]);
            }
            catch (err) {
                // Prevent unhandled rejection if the underlying stream rejects after abort/timeout
                nextPromise.catch(() => { });
                throw err;
            }
            finally {
                if (timer)
                    clearTimeout(timer);
            }
            if (res.done)
                break;
            yield res.value;
        }
    }
    finally {
        if (typeof iter.return === 'function') {
            if (stalled) {
                // Do NOT await iter.return() on a stalled generator whose inner await may never settle
                try {
                    void Promise.resolve(iter.return()).catch(() => { });
                }
                catch {
                    // ignore
                }
            }
            else {
                try {
                    await iter.return();
                }
                catch {
                    // ignore close race
                }
            }
        }
    }
}
function mapStopReasonToCanonical(raw) {
    const s = String(raw || '').toLowerCase();
    if (s === 'tool_calls' || s === 'tool_use' || s === 'function_call')
        return 'tool_calls';
    if (s === 'length' || s === 'max_tokens')
        return 'length';
    if (s === 'content_filter' || s === 'refusal')
        return 'content_filter';
    return 'stop';
}
function extractUsage(u) {
    if (!u || typeof u !== 'object')
        return null;
    const safeInt = (v) => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    };
    const output = safeInt(u.completion_tokens ?? u.output_tokens ?? 0);
    let input = 0;
    let cached = 0;
    let cacheCreation = 0;
    if (u.prompt_tokens != null) {
        input = safeInt(u.prompt_tokens);
        cached = safeInt(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens ?? 0);
    }
    else if (u.input_tokens != null) {
        if (u.input_tokens_details != null) {
            input = safeInt(u.input_tokens);
            cached = safeInt(u.input_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0);
        }
        else if (u.cache_read_input_tokens != null || u.cache_creation_input_tokens != null) {
            // Anthropic reports non-cached input_tokens separately from cache_read_input_tokens / cache_creation_input_tokens
            cached = safeInt(u.cache_read_input_tokens ?? 0);
            cacheCreation = safeInt(u.cache_creation_input_tokens ?? 0);
            input = safeInt(u.input_tokens) + cached + cacheCreation;
        }
        else {
            // OpenAI Responses without input_tokens_details already includes cached tokens inside input_tokens
            input = safeInt(u.input_tokens);
            cached = safeInt(u.prompt_cache_hit_tokens ?? u.cached_tokens ?? 0);
        }
    }
    else {
        cached = safeInt(u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens ?? 0);
        cacheCreation = safeInt(u.cache_creation_input_tokens ?? 0);
    }
    if (input === 0 && output === 0 && cached === 0 && cacheCreation === 0)
        return null;
    return { input, output, cached, cacheCreation };
}
/** Parses OpenAI SSE streams into canonical events; detects HTTP 200 JSON business errors & in-stream error frames */
export async function* parseOpenAiSseStream(chunks, options = {}) {
    let buf = '';
    let currentEvent = '';
    let sawAnyDataLine = false;
    let sawRealContent = false;
    let nonSseAccum = '';
    let nextSyntheticToolIdx = 0;
    const syntheticToolIdxById = new Map();
    const processLine = function* (rawLine) {
        const line = rawLine.replace(/\r$/, '');
        if (line === '') {
            currentEvent = '';
            return;
        }
        if (line.startsWith(':'))
            return;
        if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim().toLowerCase();
            return;
        }
        if (!line.startsWith('data:')) {
            if (!sawAnyDataLine && nonSseAccum.length < MAX_NON_SSE_BYTES) {
                nonSseAccum += line;
            }
            return;
        }
        sawAnyDataLine = true;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]')
            return;
        let obj;
        try {
            obj = JSON.parse(payload);
        }
        catch {
            return;
        }
        const hasObjContent = Boolean(obj?.choices || obj?.usage);
        const hasHwErrCode = !hasObjContent && typeof obj?.error_code === 'string' && obj.error_code.trim().length > 0;
        if (currentEvent === 'error' ||
            obj?.error ||
            hasHwErrCode ||
            (!hasObjContent && obj?.code != null && Number(obj.code) !== 0 && Number(obj.code) !== 200) ||
            (!hasObjContent && typeof (obj?.message ?? obj?.msg) === 'string' && String(obj.message ?? obj.msg).trim())) {
            const msg = typeof obj?.error === 'string'
                ? obj.error
                : hasHwErrCode
                    ? `${obj.error_code.trim()}: ${obj?.error_msg || obj?.message || obj?.msg || '上游返回业务错误'}`
                    : obj?.error?.message || obj?.message || obj?.msg || payload.slice(0, 300);
            const status = inferJsonErrorStatus(obj, msg);
            yield { type: 'error', message: String(msg), statusCode: status, rawPayload: obj };
            return;
        }
        const u = extractUsage(obj?.usage);
        if (u)
            yield { type: 'usage', ...u };
        const choice = obj?.choices?.[0];
        if (!choice)
            return;
        const delta = choice.delta ?? choice.message ?? {};
        const reasoning = delta.reasoning_content ?? delta.reasoning ?? delta.thinking;
        if (typeof reasoning === 'string' && reasoning.length > 0) {
            sawRealContent = true;
            yield { type: 'reasoning', text: reasoning };
        }
        if (typeof delta.content === 'string' && delta.content.length > 0) {
            // Filter WorkBuddy pure-newline heartbeat frames emitted before real output begins without dropping tool_calls/finish_reason
            if (!(options.filterLeadingNewlineHeartbeats && !sawRealContent && /^[\r\n]+$/.test(delta.content))) {
                sawRealContent = true;
                yield { type: 'text', text: delta.content };
            }
        }
        if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
                sawRealContent = true;
                let idx;
                if (tc.index != null && Number.isFinite(Number(tc.index))) {
                    idx = Number(tc.index);
                    if (idx >= nextSyntheticToolIdx)
                        nextSyntheticToolIdx = idx + 1;
                }
                else if (tc.id && syntheticToolIdxById.has(String(tc.id))) {
                    idx = syntheticToolIdxById.get(String(tc.id));
                }
                else if (tc.id) {
                    idx = nextSyntheticToolIdx++;
                    syntheticToolIdxById.set(String(tc.id), idx);
                }
                else {
                    idx = Math.max(0, nextSyntheticToolIdx - 1);
                }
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
            for (const ev of processLine(line))
                yield ev;
        }
    }
    if (buf.trim()) {
        for (const ev of processLine(buf))
            yield ev;
    }
    // Handle upstream returning HTTP 200 with a raw JSON error body (e.g. {"code": 11101, "message": "..."} or {"message": "parse response failed"})
    if (!sawAnyDataLine && nonSseAccum.trim()) {
        try {
            const obj = JSON.parse(nonSseAccum.trim());
            const hasNonSseChoice = Boolean(obj?.choices?.[0]?.message || obj?.content || obj?.output || obj?.data);
            const hasHwErr = !hasNonSseChoice && typeof obj?.error_code === 'string' && obj.error_code.trim().length > 0;
            if (obj?.error ||
                hasHwErr ||
                (!hasNonSseChoice && obj?.code != null && Number(obj.code) !== 0 && Number(obj.code) !== 200) ||
                (!hasNonSseChoice && typeof (obj?.message ?? obj?.msg) === 'string' && String(obj.message ?? obj.msg).trim())) {
                const msg = hasHwErr
                    ? `${obj.error_code.trim()}: ${obj?.error_msg || obj?.message || obj?.msg || '上游返回业务错误'}`
                    : obj?.error?.message || obj?.message || obj?.msg || nonSseAccum.slice(0, 300);
                yield { type: 'error', message: String(msg), statusCode: inferJsonErrorStatus(obj, msg), rawPayload: obj };
            }
            else if (obj?.choices?.[0]?.message) {
                const msgObj = obj.choices[0].message;
                const nonSseReasoning = msgObj.reasoning_content ?? msgObj.reasoning ?? msgObj.thinking;
                if (typeof nonSseReasoning === 'string' && nonSseReasoning) {
                    yield { type: 'reasoning', text: nonSseReasoning };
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
                if (u)
                    yield { type: 'usage', ...u };
                yield { type: 'finish', reason: mapStopReasonToCanonical(obj.choices[0].finish_reason) };
            }
        }
        catch {
            yield { type: 'error', message: `上游返回非 SSE 响应: ${nonSseAccum.slice(0, 200)}`, statusCode: 502 };
        }
    }
}
/** Parses Anthropic `/v1/messages` SSE streams into canonical events */
export async function* parseAnthropicSseStream(chunks) {
    let buf = '';
    let currentEvent = '';
    let toolIndex = -1;
    const blockIndexToToolIdx = new Map();
    let sawAnyDataLine = false;
    let nonSseAccum = '';
    const processLine = function* (rawLine) {
        const line = rawLine.replace(/\r$/, '');
        if (line === '') {
            currentEvent = '';
            return;
        }
        if (line.startsWith(':'))
            return;
        if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim().toLowerCase();
            return;
        }
        if (!line.startsWith('data:')) {
            if (!sawAnyDataLine && nonSseAccum.length < MAX_NON_SSE_BYTES)
                nonSseAccum += line;
            return;
        }
        sawAnyDataLine = true;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]')
            return;
        let obj;
        try {
            obj = JSON.parse(payload);
        }
        catch {
            return;
        }
        const evType = currentEvent || String(obj?.type || '').toLowerCase();
        if (evType === 'error' || obj?.type === 'error' || obj?.error) {
            const msg = obj?.error?.message || obj?.message || payload.slice(0, 300);
            const errType = String(obj?.error?.type || '').toLowerCase();
            const statusCode = errType === 'rate_limit_error'
                ? 429
                : errType === 'authentication_error'
                    ? 401
                    : errType === 'permission_error'
                        ? 403
                        : errType === 'invalid_request_error'
                            ? 400
                            : errType === 'request_too_large'
                                ? 413
                                : errType === 'overloaded_error'
                                    ? 503
                                    : 502;
            yield { type: 'error', message: String(msg), statusCode, rawPayload: obj };
            return;
        }
        if (evType === 'message_start') {
            const u = extractUsage(obj?.message?.usage);
            if (u)
                yield { type: 'usage', ...u };
            return;
        }
        if (evType === 'content_block_start') {
            const blk = obj?.content_block;
            if (blk?.type === 'tool_use') {
                toolIndex++;
                blockIndexToToolIdx.set(Number(obj.index ?? toolIndex), toolIndex);
                const preArgs = blk.input && typeof blk.input === 'object' && Object.keys(blk.input).length > 0
                    ? JSON.stringify(blk.input)
                    : undefined;
                yield {
                    type: 'tool_call',
                    index: toolIndex,
                    id: String(blk.id || `call_${crypto.randomBytes(6).toString('hex')}`),
                    name: String(blk.name || ''),
                    ...(preArgs ? { argumentsDelta: preArgs } : {}),
                };
            }
            else if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text) {
                yield { type: 'text', text: blk.text };
            }
            else if (blk?.type === 'thinking') {
                if (typeof blk.thinking === 'string' && blk.thinking) {
                    yield { type: 'reasoning', text: blk.thinking };
                }
                if (typeof blk.signature === 'string' && blk.signature) {
                    yield { type: 'thinking_signature', signature: blk.signature };
                }
            }
            else if (blk?.type === 'redacted_thinking' && typeof blk.data === 'string' && blk.data) {
                yield { type: 'redacted_thinking', data: blk.data };
            }
            return;
        }
        if (evType === 'content_block_delta') {
            const d = obj?.delta;
            if (!d)
                return;
            if (d.type === 'text_delta' && typeof d.text === 'string') {
                yield { type: 'text', text: d.text };
            }
            else if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
                yield { type: 'reasoning', text: d.thinking };
            }
            else if (d.type === 'signature_delta' && typeof d.signature === 'string' && d.signature) {
                yield { type: 'thinking_signature', signature: d.signature };
            }
            else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
                const tIdx = blockIndexToToolIdx.get(Number(obj.index ?? 0)) ?? Math.max(0, toolIndex);
                yield { type: 'tool_call', index: tIdx, argumentsDelta: d.partial_json };
            }
            return;
        }
        if (evType === 'message_delta') {
            const u = extractUsage(obj?.usage);
            if (u)
                yield { type: 'usage', ...u };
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
            for (const ev of processLine(line))
                yield ev;
        }
    }
    if (buf.trim()) {
        for (const ev of processLine(buf))
            yield ev;
    }
    if (!sawAnyDataLine && nonSseAccum.trim()) {
        try {
            const obj = JSON.parse(nonSseAccum.trim());
            if (obj?.error || (obj?.code != null && Number(obj.code) !== 0 && Number(obj.code) !== 200)) {
                const errMsg = String(typeof obj?.error === 'string'
                    ? obj.error
                    : obj?.error?.message || obj?.msg || obj?.message || nonSseAccum.slice(0, 200));
                yield { type: 'error', message: errMsg, statusCode: inferJsonErrorStatus(obj, errMsg), rawPayload: obj };
            }
            else if (Array.isArray(obj?.content)) {
                let tIdx = 0;
                for (const blk of obj.content) {
                    if (!blk || typeof blk !== 'object')
                        continue;
                    if (blk.type === 'thinking' && typeof blk.thinking === 'string' && blk.thinking) {
                        yield { type: 'reasoning', text: blk.thinking };
                        if (typeof blk.signature === 'string' && blk.signature) {
                            yield { type: 'thinking_signature', signature: blk.signature };
                        }
                    }
                    else if (blk.type === 'redacted_thinking' && typeof blk.data === 'string' && blk.data) {
                        yield { type: 'redacted_thinking', data: blk.data };
                    }
                    else if (blk.type === 'text' && typeof blk.text === 'string' && blk.text) {
                        yield { type: 'text', text: blk.text };
                    }
                    else if (blk.type === 'tool_use') {
                        yield {
                            type: 'tool_call',
                            index: tIdx++,
                            id: String(blk.id || `call_${crypto.randomBytes(6).toString('hex')}`),
                            name: String(blk.name || ''),
                            argumentsDelta: typeof blk.input === 'string' ? blk.input : JSON.stringify(blk.input ?? {}),
                        };
                    }
                }
                const u = extractUsage(obj.usage);
                if (u)
                    yield { type: 'usage', ...u };
                yield { type: 'finish', reason: mapStopReasonToCanonical(obj.stop_reason) };
            }
        }
        catch {
            yield { type: 'error', message: `Anthropic 上游返回非 SSE 响应: ${nonSseAccum.slice(0, 200)}`, statusCode: 502 };
        }
    }
}
/** Parses Trae native `/api/agent/v3/llm_utils_chat` SSE frames (`event: output`, `token_usage`, `done`, `error`) */
export async function* parseTraeSseStream(chunks) {
    let buf = '';
    let currentEvent = '';
    let sawAnyData = false;
    let nonSseAccum = '';
    let nextSyntheticToolIdx = 0;
    const syntheticToolIdxById = new Map();
    const isTraeInputTooLarge = (msg) => {
        const low = msg.toLowerCase();
        return (low.includes('context length') ||
            low.includes('too long') ||
            low.includes('too large') ||
            low.includes('token limit') ||
            low.includes('maximum context') ||
            low.includes('exceeds the maximum') ||
            low.includes('max_tokens') ||
            low.includes('prompt is too long'));
    };
    const processLine = function* (rawLine) {
        const line = rawLine.replace(/\r$/, '');
        if (line === '') {
            currentEvent = '';
            return;
        }
        if (line.startsWith(':') || line.startsWith('id:'))
            return;
        if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim().toLowerCase();
            return;
        }
        if (!line.startsWith('data:')) {
            if (!sawAnyData && nonSseAccum.length < MAX_NON_SSE_BYTES)
                nonSseAccum += line;
            return;
        }
        sawAnyData = true;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]')
            return;
        if (currentEvent === 'metadata' || currentEvent === 'timing_cost' || currentEvent === 'extra_info') {
            return;
        }
        let obj;
        try {
            obj = JSON.parse(payload);
        }
        catch {
            return;
        }
        if (currentEvent === 'error' || obj?.error || (obj?.code != null && Number(obj.code) !== 0 && Number(obj.code) !== 200)) {
            const code = Number(obj?.code ?? 0);
            const msg = String(obj?.error?.message || obj?.message || obj?.msg || payload.slice(0, 300));
            let statusCode = 502;
            if (code === 1001)
                statusCode = 401;
            else if (code === 1005 || code === 4008)
                statusCode = 429;
            else if (isTraeInputTooLarge(msg))
                statusCode = 413;
            else if (code === 4001)
                statusCode = 404;
            yield { type: 'error', message: code ? `Trae SOLO error code=${code}: ${msg}` : msg, statusCode, rawPayload: obj };
            return;
        }
        if (currentEvent === 'token_usage' || obj?.prompt_tokens != null || obj?.completion_tokens != null || obj?.usage != null || obj?.token_usage != null) {
            const u = extractUsage(obj?.usage?.usage ?? obj?.usage ?? obj?.token_usage ?? obj);
            if (u)
                yield { type: 'usage', ...u };
            if (currentEvent === 'token_usage')
                return;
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
                let toolIdx;
                if (tc.index != null && Number.isFinite(Number(tc.index))) {
                    toolIdx = Number(tc.index);
                    if (toolIdx >= nextSyntheticToolIdx)
                        nextSyntheticToolIdx = toolIdx + 1;
                }
                else if (tc.id && syntheticToolIdxById.has(String(tc.id))) {
                    toolIdx = syntheticToolIdxById.get(String(tc.id));
                }
                else if (tc.id) {
                    toolIdx = nextSyntheticToolIdx++;
                    syntheticToolIdxById.set(String(tc.id), toolIdx);
                }
                else {
                    toolIdx = tcs.length > 1 ? idx : Math.max(0, nextSyntheticToolIdx - 1);
                }
                // Strip SOLO-only keys (`namespace`, `partial_arguments`) while emitting clean canonical tool_call
                yield {
                    type: 'tool_call',
                    index: toolIdx,
                    id: tc.id ? String(tc.id) : undefined,
                    name: rawFn.name ? String(rawFn.name) : undefined,
                    argumentsDelta: typeof rawFn.arguments === 'string'
                        ? rawFn.arguments
                        : (rawFn.arguments && typeof rawFn.arguments === 'object' ? JSON.stringify(rawFn.arguments) : undefined),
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
            for (const ev of processLine(line))
                yield ev;
        }
    }
    if (buf.trim()) {
        for (const ev of processLine(buf))
            yield ev;
    }
    if (!sawAnyData && nonSseAccum.trim()) {
        try {
            const obj = JSON.parse(nonSseAccum.trim());
            const msg = obj?.message || obj?.msg || obj?.error?.message || nonSseAccum.slice(0, 200);
            yield { type: 'error', message: String(msg), statusCode: inferJsonErrorStatus(obj, msg), rawPayload: obj };
        }
        catch {
            yield { type: 'error', message: `Trae 上游返回异常响应: ${nonSseAccum.slice(0, 200)}`, statusCode: 502 };
        }
    }
}

export async function* parseOpenAiResponsesSseStream(chunks) {
    let buf = '';
    let currentEvent = '';
    let sawAnyData = false;
    let nonSseAccum = '';
    let toolIndex = -1;
    const itemIdToToolIdx = new Map();
    const textStreamedItems = new Set();
    const reasoningStreamedItems = new Set();
    const toolArgsStreamedItems = new Set();
    const compactionEmittedIds = new Set();
    const processLine = function* (rawLine) {
        const line = rawLine.replace(/\r$/, '');
        if (!line) {
            currentEvent = '';
            return;
        }
        if (line.startsWith(':'))
            return;
        if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim().toLowerCase();
            return;
        }
        if (!line.startsWith('data:')) {
            if (!sawAnyData && nonSseAccum.length < MAX_NON_SSE_BYTES)
                nonSseAccum += line;
            return;
        }
        sawAnyData = true;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]')
            return;
        let obj;
        try {
            obj = JSON.parse(payload);
        }
        catch {
            return;
        }
        const evType = String(obj?.type || currentEvent || '').toLowerCase();
        if (evType === 'error' || evType === 'response.failed' || obj?.error || obj?.response?.error || obj?.response?.status === 'failed') {
            const errObj = obj?.error || obj?.response?.error || {};
            const msg = errObj?.message || obj?.message || payload.slice(0, 300);
            const code = Number(errObj?.status ?? obj?.status ?? 0);
            const statusCode = code >= 400 && code < 600 ? code : inferJsonErrorStatus(obj, msg);
            yield { type: 'error', message: String(msg), statusCode, rawPayload: obj };
            return;
        }
        if ((evType === 'response.output_text.delta' || evType === 'response.refusal.delta') && typeof obj?.delta === 'string') {
            if (obj?.item_id)
                textStreamedItems.add(String(obj.item_id));
            yield { type: 'text', text: obj.delta };
            return;
        }
        if ((evType === 'response.reasoning_summary_text.delta' || evType === 'response.reasoning_text.delta') && typeof obj?.delta === 'string') {
            if (obj?.item_id)
                reasoningStreamedItems.add(String(obj.item_id));
            yield { type: 'reasoning', text: obj.delta };
            return;
        }
        if (evType === 'response.output_item.added' && obj?.item?.type === 'function_call') {
            toolIndex++;
            const itemId = String(obj.item.id || obj.item.call_id || toolIndex);
            itemIdToToolIdx.set(itemId, toolIndex);
            yield {
                type: 'tool_call',
                index: toolIndex,
                id: String(obj.item.call_id || obj.item.id || `call_${crypto.randomBytes(6).toString('hex')}`),
                name: String(obj.item.name || ''),
            };
            return;
        }
        if (evType === 'response.function_call_arguments.delta' && typeof obj?.delta === 'string') {
            const itemId = String(obj.item_id || '');
            if (itemId)
                toolArgsStreamedItems.add(itemId);
            const idx = itemIdToToolIdx.get(itemId) ?? Math.max(0, toolIndex);
            yield { type: 'tool_call', index: idx, argumentsDelta: obj.delta };
            return;
        }
        if (evType === 'response.output_item.done' && obj?.item && typeof obj.item === 'object') {
            const item = obj.item;
            const itemId = String(item.id || item.call_id || '');
            if (item.type === 'message' && Array.isArray(item.content) && (!itemId || !textStreamedItems.has(itemId))) {
                const txt = item.content.map((c) => (c?.type === 'refusal' ? String(c.refusal || '') : String(c?.text || ''))).join('');
                if (txt) {
                    if (itemId)
                        textStreamedItems.add(itemId);
                    yield { type: 'text', text: txt };
                }
            }
            else if (item.type === 'reasoning' && (!itemId || !reasoningStreamedItems.has(itemId))) {
                const parts = Array.isArray(item.summary) && item.summary.length > 0 ? item.summary : Array.isArray(item.content) ? item.content : [];
                const txt = parts.map((p) => String(p?.text || '')).filter(Boolean).join('\n\n');
                if (txt) {
                    if (itemId)
                        reasoningStreamedItems.add(itemId);
                    yield { type: 'reasoning', text: txt };
                }
            }
            else if (item.type === 'function_call') {
                const key = String(item.id || item.call_id || '');
                let idx = key ? itemIdToToolIdx.get(key) : undefined;
                if (idx === undefined) {
                    toolIndex++;
                    idx = toolIndex;
                    if (key)
                        itemIdToToolIdx.set(key, idx);
                    yield {
                        type: 'tool_call',
                        index: idx,
                        id: String(item.call_id || item.id || `call_${crypto.randomBytes(6).toString('hex')}`),
                        name: String(item.name || ''),
                    };
                }
                const argKey = String(item.id || item.call_id || '');
                if ((!argKey || !toolArgsStreamedItems.has(argKey)) && item.arguments) {
                    const argsStr = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments);
                    if (argsStr) {
                        if (argKey)
                            toolArgsStreamedItems.add(argKey);
                        yield { type: 'tool_call', index: idx, argumentsDelta: argsStr };
                    }
                }
            }
            else if ((item.type === 'compaction' || item.type === 'context_compaction') && typeof item.encrypted_content === 'string' && item.encrypted_content) {
                const cmpKey = itemId || item.encrypted_content;
                if (!compactionEmittedIds.has(cmpKey)) {
                    compactionEmittedIds.add(cmpKey);
                    yield {
                        type: 'compaction',
                        id: itemId || `cmp_${crypto.randomBytes(10).toString('hex')}`,
                        encryptedContent: item.encrypted_content,
                    };
                }
            }
            return;
        }
        if (evType === 'response.completed' || evType === 'response.incomplete') {
            if (Array.isArray(obj?.response?.output)) {
                for (const item of obj.response.output) {
                    if ((item?.type === 'compaction' || item?.type === 'context_compaction') && typeof item.encrypted_content === 'string' && item.encrypted_content) {
                        const cmpId = String(item.id || '');
                        const cmpKey = cmpId || item.encrypted_content;
                        if (!compactionEmittedIds.has(cmpKey)) {
                            compactionEmittedIds.add(cmpKey);
                            yield {
                                type: 'compaction',
                                id: cmpId || `cmp_${crypto.randomBytes(10).toString('hex')}`,
                                encryptedContent: item.encrypted_content,
                            };
                        }
                    }
                }
            }
            const u = extractUsage(obj?.response?.usage || obj?.usage);
            if (u)
                yield { type: 'usage', ...u };
            const hasTools = toolIndex >= 0 || (Array.isArray(obj?.response?.output) && obj.response.output.some((o) => o?.type === 'function_call'));
            const reason = evType === 'response.incomplete' ? 'length' : hasTools ? 'tool_calls' : 'stop';
            yield { type: 'finish', reason };
        }
    };
    for await (const chunk of chunks) {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
            for (const ev of processLine(line))
                yield ev;
        }
    }
    if (buf.trim()) {
        for (const ev of processLine(buf))
            yield ev;
    }
    if (!sawAnyData && nonSseAccum.trim()) {
        try {
            const obj = JSON.parse(nonSseAccum.trim());
            if (obj?.error) {
                const errMsg = String(obj.error.message || nonSseAccum.slice(0, 200));
                yield { type: 'error', message: errMsg, statusCode: inferJsonErrorStatus(obj, errMsg), rawPayload: obj };
                return;
            }
            let tIdx = 0;
            if (Array.isArray(obj?.output)) {
                for (const item of obj.output) {
                    if (item?.type === 'reasoning' && Array.isArray(item.summary)) {
                        for (const s of item.summary) {
                            if (s?.text) yield { type: 'reasoning', text: String(s.text) };
                        }
                    }
                    else if (item?.type === 'message' && Array.isArray(item.content)) {
                        for (const c of item.content) {
                            if (typeof c?.text === 'string' && c.text) yield { type: 'text', text: c.text };
                        }
                    }
                    else if (item?.type === 'function_call') {
                        yield {
                            type: 'tool_call',
                            index: tIdx++,
                            id: String(item.call_id || item.id || `call_${crypto.randomBytes(6).toString('hex')}`),
                            name: String(item.name || ''),
                            argumentsDelta: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
                        };
                    }
                    else if ((item?.type === 'compaction' || item?.type === 'context_compaction') && typeof item.encrypted_content === 'string' && item.encrypted_content) {
                        yield {
                            type: 'compaction',
                            id: String(item.id || `cmp_${crypto.randomBytes(10).toString('hex')}`),
                            encryptedContent: item.encrypted_content,
                        };
                    }
                }
            }
            else if (typeof obj?.output_text === 'string' && obj.output_text) {
                yield { type: 'text', text: obj.output_text };
            }
            const u = extractUsage(obj?.usage);
            if (u) yield { type: 'usage', ...u };
            yield { type: 'finish', reason: tIdx > 0 ? 'tool_calls' : 'stop' };
        }
        catch {
            yield { type: 'error', message: `Responses 上游返回非 SSE 响应: ${nonSseAccum.slice(0, 200)}`, statusCode: 502 };
        }
    }
}
export async function* parseGeminiSseStream(chunks) {
    let buffer = '';
    let nonSseAccum = '';
    let sawSseData = false;
    let toolIdx = 0;
    let sawToolCall = false;
    let finished = false;
    const processObj = function* (obj) {
        if (!obj || typeof obj !== 'object')
            return;
        if (obj.error) {
            const msg = typeof obj.error === 'string'
                ? obj.error
                : String(obj.error.message || JSON.stringify(obj.error));
            const code = Number(obj.error.code || 0) || inferJsonErrorStatus(obj, msg);
            yield { type: 'error', message: msg, statusCode: code >= 400 ? code : 502 };
            finished = true;
            return;
        }
        const cand = Array.isArray(obj.candidates) ? obj.candidates[0] : null;
        const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
        for (const p of parts) {
            if (!p || typeof p !== 'object')
                continue;
            if (typeof p.text === 'string' && p.text) {
                if (p.thought === true) {
                    yield { type: 'reasoning', text: p.text };
                }
                else {
                    yield { type: 'text', text: p.text };
                }
            }
            if (p.functionCall && typeof p.functionCall === 'object') {
                sawToolCall = true;
                const args = p.functionCall.args !== undefined ? p.functionCall.args : {};
                yield {
                    type: 'tool_call',
                    index: toolIdx++,
                    id: String(p.functionCall.id || `call_${crypto.randomBytes(6).toString('hex')}`),
                    name: String(p.functionCall.name || 'tool'),
                    argumentsDelta: typeof args === 'string' ? args : JSON.stringify(args),
                };
            }
        }
        if (obj.usageMetadata && typeof obj.usageMetadata === 'object') {
            const um = obj.usageMetadata;
            const inputTokens = Number(um.promptTokenCount ?? 0) || 0;
            const outBase = Number(um.candidatesTokenCount ?? 0) || 0;
            const outThoughts = Number(um.thoughtsTokenCount ?? 0) || 0;
            const cachedTokens = Number(um.cachedContentTokenCount ?? 0) || 0;
            yield {
                type: 'usage',
                inputTokens,
                outputTokens: outBase + outThoughts,
                cachedTokens,
            };
        }
        const fr = String(cand?.finishReason || '').toUpperCase();
        if (fr && fr !== 'FINISH_REASON_UNSPECIFIED') {
            const mapped = sawToolCall
                ? 'tool_calls'
                : fr === 'MAX_TOKENS'
                    ? 'length'
                    : fr === 'SAFETY' || fr === 'RECITATION' || fr === 'BLOCKLIST' || fr === 'PROHIBITED_CONTENT'
                        ? 'content_filter'
                        : 'stop';
            yield { type: 'finish', reason: mapped };
            finished = true;
        }
    };
    for await (const chunk of chunks) {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, idx).replace(/\r$/, '');
            buffer = buffer.slice(idx + 1);
            const trimmed = line.trim();
            if (!trimmed)
                continue;
            if (trimmed.startsWith('data:')) {
                sawSseData = true;
                const payload = trimmed.slice(5).trim();
                if (!payload || payload === '[DONE]')
                    continue;
                try {
                    const obj = JSON.parse(payload);
                    for (const ev of processObj(obj))
                        yield ev;
                }
                catch {
                    // ignore malformed SSE JSON chunk
                }
            }
            else if (!sawSseData && !trimmed.startsWith('event:') && !trimmed.startsWith(':')) {
                nonSseAccum += line + '\n';
            }
        }
    }
    if (buffer.trim()) {
        const trimmed = buffer.trim();
        if (trimmed.startsWith('data:')) {
            sawSseData = true;
            const payload = trimmed.slice(5).trim();
            if (payload && payload !== '[DONE]') {
                try {
                    const obj = JSON.parse(payload);
                    for (const ev of processObj(obj))
                        yield ev;
                }
                catch {}
            }
        }
        else if (!sawSseData) {
            nonSseAccum += buffer;
        }
    }
    if (!sawSseData && nonSseAccum.trim()) {
        try {
            const parsed = JSON.parse(nonSseAccum.trim());
            const items = Array.isArray(parsed) ? parsed : [parsed];
            for (const obj of items) {
                for (const ev of processObj(obj))
                    yield ev;
            }
        }
        catch {
            yield { type: 'error', message: `Gemini 上游返回非 SSE 响应: ${nonSseAccum.slice(0, 200)}`, statusCode: 502 };
            return;
        }
    }
    if (!finished) {
        yield { type: 'finish', reason: sawToolCall ? 'tool_calls' : 'stop' };
    }
}

async function* parseDoubaoSseStream(chunks, options = {}) {
    let buf = "";
    let currentEvent = "";
    let dataLines = [];
    let sawAnyEvent = false;
    let nonSseAccum = "";
    const history = new Map();
    let messageId = "default";
    let activeBlockKey = "";
    let inThinkingBlock = false;
    let finished = false;
    const toolTurn = options?.toolTurn && options.toolTurn.active ? options.toolTurn : null;
    let bufferedToolText = "";

    const extractCode = (obj) => {
        if (!obj || typeof obj !== "object") return 0;
        const list = [obj.upstream_code, obj.error_code, obj.error?.upstream_code, obj.error?.code, obj.data?.error_code, obj.code, obj.status_code];
        for (const c of list) {
            if (String(c) === "710022004") return 710022004;
        }
        for (const c of list) {
            if (/^\d{1,12}$/.test(String(c ?? ""))) {
                const n = Number(c);
                if (n !== 0 && n !== 200) return n;
            }
        }
        return 0;
    };

    const isVerify = (obj) => {
        if (extractCode(obj) === 710022004) return true;
        let dec = obj?.extra?.decision ?? obj?.decision;
        if (typeof dec === "string" && dec.length <= 65536) {
            try { dec = JSON.parse(dec); } catch { dec = null; }
        }
        return dec?.type === "verify";
    };

    const selectMsg = (id) => {
        if (id == null || String(id) === messageId) return;
        messageId = String(id);
        activeBlockKey = "";
    };

    const emitContent = function* (text, isThinking) {
        if (!text) return;
        if (isThinking) {
            yield { type: "reasoning", text };
        } else if (toolTurn) {
            bufferedToolText += text;
        } else {
            yield { type: "text", text };
        }
    };

    const processBlocks = function* (list, append) {
        if (!Array.isArray(list)) return;
        for (const item of list) {
            const bType = Number(item?.block_type);
            if (bType === 10040) {
                // Doubao thinking boundary marker (1st enters thinking, 2nd exits thinking)
                inThinkingBlock = !inThinkingBlock;
                activeBlockKey = "";
                history.delete(messageId + "\0default");
                const tb = item?.content?.thinking_block;
                if (typeof tb?.text === "string" && tb.text) {
                    yield { type: "reasoning", text: tb.text };
                }
                continue;
            }
            if (bType !== 10000) continue;
            const info = item?.content?.text_block;
            if (!info || typeof info !== "object") continue;
            const key = messageId + "\0" + String(item.block_id || "default");
            const prior = history.get(key);
            activeBlockKey = key;
            const flags = [info.icon_url, info.icon_url_dark];
            const hasThinkTag = flags.some((x) => typeof x === "string" && x.toLowerCase().includes("deep_think"));
            const thinking = hasThinkTag || inThinkingBlock || (flags.every((x) => x === undefined) && prior?.thinking === true);
            const before = prior?.thinking === thinking ? prior.text : "";
            if (typeof info.text !== "string") {
                history.set(key, { thinking, text: before });
                continue;
            }
            const nextText = info.text;
            history.set(key, { thinking, text: append ? before + nextText : nextText });
            const delta = append ? nextText : (nextText.startsWith(before) ? nextText.slice(before.length) : nextText);
            if (delta) yield* emitContent(delta, thinking);
        }
    };

    const handleFrame = function* (evName, rawData) {
        if (!rawData || rawData === "[DONE]") return;
        sawAnyEvent = true;
        let v;
        try {
            v = JSON.parse(rawData);
        } catch {
            return;
        }
        const code = extractCode(v);
        if (/ERR|^(?:error|gateway-error)$/i.test(evName) || v?.error || code !== 0 || isVerify(v)) {
            const verify = isVerify(v);
            const statusCode = code === 710012001 ? 401 : (verify || code === 710022002 ? 429 : 502);
            const msg = verify
                ? "豆包上游触发人工验证风控（710022004），请在豆包官网/客户端使用该账号完成验证后重试"
                : code === 710012001
                    ? "豆包登录会话已失效（710012001），请重新扫码或更新 Cookie"
                    : String(v?.error?.message || v?.message || v?.msg || ("豆包上游返回错误 code=" + code));
            yield { type: "error", message: msg, statusCode, rawPayload: v };
            finished = true;
            return;
        }
        const usage = v?.usage ?? v?.msg_finish_attr?.usage ?? v?.answer_finish_attr?.usage;
        if (usage && Number.isFinite(Number(usage.prompt_tokens)) && Number.isFinite(Number(usage.completion_tokens))) {
            yield {
                type: "usage",
                input: Number(usage.prompt_tokens) || 0,
                output: Number(usage.completion_tokens) || 0,
                cached: 0,
                cacheCreation: 0,
            };
        }
        const ev = String(evName || "").trim();
        if (ev === "SSE_REPLY_END") {
            if (v?.end_type == null || Number(v.end_type) === 3 || Number(v.end_type) === 1) {
                finished = true;
            }
            return;
        }
        if (ev === "CHUNK_DELTA") {
            if (typeof v?.text === "string" && v.text) {
                const key = activeBlockKey || (messageId + "\0default");
                const prior = history.get(key) || { thinking: inThinkingBlock, text: "" };
                history.set(key, { ...prior, text: prior.text + v.text });
                yield* emitContent(v.text, prior.thinking || inThinkingBlock);
            }
            return;
        }
        if (ev === "STREAM_MSG_NOTIFY") {
            selectMsg(v?.meta?.message_id);
            yield* processBlocks(v?.content?.content_block, true);
            return;
        }
        if (ev === "FULL_MSG_NOTIFY") {
            if (Number(v?.message?.user_type) === 2) {
                selectMsg(v.message.message_id);
                let list = Array.isArray(v.message.content_block) ? v.message.content_block : null;
                if (!list && typeof v.message.content === "string") {
                    try { const parsed = JSON.parse(v.message.content); if (Array.isArray(parsed)) list = parsed; } catch {}
                }
                if (list) yield* processBlocks(list, false);
            }
            return;
        }
        if (ev === "STREAM_CHUNK") {
            selectMsg(v?.message_id);
            for (const op of Array.isArray(v?.patch_op) ? v.patch_op : []) {
                if (Number(op?.patch_object) === 1) {
                    yield* processBlocks(op?.patch_value?.content_block, Number(op?.patch_type) === 1);
                }
            }
        }
    };

    const processLine = function* (rawLine) {
        const line = rawLine.replace(/\r$/, "");
        if (line === "") {
            if (dataLines.length > 0) {
                const ev = currentEvent;
                const dataStr = dataLines.join("\n");
                currentEvent = "";
                dataLines = [];
                yield* handleFrame(ev, dataStr);
            } else {
                currentEvent = "";
            }
            return;
        }
        if (line.startsWith(":") || line.startsWith("id:")) return;
        if (line.startsWith("event:")) {
            currentEvent = line.slice(6).trim();
            return;
        }
        if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).replace(/^ /, ""));
            return;
        }
        if (!sawAnyEvent && nonSseAccum.length < MAX_NON_SSE_BYTES) {
            nonSseAccum += line;
        }
    };

    for await (const chunk of chunks) {
        buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            for (const ev of processLine(line)) {
                yield ev;
                if (ev.type === "error") return;
            }
        }
    }
    if (buf) {
        for (const ev of processLine(buf)) {
            yield ev;
            if (ev.type === "error") return;
        }
    }
    if (dataLines.length > 0) {
        for (const ev of handleFrame(currentEvent, dataLines.join("\n"))) {
            yield ev;
            if (ev.type === "error") return;
        }
    }
    if (!sawAnyEvent && nonSseAccum.trim()) {
        let obj = null;
        try { obj = JSON.parse(nonSseAccum.trim()); } catch {}
        if (obj) {
            const code = extractCode(obj);
            const verify = isVerify(obj);
            const statusCode = code === 710012001 ? 401 : (verify || code === 710022002 ? 429 : 502);
            yield { type: "error", message: verify ? "豆包上游触发人工验证风控（710022004）" : String(obj.message || obj.msg || nonSseAccum.slice(0, 200)), statusCode, rawPayload: obj };
            return;
        }
    }
    let sawToolCall = false;
    if (toolTurn) {
        let parsed = null;
        const rawToolStr = bufferedToolText.trim();
        const unfenced = rawToolStr.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
        try { parsed = JSON.parse(unfenced); } catch {}
        if (!parsed && unfenced.includes(toolTurn.marker)) {
            const sIdx = unfenced.indexOf("{");
            const eIdx = unfenced.lastIndexOf("}");
            if (sIdx >= 0 && eIdx > sIdx) {
                try { parsed = JSON.parse(unfenced.slice(sIdx, eIdx + 1)); } catch {}
            }
        }
        const calls = parsed?.[toolTurn.marker];
        if (Array.isArray(calls) && calls.length > 0) {
            const allowed = new Set(toolTurn.names || []);
            let idx = 0;
            for (const c of calls) {
                if (c && typeof c.name === "string" && (!allowed.size || allowed.has(c.name))) {
                    sawToolCall = true;
                    yield {
                        type: "tool_call",
                        index: idx++,
                        id: "call_" + Math.random().toString(36).slice(2, 12),
                        name: c.name,
                        argumentsDelta: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments ?? {}),
                    };
                }
            }
        }
        if (!sawToolCall && bufferedToolText) {
            yield { type: "text", text: bufferedToolText };
        }
    }
    yield { type: "finish", reason: sawToolCall ? "tool_calls" : "stop" };
}

function findKiroJsonEnd(text, startPos) {
    if (startPos < 0 || text[startPos] !== '{')
        return -1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startPos; i < text.length; i++) {
        const ch = text[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === '\\' && inString) {
            escaped = true;
            continue;
        }
        if (ch === '"') {
            inString = !inString;
            continue;
        }
        if (inString)
            continue;
        if (ch === '{')
            depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0)
                return i;
        }
    }
    return -1;
}

export async function* parseKiroNativeStream(chunks) {
    const patterns = [
        ['{"content":', 'content'],
        ['{"name":', 'tool_start'],
        ['{"input":', 'tool_input'],
        ['{"stop":', 'tool_stop'],
        ['{"followupPrompt":', 'followup'],
        ['{"usage":', 'usage'],
        ['{"tokenUsage":', 'usage'],
        ['{"contextUsagePercentage":', 'context_usage'],
    ];
    let buf = '';
    let lastContent = null;
    let currentTool = null;
    let nextToolIdx = 0;
    let sawAny = false;
    const finalizeTool = () => {
        if (!currentTool)
            return null;
        let args = currentTool.function.arguments;
        if (typeof args === 'string') {
            const trimmed = args.trim();
            if (!trimmed)
                args = '{}';
            else {
                try {
                    args = JSON.stringify(JSON.parse(trimmed));
                }
                catch {
                    args = '{}';
                }
            }
        }
        else if (args && typeof args === 'object') {
            args = JSON.stringify(args);
        }
        else {
            args = '{}';
        }
        const ev = {
            type: 'tool_call',
            index: nextToolIdx++,
            id: currentTool.id,
            name: currentTool.function.name,
            argumentsDelta: args,
        };
        currentTool = null;
        return ev;
    };
    const processBuffer = function* () {
        while (true) {
            let pos = -1;
            let kind = null;
            for (const [needle, type] of patterns) {
                const at = buf.indexOf(needle);
                if (at !== -1 && (pos === -1 || at < pos)) {
                    pos = at;
                    kind = type;
                }
            }
            if (pos === -1)
                break;
            const end = findKiroJsonEnd(buf, pos);
            if (end === -1)
                break;
            const jsonStr = buf.slice(pos, end + 1);
            buf = buf.slice(end + 1);
            let data;
            try {
                data = JSON.parse(jsonStr);
            }
            catch {
                continue;
            }
            if (kind === 'content') {
                if (data.followupPrompt)
                    continue;
                const content = data.content;
                if (content === lastContent)
                    continue;
                lastContent = content;
                if (typeof content === 'string' && content.length > 0) {
                    sawAny = true;
                    yield { type: 'text', text: content };
                }
            }
            else if (kind === 'tool_start') {
                if (currentTool) {
                    const ev = finalizeTool();
                    if (ev) {
                        sawAny = true;
                        yield ev;
                    }
                }
                const rawInput = data.input;
                let args = '';
                if (rawInput && typeof rawInput === 'object')
                    args = Object.keys(rawInput).length > 0 ? JSON.stringify(rawInput) : '';
                else if (rawInput != null)
                    args = String(rawInput);
                currentTool = {
                    id: String(data.toolUseId || data.tool_use_id || `call_${crypto.randomBytes(6).toString('hex')}`),
                    function: { name: String(data.name || ''), arguments: args },
                };
                if (data.stop) {
                    const ev = finalizeTool();
                    if (ev) {
                        sawAny = true;
                        yield ev;
                    }
                }
            }
            else if (kind === 'tool_input') {
                if (currentTool) {
                    const rawInput = data.input;
                    if (rawInput && typeof rawInput === 'object')
                        currentTool.function.arguments += Object.keys(rawInput).length > 0 ? JSON.stringify(rawInput) : '';
                    else if (rawInput != null)
                        currentTool.function.arguments += String(rawInput);
                }
            }
            else if (kind === 'tool_stop') {
                if (currentTool && data.stop) {
                    const ev = finalizeTool();
                    if (ev) {
                        sawAny = true;
                        yield ev;
                    }
                }
            }
            else if (kind === 'usage') {
                // Kiro/CodeWhisperer reports camelCase (inputTokens/outputTokens/
                // cacheReadInputTokens/cacheWriteInputTokens); the shared
                // extractUsage only understands snake_case, so normalize first —
                // otherwise token usage is silently dropped and billing is zero.
                const raw = (data.usage && typeof data.usage === 'object' ? data.usage : null)
                    || (data.tokenUsage && typeof data.tokenUsage === 'object' ? data.tokenUsage : null)
                    || data;
                const norm = {
                    input_tokens: raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens,
                    output_tokens: raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens,
                    cache_read_input_tokens: raw.cacheReadInputTokens ?? raw.cache_read_input_tokens,
                    cache_creation_input_tokens: raw.cacheWriteInputTokens ?? raw.cache_creation_input_tokens,
                };
                const u = extractUsage(norm);
                if (u)
                    yield { type: 'usage', ...u };
            }
            else if (kind === 'context_usage') {
                // Context percentage is not a token count; usage is left to the gateway estimator.
            }
        }
    };
    for await (const chunk of chunks) {
        buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        for (const ev of processBuffer())
            yield ev;
    }
    for (const ev of processBuffer())
        yield ev;
    const tail = finalizeTool();
    if (tail) {
        sawAny = true;
        yield tail;
    }
    if (!sawAny)
        return;
    yield { type: 'finish', reason: nextToolIdx > 0 ? 'tool_calls' : 'stop' };
}
export function parseUpstreamStreamToCanonical(upstreamProtocol, chunks, options = {}) {
    if (upstreamProtocol === 'openai-responses')
        return parseOpenAiResponsesSseStream(chunks);
    if (upstreamProtocol === 'anthropic-messages')
        return parseAnthropicSseStream(chunks);
    if (upstreamProtocol === 'google-gemini')
        return parseGeminiSseStream(chunks);
    if (upstreamProtocol === 'trae-native')
        return parseTraeSseStream(chunks);
    if (upstreamProtocol === 'doubao-native')
        return parseDoubaoSseStream(chunks, options);
    if (upstreamProtocol === 'kiro-native')
        return parseKiroNativeStream(chunks);
    return parseOpenAiSseStream(chunks, options);
}
/**
 * First-Chunk Gate: pulls events from upstream until the FIRST meaningful content/tool/finish event arrives.
 * If upstream emits an error event or closes empty BEFORE yielding content, throws UpstreamStreamError
 * BEFORE HTTP 200 headers are committed — enabling transparent failover to the next account/channel!
 */
export async function openGatedCanonicalStream(source) {
    const iter = source[Symbol.asyncIterator]();
    const buffered = [];
    while (true) {
        const next = await iter.next();
        if (next.done) {
            if (buffered.some((e) => e.type === 'text' || e.type === 'reasoning' || e.type === 'tool_call' || e.type === 'compaction')) {
                break;
            }
            throw new UpstreamStreamError('上游返回空流（未产生任何内容）', 502);
        }
        const ev = next.value;
        if (ev.type === 'error') {
            if (typeof iter.return === 'function') {
                try {
                    await iter.return();
                }
                catch {
                    // ignore
                }
            }
            throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502, ev.rawPayload ?? null);
        }
        buffered.push(ev);
        if (ev.type === 'text' || ev.type === 'reasoning' || ev.type === 'tool_call' || ev.type === 'compaction') {
            break;
        }
    }
    async function* combined() {
        for (const ev of buffered)
            yield ev;
        try {
            while (true) {
                const next = await iter.next();
                if (next.done)
                    break;
                yield next.value;
            }
        }
        finally {
            if (typeof iter.return === 'function') {
                try {
                    await iter.return();
                }
                catch {
                    // ignore
                }
            }
        }
    }
    return { bufferedEvents: buffered, stream: combined() };
}
/** Formats canonical stream events into spec-compliant OpenAI Chat SSE chunks */
export async function* formatCanonicalToOpenAiSse(events, requestedModel, onUsage) {
    const id = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
    const created = Math.floor(Date.now() / 1000);
    let sentRole = false;
    let sawToolCall = false;
    let finishSent = false;
    const toolArgsEmitted = new Map();
    const usage = { input: 0, output: 0, cached: 0, cacheCreation: 0 };
    const emitChunk = (delta, finishReason = null) => `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: requestedModel,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
    const flushZeroArgTools = function* () {
        for (const [idx, hasArgs] of toolArgsEmitted.entries()) {
            if (!hasArgs) {
                toolArgsEmitted.set(idx, true);
                yield emitChunk({ tool_calls: [{ index: idx, function: { arguments: '{}' } }] });
            }
        }
    };
    const openAiToolIdxMap = new Map();
    const openAiToolIdByOutIdx = new Map();
    let nextOpenAiOutIdx = 0;
    for await (const ev of events) {
        if (ev.type === 'error') {
            throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502, ev.rawPayload ?? null);
        }
        if (ev.type === 'usage') {
            if (ev.cached > 0)
                usage.cached = Math.max(usage.cached, ev.cached);
            if (ev.cacheCreation > 0)
                usage.cacheCreation = Math.max(usage.cacheCreation, ev.cacheCreation);
            if (ev.input > 0)
                usage.input = Math.max(usage.input, ev.input);
            if (ev.output > 0)
                usage.output = Math.max(usage.output, ev.output);
            onUsage?.({ ...usage });
            continue;
        }
        if (!sentRole && (ev.type === 'text' || ev.type === 'reasoning' || ev.type === 'tool_call')) {
            sentRole = true;
            yield emitChunk({ role: 'assistant' });
        }
        if (ev.type === 'reasoning') {
            yield emitChunk({ reasoning_content: ev.text });
        }
        else if (ev.type === 'text') {
            yield emitChunk({ content: ev.text });
        }
        else if (ev.type === 'tool_call') {
            sawToolCall = true;
            let outIdx = openAiToolIdxMap.get(ev.index);
            if (outIdx === undefined || (ev.id && openAiToolIdByOutIdx.get(outIdx) && openAiToolIdByOutIdx.get(outIdx) !== ev.id)) {
                outIdx = nextOpenAiOutIdx++;
                openAiToolIdxMap.set(ev.index, outIdx);
                if (ev.id)
                    openAiToolIdByOutIdx.set(outIdx, ev.id);
            }
            else if (ev.id && !openAiToolIdByOutIdx.has(outIdx)) {
                openAiToolIdByOutIdx.set(outIdx, ev.id);
            }
            if (!toolArgsEmitted.has(outIdx)) {
                toolArgsEmitted.set(outIdx, false);
            }
            const tcDelta = { index: outIdx };
            if (ev.id) {
                tcDelta.id = ev.id;
                tcDelta.type = 'function';
            }
            const fn = {};
            if (ev.name)
                fn.name = ev.name;
            if (ev.argumentsDelta !== undefined && ev.argumentsDelta !== '') {
                fn.arguments = ev.argumentsDelta;
                toolArgsEmitted.set(outIdx, true);
            }
            else if (ev.id || ev.name) {
                fn.arguments = '';
            }
            if (Object.keys(fn).length > 0)
                tcDelta.function = fn;
            yield emitChunk({ tool_calls: [tcDelta] });
        }
        else if (ev.type === 'finish') {
            for (const f of flushZeroArgTools())
                yield f;
            if (!finishSent) {
                finishSent = true;
                yield emitChunk({}, sawToolCall && ev.reason === 'stop' ? 'tool_calls' : ev.reason);
            }
        }
    }
    for (const f of flushZeroArgTools())
        yield f;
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
export async function* formatCanonicalToAnthropicSse(events, requestedModel, onUsage) {
    const msgId = `msg_${crypto.randomBytes(12).toString('hex')}`;
    const usage = { input: 0, output: 0, cached: 0, cacheCreation: 0 };
    let nextBlockIdx = 0;
    let openBlockType = null;
    let openBlockIdx = -1;
    let openToolKey = null;
    let stopReason = 'end_turn';
    let sawTool = false;
    let messageStartSent = false;
    const toolBuffers = new Map();
    const indexToActiveKey = new Map();
    let nextToolSeq = 0;
    const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    const anthropicUsageObj = (includeOutput = true) => {
        const uncachedInput = Math.max(0, usage.input - usage.cached - usage.cacheCreation);
        const out = {
            input_tokens: uncachedInput,
            output_tokens: includeOutput ? usage.output : 0,
        };
        if (usage.cached > 0)
            out.cache_read_input_tokens = usage.cached;
        if (usage.cacheCreation > 0)
            out.cache_creation_input_tokens = usage.cacheCreation;
        return out;
    };
    const ensureMessageStart = () => {
        if (messageStartSent)
            return [];
        messageStartSent = true;
        return [
            sse('message_start', {
                type: 'message_start',
                message: {
                    id: msgId,
                    type: 'message',
                    role: 'assistant',
                    model: requestedModel,
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: anthropicUsageObj(false),
                },
            }),
        ];
    };
    const closeNonToolOrActiveBlock = () => {
        if (openBlockType === null)
            return '';
        const idx = openBlockIdx;
        const wasToolKey = openToolKey;
        openBlockType = null;
        openBlockIdx = -1;
        openToolKey = null;
        if (wasToolKey !== null) {
            const tb = toolBuffers.get(wasToolKey);
            if (tb)
                tb.closed = true;
        }
        return sse('content_block_stop', { type: 'content_block_stop', index: idx });
    };
    const flushAllBufferedTools = () => {
        const frames = [];
        const closed = closeNonToolOrActiveBlock();
        if (closed)
            frames.push(closed);
        for (const tb of toolBuffers.values()) {
            if (tb.emittedStart)
                continue;
            tb.emittedStart = true;
            tb.closed = true;
            const blkIdx = nextBlockIdx++;
            frames.push(sse('content_block_start', {
                type: 'content_block_start',
                index: blkIdx,
                content_block: {
                    type: 'tool_use',
                    id: tb.id || `toolu_${crypto.randomBytes(8).toString('hex')}`,
                    name: tb.name || 'tool',
                    input: {},
                },
            }));
            for (const delta of tb.argsParts) {
                if (delta) {
                    frames.push(sse('content_block_delta', {
                        type: 'content_block_delta',
                        index: blkIdx,
                        delta: { type: 'input_json_delta', partial_json: delta },
                    }));
                }
            }
            frames.push(sse('content_block_stop', { type: 'content_block_stop', index: blkIdx }));
        }
        toolBuffers.clear();
        indexToActiveKey.clear();
        return frames;
    };
    for await (const ev of events) {
        if (ev.type === 'error') {
            throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502, ev.rawPayload ?? null);
        }
        if (ev.type === 'usage') {
            if (ev.cached > 0)
                usage.cached = Math.max(usage.cached, ev.cached);
            if (ev.cacheCreation > 0)
                usage.cacheCreation = Math.max(usage.cacheCreation, ev.cacheCreation);
            if (ev.input > 0)
                usage.input = Math.max(usage.input, ev.input);
            if (ev.output > 0)
                usage.output = Math.max(usage.output, ev.output);
            onUsage?.({ ...usage });
            continue;
        }
        for (const ms of ensureMessageStart())
            yield ms;
        if (ev.type === 'reasoning') {
            if (openBlockType !== 'thinking') {
                for (const f of flushAllBufferedTools())
                    yield f;
                openBlockType = 'thinking';
                openBlockIdx = nextBlockIdx++;
                yield sse('content_block_start', {
                    type: 'content_block_start',
                    index: openBlockIdx,
                    content_block: { type: 'thinking', thinking: '', signature: '' },
                });
            }
            yield sse('content_block_delta', {
                type: 'content_block_delta',
                index: openBlockIdx,
                delta: { type: 'thinking_delta', thinking: ev.text },
            });
        }
        else if (ev.type === 'redacted_thinking' && ev.data) {
            for (const f of flushAllBufferedTools())
                yield f;
            const blkIdx = nextBlockIdx++;
            yield sse('content_block_start', {
                type: 'content_block_start',
                index: blkIdx,
                content_block: { type: 'redacted_thinking', data: ev.data },
            });
            yield sse('content_block_stop', { type: 'content_block_stop', index: blkIdx });
        }
        else if (ev.type === 'text') {
            if (openBlockType !== 'text') {
                for (const f of flushAllBufferedTools())
                    yield f;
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
        }
        else if (ev.type === 'thinking_signature') {
            if (openBlockType === 'thinking' && ev.signature) {
                yield sse('content_block_delta', {
                    type: 'content_block_delta',
                    index: openBlockIdx,
                    delta: { type: 'signature_delta', signature: ev.signature },
                });
            }
        }
        else if (ev.type === 'tool_call') {
            sawTool = true;
            let key = indexToActiveKey.get(ev.index);
            let tb = key !== undefined ? toolBuffers.get(key) : undefined;
            if (!tb || tb.closed || (ev.id && tb.id && ev.id !== tb.id)) {
                key = `tc_${ev.index}_${nextToolSeq++}`;
                tb = {
                    key,
                    index: ev.index,
                    id: ev.id || '',
                    name: ev.name || '',
                    argsParts: [],
                    emittedStart: false,
                    closed: false,
                    blockIdx: -1,
                };
                toolBuffers.set(key, tb);
                indexToActiveKey.set(ev.index, key);
            }
            else {
                if (ev.id)
                    tb.id = ev.id;
                if (ev.name)
                    tb.name = ev.name;
            }
            if (openBlockType === 'tool_use' && openToolKey === key && tb.emittedStart) {
                if (ev.argumentsDelta) {
                    yield sse('content_block_delta', {
                        type: 'content_block_delta',
                        index: openBlockIdx,
                        delta: { type: 'input_json_delta', partial_json: ev.argumentsDelta },
                    });
                }
            }
            else if (openBlockType !== 'tool_use' && tb.name && (tb.id || ev.argumentsDelta || tb.argsParts.length > 0) && !tb.emittedStart) {
                const closed = closeNonToolOrActiveBlock();
                if (closed)
                    yield closed;
                openBlockType = 'tool_use';
                openBlockIdx = nextBlockIdx++;
                openToolKey = key;
                tb.emittedStart = true;
                tb.blockIdx = openBlockIdx;
                if (!tb.id)
                    tb.id = `toolu_${crypto.randomBytes(8).toString('hex')}`;
                if (ev.argumentsDelta)
                    tb.argsParts.push(ev.argumentsDelta);
                yield sse('content_block_start', {
                    type: 'content_block_start',
                    index: openBlockIdx,
                    content_block: {
                        type: 'tool_use',
                        id: tb.id,
                        name: tb.name,
                        input: {},
                    },
                });
                for (const d of tb.argsParts) {
                    if (d) {
                        yield sse('content_block_delta', {
                            type: 'content_block_delta',
                            index: openBlockIdx,
                            delta: { type: 'input_json_delta', partial_json: d },
                        });
                    }
                }
                tb.argsParts = [];
            }
            else {
                if (ev.argumentsDelta)
                    tb.argsParts.push(ev.argumentsDelta);
            }
        }
        else if (ev.type === 'finish') {
            stopReason =
                ev.reason === 'tool_calls'
                    ? 'tool_use'
                    : ev.reason === 'length'
                        ? 'max_tokens'
                        : 'end_turn';
        }
    }
    for (const ms of ensureMessageStart())
        yield ms;
    for (const f of flushAllBufferedTools())
        yield f;
    yield sse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: sawTool && stopReason === 'end_turn' ? 'tool_use' : stopReason, stop_sequence: null },
        usage: anthropicUsageObj(true),
    });
    yield sse('message_stop', { type: 'message_stop' });
}
/** Formats canonical stream events into OpenAI Responses SSE chunks (for Codex CLI `/v1/responses`) */
export async function* formatCanonicalToResponsesSse(events, requestedModel, onUsage) {
    const respId = `resp_${crypto.randomBytes(12).toString('hex')}`;
    let rsItemId = `rs_${crypto.randomBytes(10).toString('hex')}`;
    const msgItemId = `msg_${crypto.randomBytes(10).toString('hex')}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const usage = { input: 0, output: 0, cached: 0, cacheCreation: 0 };
    let nextOutputIndex = 0;
    let reasoningIdx = -1;
    let reasoningClosed = false;
    let fullReasoning = '';
    let textIdx = -1;
    let fullText = '';
    let finishReason = 'stop';
    const toolMap = new Map();
    const indexToToolKey = new Map();
    let nextToolSeq = 0;
    const finalOutputEntries = [];
    const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
    const closeReasoningIfOpen = () => {
        if (reasoningIdx < 0 || reasoningClosed)
            return [];
        reasoningClosed = true;
        const rsDone = {
            id: rsItemId,
            type: 'reasoning',
            status: 'completed',
            summary: [{ type: 'summary_text', text: fullReasoning }],
        };
        finalOutputEntries.push({ outIdx: reasoningIdx, item: rsDone });
        return [
            sse('response.reasoning_summary_text.done', {
                item_id: rsItemId,
                output_index: reasoningIdx,
                summary_index: 0,
                text: fullReasoning,
            }),
            sse('response.reasoning_summary_part.done', {
                item_id: rsItemId,
                output_index: reasoningIdx,
                summary_index: 0,
                part: { type: 'summary_text', text: fullReasoning },
            }),
            sse('response.output_item.done', { output_index: reasoningIdx, item: rsDone }),
        ];
    };
    const baseResp = (status, output = [], outputText, incompleteDetails) => ({
        id: respId,
        object: 'response',
        created_at: createdAt,
        status,
        model: requestedModel,
        ...(incompleteDetails ? { incomplete_details: incompleteDetails } : {}),
        ...(outputText !== undefined ? { output_text: outputText } : {}),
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
            throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502, ev.rawPayload ?? null);
        }
        if (ev.type === 'usage') {
            if (ev.cached > 0)
                usage.cached = Math.max(usage.cached, ev.cached);
            if (ev.cacheCreation > 0)
                usage.cacheCreation = Math.max(usage.cacheCreation, ev.cacheCreation);
            if (ev.input > 0)
                usage.input = Math.max(usage.input, ev.input);
            if (ev.output > 0)
                usage.output = Math.max(usage.output, ev.output);
            onUsage?.({ ...usage });
            continue;
        }
        if (ev.type === 'finish') {
            finishReason = ev.reason || 'stop';
            continue;
        }
        if (ev.type === 'reasoning') {
            if (reasoningIdx < 0 || reasoningClosed) {
                rsItemId = `rs_${crypto.randomBytes(10).toString('hex')}`;
                reasoningIdx = nextOutputIndex++;
                reasoningClosed = false;
                fullReasoning = '';
                yield sse('response.output_item.added', {
                    output_index: reasoningIdx,
                    item: { id: rsItemId, type: 'reasoning', status: 'in_progress', summary: [] },
                });
                yield sse('response.reasoning_summary_part.added', {
                    item_id: rsItemId,
                    output_index: reasoningIdx,
                    summary_index: 0,
                    part: { type: 'summary_text', text: '' },
                });
            }
            fullReasoning += ev.text;
            yield sse('response.reasoning_summary_text.delta', {
                item_id: rsItemId,
                output_index: reasoningIdx,
                summary_index: 0,
                delta: ev.text,
            });
        }
        else if (ev.type === 'text') {
            for (const frame of closeReasoningIfOpen())
                yield frame;
            if (textIdx < 0) {
                textIdx = nextOutputIndex++;
                yield sse('response.output_item.added', {
                    output_index: textIdx,
                    item: { id: msgItemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
                });
                yield sse('response.content_part.added', {
                    item_id: msgItemId,
                    output_index: textIdx,
                    content_index: 0,
                    part: { type: 'output_text', text: '', annotations: [] },
                });
            }
            fullText += ev.text;
            yield sse('response.output_text.delta', {
                item_id: msgItemId,
                output_index: textIdx,
                content_index: 0,
                delta: ev.text,
            });
        }
        else if (ev.type === 'tool_call') {
            for (const frame of closeReasoningIfOpen())
                yield frame;
            let key = indexToToolKey.get(ev.index);
            let entry = key !== undefined ? toolMap.get(key) : undefined;
            if (!entry || (ev.id && entry.callId && ev.id !== entry.callId)) {
                key = `fc_${ev.index}_${nextToolSeq++}`;
                const outIdx = nextOutputIndex++;
                entry = {
                    outIdx,
                    itemId: `fc_${crypto.randomBytes(8).toString('hex')}`,
                    callId: ev.id || '',
                    name: ev.name || '',
                    args: '',
                    emittedAdded: false,
                    pendingDeltas: [],
                };
                toolMap.set(key, entry);
                indexToToolKey.set(ev.index, key);
            }
            else {
                if (ev.name)
                    entry.name = ev.name;
                if (ev.id && !entry.emittedAdded)
                    entry.callId = ev.id;
            }
            if (ev.argumentsDelta) {
                entry.args += ev.argumentsDelta;
                if (!entry.emittedAdded) {
                    entry.pendingDeltas.push(ev.argumentsDelta);
                }
            }
            if (!entry.emittedAdded && entry.name && (entry.callId || entry.args.length > 0)) {
                entry.emittedAdded = true;
                if (!entry.callId)
                    entry.callId = `call_${crypto.randomBytes(8).toString('hex')}`;
                yield sse('response.output_item.added', {
                    output_index: entry.outIdx,
                    item: {
                        id: entry.itemId,
                        type: 'function_call',
                        call_id: entry.callId,
                        name: entry.name,
                        arguments: '',
                        status: 'in_progress',
                    },
                });
                for (const d of entry.pendingDeltas) {
                    yield sse('response.function_call_arguments.delta', {
                        item_id: entry.itemId,
                        output_index: entry.outIdx,
                        delta: d,
                    });
                }
                entry.pendingDeltas = [];
            }
            else if (entry.emittedAdded && ev.argumentsDelta) {
                yield sse('response.function_call_arguments.delta', {
                    item_id: entry.itemId,
                    output_index: entry.outIdx,
                    delta: ev.argumentsDelta,
                });
            }
        }
    }
    for (const frame of closeReasoningIfOpen())
        yield frame;
    if (textIdx >= 0) {
        const msgDone = {
            id: msgItemId,
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: fullText, annotations: [] }],
        };
        yield sse('response.output_text.done', {
            item_id: msgItemId,
            output_index: textIdx,
            content_index: 0,
            text: fullText,
        });
        yield sse('response.content_part.done', {
            item_id: msgItemId,
            output_index: textIdx,
            content_index: 0,
            part: { type: 'output_text', text: fullText, annotations: [] },
        });
        yield sse('response.output_item.done', { output_index: textIdx, item: msgDone });
        finalOutputEntries.push({ outIdx: textIdx, item: msgDone });
    }
    for (const [, fc] of [...toolMap.entries()].sort((a, b) => a[1].outIdx - b[1].outIdx)) {
        if (!fc.callId)
            fc.callId = `call_${crypto.randomBytes(8).toString('hex')}`;
        if (!fc.emittedAdded) {
            fc.emittedAdded = true;
            fc.name = fc.name || 'tool';
            yield sse('response.output_item.added', {
                output_index: fc.outIdx,
                item: {
                    id: fc.itemId,
                    type: 'function_call',
                    call_id: fc.callId,
                    name: fc.name,
                    arguments: '',
                    status: 'in_progress',
                },
            });
            for (const d of fc.pendingDeltas) {
                yield sse('response.function_call_arguments.delta', {
                    item_id: fc.itemId,
                    output_index: fc.outIdx,
                    delta: d,
                });
            }
            fc.pendingDeltas = [];
        }
        const finalArgs = fc.args || '{}';
        const fcDone = {
            id: fc.itemId,
            type: 'function_call',
            call_id: fc.callId,
            name: fc.name || 'tool',
            arguments: finalArgs,
            status: 'completed',
        };
        yield sse('response.function_call_arguments.done', {
            item_id: fc.itemId,
            output_index: fc.outIdx,
            arguments: finalArgs,
        });
        yield sse('response.output_item.done', { output_index: fc.outIdx, item: fcDone });
        finalOutputEntries.push({ outIdx: fc.outIdx, item: fcDone });
    }
    const finalOutput = finalOutputEntries
        .sort((a, b) => a.outIdx - b.outIdx)
        .map((e) => e.item);
    const isIncomplete = finishReason === 'length' || finishReason === 'content_filter';
    if (isIncomplete) {
        const reason = finishReason === 'content_filter' ? 'content_filter' : 'max_output_tokens';
        yield sse('response.incomplete', { response: baseResp('incomplete', finalOutput, fullText, { reason }) });
    }
    else {
        yield sse('response.completed', { response: baseResp('completed', finalOutput, fullText) });
    }
}
async function* tapCanonicalEvents(events, capture) {
    const toolCallsMap = new Map();
    const indexToEntry = new Map();
    try {
        for await (const ev of events) {
            if (capture) {
                if (ev.type === 'text')
                    capture.text += ev.text;
                else if (ev.type === 'reasoning')
                    capture.reasoning += ev.text;
                else if (ev.type === 'finish' && ev.reason)
                    capture.finishReason = ev.reason;
                else if (ev.type === 'tool_call') {
                    let entry = indexToEntry.get(ev.index);
                    if (!entry || (ev.id && entry.id && ev.id !== entry.id)) {
                        entry = {
                            order: toolCallsMap.size,
                            index: ev.index,
                            id: ev.id || '',
                            name: ev.name || '',
                            arguments: '',
                        };
                        toolCallsMap.set(entry.order, entry);
                        indexToEntry.set(ev.index, entry);
                    }
                    else {
                        if (ev.id)
                            entry.id = ev.id;
                        if (ev.name)
                            entry.name = ev.name;
                    }
                    if (ev.argumentsDelta)
                        entry.arguments += ev.argumentsDelta;
                }
            }
            yield ev;
        }
    }
    finally {
        if (capture) {
            capture.toolCalls = [...toolCallsMap.values()]
                .sort((a, b) => a.index - b.index || a.order - b.order)
                .map(({ id, name, arguments: args }) => ({ id, name, arguments: args }));
        }
    }
}
/** Formats canonical stream events into a single OpenAI Responses v2 `compaction` output item SSE stream */
export async function* formatCanonicalToResponsesCompactionSse(events, requestedModel, onUsage) {
    const respId = `resp_${crypto.randomBytes(12).toString('hex')}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const usage = { input: 0, output: 0, cached: 0, cacheCreation: 0 };
    let fullText = '';
    let fullReasoning = '';
    let nativeCompaction = null;
    const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
    const baseResp = (status, output = []) => ({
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
            throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502, ev.rawPayload ?? null);
        }
        if (ev.type === 'usage') {
            if (ev.cached > 0)
                usage.cached = Math.max(usage.cached, ev.cached);
            if (ev.cacheCreation > 0)
                usage.cacheCreation = Math.max(usage.cacheCreation, ev.cacheCreation);
            if (ev.input > 0)
                usage.input = Math.max(usage.input, ev.input);
            if (ev.output > 0)
                usage.output = Math.max(usage.output, ev.output);
            onUsage?.({ ...usage });
            continue;
        }
        if (ev.type === 'compaction' && ev.encryptedContent) {
            nativeCompaction = {
                id: ev.id || `cmp_${crypto.randomBytes(10).toString('hex')}`,
                encryptedContent: ev.encryptedContent,
            };
        }
        else if (ev.type === 'text') {
            fullText += ev.text;
        }
        else if (ev.type === 'reasoning') {
            fullReasoning += ev.text;
        }
    }
    let cmpItem;
    if (nativeCompaction) {
        cmpItem = {
            id: nativeCompaction.id,
            type: 'compaction',
            encrypted_content: nativeCompaction.encryptedContent,
        };
    }
    else {
        const summary = fullText.trim() || fullReasoning.trim();
        if (!summary) {
            throw new UpstreamStreamError('上下文压缩上游未返回有效摘要内容', 502);
        }
        cmpItem = {
            id: `cmp_${crypto.randomBytes(10).toString('hex')}`,
            type: 'compaction',
            encrypted_content: encodeCompactionCapsule(summary),
        };
    }
    yield sse('response.output_item.added', { output_index: 0, item: cmpItem });
    yield sse('response.output_item.done', { output_index: 0, item: cmpItem });
    yield sse('response.completed', { response: baseResp('completed', [cmpItem]) });
}
export function formatCanonicalStreamForClient(clientProtocol, events, requestedModel, onUsage, capture, options = {}) {
    const tapped = capture ? tapCanonicalEvents(events, capture) : events;
    if (clientProtocol === 'anthropic') {
        return formatCanonicalToAnthropicSse(tapped, requestedModel, onUsage);
    }
    if (clientProtocol === 'responses') {
        if (options?.compactionMode) {
            return formatCanonicalToResponsesCompactionSse(tapped, requestedModel, onUsage);
        }
        return formatCanonicalToResponsesSse(tapped, requestedModel, onUsage);
    }
    return formatCanonicalToOpenAiSse(tapped, requestedModel, onUsage);
}
/** Collects a canonical stream into a complete non-streaming JSON payload for OpenAI / Anthropic / Responses */
export async function aggregateCanonicalStreamToJson(clientProtocol, events, requestedModel, options = {}) {
    let content = '';
    let reasoning = '';
    let thinkingSignature = '';
    const redactedThinkingBlocks = [];
    let nativeCompaction = null;
    let finishReason = 'stop';
    const usage = { input: 0, output: 0, cached: 0, cacheCreation: 0 };
    const toolCallsList = [];
    const indexToEntry = new Map();
    for await (const ev of events) {
        if (ev.type === 'error') {
            throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502, ev.rawPayload ?? null);
        }
        if (ev.type === 'text')
            content += ev.text;
        else if (ev.type === 'reasoning')
            reasoning += ev.text;
        else if (ev.type === 'compaction' && ev.encryptedContent)
            nativeCompaction = {
                id: ev.id || `cmp_${crypto.randomBytes(10).toString('hex')}`,
                encryptedContent: ev.encryptedContent,
            };
        else if (ev.type === 'thinking_signature' && ev.signature)
            thinkingSignature += ev.signature;
        else if (ev.type === 'redacted_thinking' && ev.data)
            redactedThinkingBlocks.push(ev.data);
        else if (ev.type === 'usage') {
            if (ev.cached > 0)
                usage.cached = Math.max(usage.cached, ev.cached);
            if (ev.cacheCreation > 0)
                usage.cacheCreation = Math.max(usage.cacheCreation, ev.cacheCreation);
            if (ev.input > 0)
                usage.input = Math.max(usage.input, ev.input);
            if (ev.output > 0)
                usage.output = Math.max(usage.output, ev.output);
        }
        else if (ev.type === 'tool_call') {
            let existing = indexToEntry.get(ev.index);
            if (!existing || (ev.id && existing.id && ev.id !== existing.id)) {
                existing = {
                    order: toolCallsList.length,
                    index: ev.index,
                    id: ev.id || `call_${crypto.randomBytes(6).toString('hex')}`,
                    name: ev.name || '',
                    arguments: '',
                };
                toolCallsList.push(existing);
                indexToEntry.set(ev.index, existing);
            }
            else {
                if (ev.id)
                    existing.id = ev.id;
                if (ev.name)
                    existing.name = ev.name;
            }
            if (ev.argumentsDelta)
                existing.arguments += ev.argumentsDelta;
        }
        else if (ev.type === 'finish') {
            finishReason = ev.reason;
        }
    }
    const toolCalls = toolCallsList.sort((a, b) => a.index - b.index || a.order - b.order);
    if (toolCalls.length > 0 && finishReason === 'stop') {
        finishReason = 'tool_calls';
    }
    const reconstructed = {
        text: content,
        reasoning,
        toolCalls: toolCalls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })),
        finishReason,
    };
    if (clientProtocol === 'anthropic') {
        const blocks = [];
        if (reasoning)
            blocks.push({ type: 'thinking', thinking: reasoning, signature: thinkingSignature || '' });
        for (const rt of redactedThinkingBlocks) {
            blocks.push({ type: 'redacted_thinking', data: rt });
        }
        if (content || toolCalls.length === 0)
            blocks.push({ type: 'text', text: content });
        for (const tc of toolCalls) {
            let parsedInput = {};
            try {
                const p = tc.arguments ? JSON.parse(tc.arguments) : {};
                parsedInput = p && typeof p === 'object' && !Array.isArray(p) ? p : { value: p };
            }
            catch {
                parsedInput = { raw: tc.arguments };
            }
            blocks.push({ type: 'tool_use', id: tc.id, name: tc.name || 'tool', input: parsedInput });
        }
        const uncachedInput = Math.max(0, usage.input - usage.cached - usage.cacheCreation);
        return {
            usage,
            reconstructed,
            payload: {
                id: `msg_${crypto.randomBytes(12).toString('hex')}`,
                type: 'message',
                role: 'assistant',
                model: requestedModel,
                content: blocks,
                stop_reason: finishReason === 'tool_calls'
                    ? 'tool_use'
                    : finishReason === 'length'
                        ? 'max_tokens'
                        : 'end_turn',
                stop_sequence: null,
                usage: {
                    input_tokens: uncachedInput,
                    output_tokens: usage.output,
                    cache_read_input_tokens: usage.cached,
                    ...(usage.cacheCreation > 0 ? { cache_creation_input_tokens: usage.cacheCreation } : {}),
                },
            },
        };
    }
    if (clientProtocol === 'responses') {
        if (options?.compactionMode || nativeCompaction) {
            let cmpItem;
            if (nativeCompaction) {
                cmpItem = {
                    id: nativeCompaction.id,
                    type: 'compaction',
                    encrypted_content: nativeCompaction.encryptedContent,
                };
            }
            else {
                const summary = content.trim() || reasoning.trim();
                if (!summary) {
                    throw new UpstreamStreamError('上下文压缩上游未返回有效摘要内容', 502);
                }
                cmpItem = {
                    id: `cmp_${crypto.randomBytes(10).toString('hex')}`,
                    type: 'compaction',
                    encrypted_content: encodeCompactionCapsule(summary),
                };
            }
            return {
                usage,
                reconstructed,
                payload: {
                    id: `resp_${crypto.randomBytes(12).toString('hex')}`,
                    object: 'response',
                    created_at: Math.floor(Date.now() / 1000),
                    status: 'completed',
                    model: requestedModel,
                    output: [cmpItem],
                    usage: {
                        input_tokens: usage.input,
                        output_tokens: usage.output,
                        total_tokens: usage.input + usage.output,
                        input_tokens_details: { cached_tokens: usage.cached },
                    },
                },
            };
        }
        const output = [];
        if (reasoning) {
            output.push({
                id: `rs_${crypto.randomBytes(10).toString('hex')}`,
                type: 'reasoning',
                status: 'completed',
                summary: [{ type: 'summary_text', text: reasoning }],
            });
        }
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
                name: tc.name || 'tool',
                arguments: tc.arguments || '{}',
                status: 'completed',
            });
        }
        const isIncomplete = finishReason === 'length' || finishReason === 'content_filter';
        return {
            usage,
            reconstructed,
            payload: {
                id: `resp_${crypto.randomBytes(12).toString('hex')}`,
                object: 'response',
                created_at: Math.floor(Date.now() / 1000),
                status: isIncomplete ? 'incomplete' : 'completed',
                ...(isIncomplete ? { incomplete_details: { reason: finishReason === 'content_filter' ? 'content_filter' : 'max_output_tokens' } } : {}),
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
    const message = {
        role: 'assistant',
        content: content || (toolCalls.length > 0 ? null : ''),
    };
    if (reasoning)
        message.reasoning_content = reasoning;
    if (toolCalls.length > 0) {
        message.tool_calls = toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name || 'tool', arguments: tc.arguments || '{}' },
        }));
    }
    return {
        usage,
        reconstructed,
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
//# sourceMappingURL=stream-translator.js.map