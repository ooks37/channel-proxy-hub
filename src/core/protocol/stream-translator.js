import crypto from 'node:crypto';
import { encodeCompactionCapsule, unwrapResponsesCustomToolInput } from './canonical.js';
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
const RESPONSES_BUILTIN_TOOL_ITEM_TYPES = new Set([
    'image_generation_call',
    'web_search_call',
    'file_search_call',
    'code_interpreter_call',
    'mcp_call',
    'mcp_list_tools',
    'mcp_approval_request',
    'local_shell_call',
    'computer_call',
    'tool_search_call',
]);
const RESPONSES_PASSTHROUGH_SSE_EVENTS = new Set([
    'response.image_generation_call.in_progress',
    'response.image_generation_call.generating',
    'response.image_generation_call.completed',
    'response.web_search_call.in_progress',
    'response.web_search_call.searching',
    'response.web_search_call.completed',
    'response.file_search_call.in_progress',
    'response.file_search_call.searching',
    'response.file_search_call.completed',
    'response.code_interpreter_call.in_progress',
    'response.code_interpreter_call.interpreting',
    'response.code_interpreter_call.completed',
    'response.code_interpreter_call_code.delta',
    'response.code_interpreter_call_code.done',
    'response.mcp_call.in_progress',
    'response.mcp_call.completed',
    'response.mcp_call.failed',
    'response.mcp_call_arguments.delta',
    'response.mcp_call_arguments.done',
    'response.mcp_list_tools.in_progress',
    'response.mcp_list_tools.completed',
    'response.mcp_list_tools.failed',
]);
function imageFormatToMime(fmt) {
    const f = String(fmt || '').trim().toLowerCase();
    if (f === 'jpeg' || f === 'jpg' || f === 'image/jpeg')
        return 'image/jpeg';
    if (f === 'webp' || f === 'image/webp')
        return 'image/webp';
    if (f === 'gif' || f === 'image/gif')
        return 'image/gif';
    if (f.startsWith('image/'))
        return f;
    return 'image/png';
}
function buildImageEventUrl(ev) {
    if (typeof ev?.url === 'string' && ev.url)
        return ev.url;
    if (typeof ev?.b64Json === 'string' && ev.b64Json)
        return `data:${ev.mimeType || 'image/png'};base64,${ev.b64Json}`;
    return '';
}
function extractImageEventB64(ev) {
    if (typeof ev?.b64Json === 'string' && ev.b64Json)
        return ev.b64Json;
    if (typeof ev?.url === 'string') {
        const m = /^data:[^;,]+(?:;[^,]*?)?;base64,(.+)$/s.exec(ev.url);
        if (m)
            return m[1];
    }
    return '';
}
function normalizeOpenAiImagePart(part) {
    if (!part || typeof part !== 'object')
        return null;
    const rawUrl = typeof part.image_url === 'string'
        ? part.image_url
        : typeof part.image_url?.url === 'string'
            ? part.image_url.url
            : typeof part.url === 'string'
                ? part.url
                : '';
    const rawB64 = typeof part.b64_json === 'string'
        ? part.b64_json
        : typeof part.data === 'string'
            ? part.data
            : '';
    if (!rawUrl && !rawB64)
        return null;
    const mimeType = imageFormatToMime(part.mime_type || part.mimeType || part.output_format);
    return {
        type: 'image',
        url: rawUrl || `data:${mimeType};base64,${rawB64}`,
        ...(rawB64 ? { b64Json: rawB64 } : {}),
        mimeType,
        ...(typeof part.revised_prompt === 'string' && part.revised_prompt ? { revisedPrompt: part.revised_prompt } : {}),
    };
}
export function inferJsonErrorStatus(obj, msg) {
    const hwCode = typeof obj?.error_code === 'string' ? obj.error_code.trim() : '';
    if (hwCode) {
        const hwUpper = hwCode.toUpperCase();
        if (hwUpper.includes('APIG.0301') || hwUpper.includes('APIG.0303') || hwUpper.includes('APIG.0602') || hwUpper.includes('STS5.1804') || hwUpper.includes('STS5.1806') || hwUpper === 'INVALID_GRANT')
            return 401;
        if (hwUpper === 'TM.00001041' || hwUpper === 'TM.00001050' || hwUpper === 'TM.000010051')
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
    if (rawCode === 1001 || rawCode === 410000 || rawCode === 400000 || rawCode === 1006 || rawCode === 10112)
        return 401;
    if (rawCode === 6004 || rawCode === 1302 || rawCode === 1005 || rawCode === 4008 || rawCode === 810000 || rawCode === 9074)
        return 429;
    if (rawCode === 11101 || rawCode === 100004 || rawCode === 100041)
        return 400;
    const errType = String(obj?.error?.type || obj?.error?.code || obj?.errorCode || obj?.error_code || obj?.Code || '').toLowerCase();
    const lowMsg = String(msg || '').toLowerCase();
    if (errType.includes('rate_limit') || /rate.?limit|too many requests|quota|余额不足|积分不足|额度|超出频率|已用完|已耗尽/.test(lowMsg))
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
    if (s === 'length' || s === 'max_tokens' || s === 'max_output_tokens')
        return 'length';
    if (s === 'content_filter' || s === 'refusal')
        return 'content_filter';
    if (s === 'compaction')
        return 'compaction';
    if (s === 'pause_turn')
        return 'pause_turn';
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
    const reasoningTokens = safeInt(u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.thinking_tokens ?? 0);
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
    return { input, output, cached, cacheCreation, ...(reasoningTokens > 0 ? { reasoningTokens } : {}) };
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
        else if (Array.isArray(delta.content)) {
            for (const part of delta.content) {
                if (typeof part === 'string' && part) {
                    sawRealContent = true;
                    yield { type: 'text', text: part };
                }
                else if (part && typeof part === 'object') {
                    if ((part.type === 'text' || part.type === 'output_text') && typeof part.text === 'string' && part.text) {
                        sawRealContent = true;
                        yield { type: 'text', text: part.text };
                    }
                    else if (part.type === 'image_url' || part.type === 'output_image' || part.type === 'image' || part.image_url || part.b64_json) {
                        const imgEv = normalizeOpenAiImagePart(part);
                        if (imgEv) {
                            sawRealContent = true;
                            yield imgEv;
                        }
                    }
                }
            }
        }
        if (Array.isArray(delta.images)) {
            for (const img of delta.images) {
                const imgEv = normalizeOpenAiImagePart(img);
                if (imgEv) {
                    sawRealContent = true;
                    yield imgEv;
                }
            }
        }
        if (delta.audio && typeof delta.audio === 'object') {
            sawRealContent = true;
            yield {
                type: 'audio',
                ...(delta.audio.id ? { id: String(delta.audio.id) } : {}),
                ...(typeof delta.audio.data === 'string' ? { data: delta.audio.data } : {}),
                ...(typeof delta.audio.transcript === 'string' ? { transcript: delta.audio.transcript } : {}),
                ...(delta.audio.expires_at != null ? { expiresAt: delta.audio.expires_at } : {}),
            };
        }
        if (Array.isArray(delta.annotations)) {
            for (const ann of delta.annotations) {
                if (ann && typeof ann === 'object') {
                    yield { type: 'annotation', annotation: ann };
                }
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
                else if (Array.isArray(msgObj.content)) {
                    for (const part of msgObj.content) {
                        if (typeof part === 'string' && part) {
                            yield { type: 'text', text: part };
                        }
                        else if (part && typeof part === 'object') {
                            if ((part.type === 'text' || part.type === 'output_text') && typeof part.text === 'string' && part.text) {
                                yield { type: 'text', text: part.text };
                            }
                            else {
                                const imgEv = normalizeOpenAiImagePart(part);
                                if (imgEv)
                                    yield imgEv;
                            }
                        }
                    }
                }
                if (Array.isArray(msgObj.images)) {
                    for (const img of msgObj.images) {
                        const imgEv = normalizeOpenAiImagePart(img);
                        if (imgEv)
                            yield imgEv;
                    }
                }
                if (msgObj.audio && typeof msgObj.audio === 'object') {
                    yield {
                        type: 'audio',
                        ...(msgObj.audio.id ? { id: String(msgObj.audio.id) } : {}),
                        ...(typeof msgObj.audio.data === 'string' ? { data: msgObj.audio.data } : {}),
                        ...(typeof msgObj.audio.transcript === 'string' ? { transcript: msgObj.audio.transcript } : {}),
                        ...(msgObj.audio.expires_at != null ? { expiresAt: msgObj.audio.expires_at } : {}),
                    };
                }
                if (Array.isArray(msgObj.annotations)) {
                    for (const ann of msgObj.annotations) {
                        if (ann && typeof ann === 'object')
                            yield { type: 'annotation', annotation: ann };
                    }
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
            else if (blk?.type === 'compaction' && typeof blk.content === 'string' && blk.content) {
                yield { type: 'anthropic_compaction', text: blk.content };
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
            else if (d.type === 'compaction_delta' && typeof d.content === 'string') {
                yield { type: 'anthropic_compaction', text: d.content };
            }
            else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
                const tIdx = blockIndexToToolIdx.get(Number(obj.index ?? 0)) ?? Math.max(0, toolIndex);
                yield { type: 'tool_call', index: tIdx, argumentsDelta: d.partial_json };
            }
            return;
        }
        if (evType === 'message_delta') {
            if (obj?.context_management && typeof obj.context_management === 'object') {
                yield { type: 'context_management', contextManagement: obj.context_management };
            }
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
                    else if (blk.type === 'compaction' && typeof blk.content === 'string' && blk.content) {
                        yield { type: 'anthropic_compaction', text: blk.content };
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
                if (obj.context_management && typeof obj.context_management === 'object') {
                    yield { type: 'context_management', contextManagement: obj.context_management };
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
    const builtinDoneIds = new Set();
    const emittedAnnotationKeys = new Set();
    const emitAnnotationOnce = function* (ann, meta = null) {
        if (!ann || typeof ann !== 'object')
            return;
        const key = JSON.stringify(ann);
        if (emittedAnnotationKeys.has(key))
            return;
        emittedAnnotationKeys.add(key);
        yield { type: 'annotation', annotation: ann, ...(meta || {}) };
    };
    const emitBuiltinDoneOnce = function* (item) {
        if (!item || typeof item !== 'object' || !RESPONSES_BUILTIN_TOOL_ITEM_TYPES.has(item.type))
            return;
        const itemKey = String(item.id || item.call_id || `${item.type}:${builtinDoneIds.size}`);
        if (builtinDoneIds.has(itemKey))
            return;
        builtinDoneIds.add(itemKey);
        yield { type: 'responses_item', eventType: 'response.output_item.done', item };
        if (item.type === 'image_generation_call' && typeof item.result === 'string' && item.result) {
            const mimeType = imageFormatToMime(item.output_format);
            yield {
                type: 'image',
                id: String(item.id || ''),
                b64Json: item.result,
                url: `data:${mimeType};base64,${item.result}`,
                mimeType,
                revisedPrompt: typeof item.revised_prompt === 'string' ? item.revised_prompt : '',
                fromResponsesItem: true,
            };
        }
    };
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
        if (evType === 'response.output_text.annotation.added' && obj?.annotation && typeof obj.annotation === 'object') {
            yield* emitAnnotationOnce(obj.annotation, {
                itemId: obj.item_id ? String(obj.item_id) : undefined,
                contentIndex: obj.content_index ?? 0,
                annotationIndex: obj.annotation_index ?? 0,
            });
            return;
        }
        if (evType === 'response.image_generation_call.partial_image' && typeof obj?.partial_image_b64 === 'string' && obj.partial_image_b64) {
            const mimeType = imageFormatToMime(obj.output_format);
            yield {
                type: 'image',
                partial: true,
                partialIndex: Number(obj.partial_image_index ?? 0) || 0,
                id: String(obj.item_id || ''),
                b64Json: obj.partial_image_b64,
                mimeType,
                fromResponsesItem: true,
                rawEvent: obj,
            };
            return;
        }
        if (RESPONSES_PASSTHROUGH_SSE_EVENTS.has(evType)) {
            yield { type: 'responses_item', eventType: evType, rawEvent: obj };
            return;
        }
        if ((evType === 'response.reasoning_summary_text.delta' || evType === 'response.reasoning_text.delta') && typeof obj?.delta === 'string') {
            if (obj?.item_id)
                reasoningStreamedItems.add(String(obj.item_id));
            yield { type: 'reasoning', text: obj.delta };
            return;
        }
        if (evType === 'response.output_item.added' && obj?.item && RESPONSES_BUILTIN_TOOL_ITEM_TYPES.has(obj.item.type)) {
            yield { type: 'responses_item', eventType: 'response.output_item.added', item: obj.item };
            return;
        }
        if (evType === 'response.output_item.added' && (obj?.item?.type === 'function_call' || obj?.item?.type === 'custom_tool_call')) {
            const isCustom = obj.item.type === 'custom_tool_call';
            toolIndex++;
            const itemId = String(obj.item.id || obj.item.call_id || toolIndex);
            itemIdToToolIdx.set(itemId, toolIndex);
            yield {
                type: 'tool_call',
                index: toolIndex,
                id: String(obj.item.call_id || obj.item.id || `call_${crypto.randomBytes(6).toString('hex')}`),
                name: String(obj.item.name || ''),
                ...(isCustom ? { isCustomTool: true } : {}),
            };
            return;
        }
        if ((evType === 'response.function_call_arguments.delta' || evType === 'response.custom_tool_call_input.delta') && typeof obj?.delta === 'string') {
            const isCustom = evType === 'response.custom_tool_call_input.delta';
            const itemId = String(obj.item_id || '');
            if (itemId)
                toolArgsStreamedItems.add(itemId);
            const idx = itemIdToToolIdx.get(itemId) ?? Math.max(0, toolIndex);
            yield { type: 'tool_call', index: idx, argumentsDelta: obj.delta, ...(isCustom ? { isCustomTool: true } : {}) };
            return;
        }
        if (evType === 'response.function_call_arguments.done' || evType === 'response.custom_tool_call_input.done') {
            const isCustom = evType === 'response.custom_tool_call_input.done';
            const itemId = String(obj?.item_id || '');
            const fullRaw = isCustom ? obj?.input : obj?.arguments;
            if ((!itemId || !toolArgsStreamedItems.has(itemId)) && fullRaw != null && fullRaw !== '') {
                const argsStr = typeof fullRaw === 'string' ? fullRaw : JSON.stringify(fullRaw);
                if (argsStr) {
                    if (itemId)
                        toolArgsStreamedItems.add(itemId);
                    const idx = itemIdToToolIdx.get(itemId) ?? Math.max(0, toolIndex);
                    yield { type: 'tool_call', index: idx, argumentsDelta: argsStr, ...(isCustom ? { isCustomTool: true } : {}) };
                }
            }
            return;
        }
        if (evType === 'response.output_item.done' && obj?.item && typeof obj.item === 'object') {
            const item = obj.item;
            const itemId = String(item.id || item.call_id || '');
            if (item.type === 'message' && Array.isArray(item.content)) {
                if (!itemId || !textStreamedItems.has(itemId)) {
                    const txt = item.content.map((c) => (c?.type === 'refusal' ? String(c.refusal || '') : String(c?.text || ''))).join('');
                    if (txt) {
                        if (itemId)
                            textStreamedItems.add(itemId);
                        yield { type: 'text', text: txt };
                    }
                }
                for (const c of item.content) {
                    if (Array.isArray(c?.annotations)) {
                        for (const ann of c.annotations) {
                            yield* emitAnnotationOnce(ann);
                        }
                    }
                }
            }
            else if (RESPONSES_BUILTIN_TOOL_ITEM_TYPES.has(item.type)) {
                yield* emitBuiltinDoneOnce(item);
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
            else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
                const isCustom = item.type === 'custom_tool_call';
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
                        ...(isCustom ? { isCustomTool: true } : {}),
                    };
                }
                const argKey = String(item.id || item.call_id || '');
                const rawPayload = isCustom ? item.input : item.arguments;
                if ((!argKey || !toolArgsStreamedItems.has(argKey)) && rawPayload != null && rawPayload !== '') {
                    const argsStr = typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload);
                    if (argsStr) {
                        if (argKey)
                            toolArgsStreamedItems.add(argKey);
                        yield { type: 'tool_call', index: idx, argumentsDelta: argsStr, ...(isCustom ? { isCustomTool: true } : {}) };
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
                    else if (item && RESPONSES_BUILTIN_TOOL_ITEM_TYPES.has(item.type)) {
                        yield* emitBuiltinDoneOnce(item);
                    }
                    else if (item?.type === 'message' && Array.isArray(item.content)) {
                        const mId = String(item.id || '');
                        if (!mId || !textStreamedItems.has(mId)) {
                            const txt = item.content.map((c) => (c?.type === 'refusal' ? String(c.refusal || '') : String(c?.text || ''))).join('');
                            if (txt) {
                                if (mId)
                                    textStreamedItems.add(mId);
                                yield { type: 'text', text: txt };
                            }
                        }
                        for (const c of item.content) {
                            if (Array.isArray(c?.annotations)) {
                                for (const ann of c.annotations)
                                    yield* emitAnnotationOnce(ann);
                            }
                        }
                    }
                }
            }
            const u = extractUsage(obj?.response?.usage || obj?.usage);
            if (u)
                yield { type: 'usage', ...u };
            const hasTools = toolIndex >= 0 || (Array.isArray(obj?.response?.output) && obj.response.output.some((o) => o?.type === 'function_call' || o?.type === 'custom_tool_call'));
            const incReason = String(obj?.response?.incomplete_details?.reason || '').toLowerCase();
            const reason = evType === 'response.incomplete'
                ? (incReason === 'content_filter' ? 'content_filter' : 'length')
                : hasTools ? 'tool_calls' : 'stop';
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
                            if (Array.isArray(c?.annotations)) {
                                for (const ann of c.annotations) yield* emitAnnotationOnce(ann);
                            }
                        }
                    }
                    else if (item && RESPONSES_BUILTIN_TOOL_ITEM_TYPES.has(item.type)) {
                        yield* emitBuiltinDoneOnce(item);
                    }
                    else if (item?.type === 'function_call' || item?.type === 'custom_tool_call') {
                        const isCustom = item.type === 'custom_tool_call';
                        const rawPayload = isCustom ? item.input : item.arguments;
                        yield {
                            type: 'tool_call',
                            index: tIdx++,
                            id: String(item.call_id || item.id || `call_${crypto.randomBytes(6).toString('hex')}`),
                            name: String(item.name || ''),
                            argumentsDelta: typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload ?? {}),
                            ...(isCustom ? { isCustomTool: true } : {}),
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
            const inline = p.inlineData || p.inline_data;
            if (inline && typeof inline.data === 'string' && inline.data) {
                const mime = String(inline.mimeType || inline.mime_type || 'image/png');
                if (mime.startsWith('image/')) {
                    yield {
                        type: 'image',
                        b64Json: inline.data,
                        mimeType: mime,
                        url: `data:${mime};base64,${inline.data}`,
                    };
                }
                else if (mime.startsWith('audio/')) {
                    yield {
                        type: 'audio',
                        data: inline.data,
                        format: mime,
                    };
                }
            }
        }
        if (obj.usageMetadata && typeof obj.usageMetadata === 'object') {
            const um = obj.usageMetadata;
            const input = Number(um.promptTokenCount ?? 0) || 0;
            const outBase = Number(um.candidatesTokenCount ?? 0) || 0;
            const outThoughts = Number(um.thoughtsTokenCount ?? 0) || 0;
            const cached = Number(um.cachedContentTokenCount ?? 0) || 0;
            const output = outBase + outThoughts;
            if (input > 0 || output > 0 || cached > 0) {
                yield {
                    type: 'usage',
                    input,
                    output,
                    cached,
                    cacheCreation: 0,
                    ...(outThoughts > 0 ? { reasoningTokens: outThoughts } : {}),
                };
            }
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

/**
 * Cloud Code Assist (v1internal) wraps each GenerateContentResponse in a
 * `{ response: {...}, traceId }` envelope. Unwrap it into the plain Gemini SSE
 * shape before handing off to parseGeminiSseStream.
 */
async function* unwrapCloudCodeGeminiChunks(chunks) {
    let buf = '';
    const flushLine = function* (line) {
        const raw = line.replace(/\r$/, '');
        if (!raw.startsWith('data:'))
            return;
        const payload = raw.slice(5).trim();
        if (!payload || payload === '[DONE]') {
            yield `data: ${payload}\n\n`;
            return;
        }
        try {
            const obj = JSON.parse(payload);
            if (obj && typeof obj === 'object' && obj.error) {
                yield `data: ${JSON.stringify({ error: obj.error })}\n\n`;
                return;
            }
            const inner = obj && typeof obj === 'object' && obj.response && typeof obj.response === 'object'
                ? obj.response
                : obj;
            yield `data: ${JSON.stringify(inner)}\n\n`;
        }
        catch {
            yield `data: ${payload}\n\n`;
        }
    };
    for await (const chunk of chunks) {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            yield* flushLine(line);
        }
    }
    if (buf)
        yield* flushLine(buf);
}

export function parseCloudCodeGeminiSseStream(chunks) {
    return parseGeminiSseStream(unwrapCloudCodeGeminiChunks(chunks));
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
    const seenMediaUrls = new Set();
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
            if (bType === 2074 || item?.content?.creation_block || item?.content?.image_block || item?.content?.video_block) {
                const cb = item?.content?.creation_block || item?.content || {};
                const creations = Array.isArray(cb.creations) ? cb.creations : [];
                for (const c of creations) {
                    if (!c || typeof c !== "object") continue;
                    const img = c.image;
                    if (img && typeof img === "object") {
                        const imgUrl = String(
                            img.image_ori?.url ||
                            img.image_ori_raw?.url ||
                            img.image_preview?.url ||
                            img.image_raw?.url ||
                            img.image_thumb?.url ||
                            img.url ||
                            ""
                        ).trim();
                        if (imgUrl && !seenMediaUrls.has(imgUrl)) {
                            seenMediaUrls.add(imgUrl);
                            const revised = String(c.prompt || img.prompt || "").trim();
                            yield { type: "image", url: imgUrl, ...(revised ? { revisedPrompt: revised } : {}) };
                        }
                    }
                    const vid = c.video;
                    if (vid && typeof vid === "object") {
                        const vidUrl = String(
                            vid.transcoded_video?.origin?.video_url ||
                            vid.play_url ||
                            vid.download_url ||
                            vid.video_url ||
                            vid.url ||
                            ""
                        ).trim();
                        const taskId = String(vid.task_id || c.task_id || c.id || "").trim();
                        if ((vidUrl || taskId) && !seenMediaUrls.has(vidUrl || `vid:${taskId}`)) {
                            seenMediaUrls.add(vidUrl || `vid:${taskId}`);
                            const coverUrl = String(vid.cover_url || vid.poster_url || "").trim();
                            yield {
                                type: "video",
                                ...(vidUrl ? { url: vidUrl } : {}),
                                ...(coverUrl ? { coverUrl } : {}),
                                ...(taskId ? { taskId } : {}),
                            };
                        }
                    }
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

export async function* parseKiroNativeStream(chunks, options = {}) {
    const toolNameMap = options?.toolNameMap && typeof options.toolNameMap === 'object' ? options.toolNameMap : null;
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
        const rawToolName = currentTool.function.name;
        const ev = {
            type: 'tool_call',
            index: nextToolIdx++,
            id: currentTool.id,
            name: (toolNameMap && toolNameMap[rawToolName]) || rawToolName,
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
const GEMINI_WEB_ARTIFACTS_RE = /https?:\/\/googleusercontent\.com\/(?:\w+\/)+\d+\n*/g;
const GEMINI_WEB_CARD_CONTENT_RE = /^https?:\/\/googleusercontent\.com\/card_content\/\d+/;
const GEMINI_WEB_FLICKER_RE = /\\+[`*_~].*$/;
const GEMINI_WEB_CODE_ARTIFACT_RE = /```(?:python|javascript|text)\?code_(?:reference|stdout)&code_event_index=\d+\n[\s\S]*?```\n?/g;
const GEMINI_WEB_CODE_MARKER_RE = /```(python|javascript|text)\?code_(?:reference|stdout)&code_event_index=\d+/g;
const GEMINI_WEB_CITE_ANY_RE = /\[cite(?:_start|_end|:[^\]\n]*)\]/g;
const GEMINI_WEB_GOOGLE_USERCONTENT_PREFIX = 'http://googleusercontent.com/';
const GEMINI_WEB_IMAGE_AGENT_PREFIX = 'image_agent_tag_';
const GEMINI_WEB_IMAGE_GEN_PREFIX = 'image_generation_content/';
const GEMINI_WEB_PLACEHOLDER_PREFIXES = [
    'http://googleusercontent.com/image_generation_content/',
    'http://googleusercontent.com/action_card_content/',
];
const GEMINI_WEB_IMAGE_PLACEHOLDER_RE = /(?:http:\/\/googleusercontent\.com\/image_generation_content\/|http:\/\/googleusercontent\.com\/action_card_content\/)\d+(?:_\d+)?[ \t]*\n?/g;
const GEMINI_WEB_UI_BLOCK_TAGS = new Set(['Sequence', 'Steps', 'Carousel', 'ElicitationsGroup', 'FollowUp', 'TemplateWidget', 'Timeline', 'Image']);
const GEMINI_WEB_UI_OPEN_RE = /^<([A-Z][A-Za-z]*)(?:[\s/>]|$)/;
const GEMINI_WEB_UI_ATTR_RE = /([A-Za-z_][\w-]*)="([^"]*)"/g;
const GEMINI_WEB_UI_VIDEO_RE = /^youtube_video_(\d+)$/;
const GEMINI_WEB_UI_NUMBERED_LABEL_RE = /^\d+\.\s/;
const GEMINI_WEB_TRAILING_AUTOLINK_RE = /\[https?:\/\/[^\s\]]+\]\(https?:\/\/[^\s)]+\)$/;
const GEMINI_WEB_TRAILING_OPENLINK_RE = /\[https?:\/\/[^\s\]]*(?:\]\([^)]*)?$/;
const GEMINI_WEB_TRAILING_BAREURL_RE = /https?:\/\/[^\s)\]>`"'<]+$/;
const GEMINI_WEB_TRAILING_CITE_RE = /\[(?:c(?:i(?:t(?:e(?:_[a-z]*|:[^\]\n]*)?)?)?)?)?$/;

function geminiWebNested(data, path, fallback = null) {
    let cur = data;
    for (const key of path) {
        if (Array.isArray(cur) && typeof key === 'number') {
            if (key < 0 || key >= cur.length) return fallback;
            cur = cur[key];
        }
        else if (cur && typeof cur === 'object' && typeof key === 'string' && key in cur) {
            cur = cur[key];
        }
        else {
            return fallback;
        }
        if (cur === null || cur === undefined) return fallback;
    }
    return cur === null || cur === undefined ? fallback : cur;
}

function geminiWebHtmlUnescape(s) {
    return String(s || '')
        .replace(/&quot;/g, '"')
        .replace(/&#34;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

function geminiWebUiAttrs(tagLine) {
    const attrs = {};
    GEMINI_WEB_UI_ATTR_RE.lastIndex = 0;
    let m;
    while ((m = GEMINI_WEB_UI_ATTR_RE.exec(String(tagLine || ''))) !== null) {
        attrs[m[1]] = geminiWebHtmlUnescape(m[2]);
    }
    return attrs;
}

function geminiWebUiChildItems(body, child) {
    const open = `<${child}`;
    const closeTag = `</${child}>`;
    const items = [];
    for (let i = 0; i < body.length; i++) {
        const t = body[i].trim();
        if (!t.startsWith(open)) continue;
        const it = { attrs: geminiWebUiAttrs(t), content: [] };
        if (!t.endsWith('/>')) {
            for (i++; i < body.length && body[i].trim() !== closeTag; i++) it.content.push(body[i]);
        }
        items.push(it);
    }
    return items;
}

function geminiWebUiChildrenWellFormed(body, child) {
    const open = `<${child}`;
    const closeTag = `</${child}>`;
    let inChild = false;
    for (const l of body) {
        const t = l.trim();
        if (inChild && t === closeTag) inChild = false;
        else if (inChild) continue;
        else if (t.startsWith(open) && t.endsWith('/>')) continue;
        else if (t.startsWith(open) && t.endsWith('>')) inChild = true;
        else if (t !== '') return false;
    }
    return !inChild;
}

function geminiWebUiBlockWellFormed(name, open, body) {
    if (!open.endsWith('>')) return false;
    const child = name === 'Carousel' ? '<Video' : name === 'ElicitationsGroup' ? '<Elicitation' : '';
    if (name === 'Carousel' || name === 'ElicitationsGroup') {
        for (const l of body) {
            const t = l.trim();
            if (t !== '' && !(t.startsWith(child) && t.endsWith('/>'))) return false;
        }
        return true;
    }
    if (name === 'Sequence' || name === 'Steps') return geminiWebUiChildrenWellFormed(body, 'Step');
    if (name === 'Timeline') return geminiWebUiChildrenWellFormed(body, 'TimelineEvent');
    if (name === 'Image') {
        const src = geminiWebUiAttrs(open).src || '';
        const clean = src.startsWith(GEMINI_WEB_GOOGLE_USERCONTENT_PREFIX) ? src.slice(GEMINI_WEB_GOOGLE_USERCONTENT_PREFIX.length) : src;
        return open.endsWith('/>') && (clean.startsWith(GEMINI_WEB_IMAGE_AGENT_PREFIX) || clean.startsWith(GEMINI_WEB_IMAGE_GEN_PREFIX));
    }
    return true;
}

function geminiWebUiMaybeOpening(trimmed) {
    if (!trimmed.startsWith('<')) return false;
    const name = trimmed.slice(1);
    const k = name.search(/[ \t/>]/);
    if (k >= 0) return GEMINI_WEB_UI_BLOCK_TAGS.has(name.slice(0, k));
    for (const tag of GEMINI_WEB_UI_BLOCK_TAGS) {
        if (tag.startsWith(name)) return true;
    }
    return false;
}

function geminiWebDedent(lines) {
    let common = -1;
    for (const l of lines) {
        if (l.trim() === '') continue;
        const n = l.length - l.replace(/^[ \t]+/, '').length;
        if (common < 0 || n < common) common = n;
    }
    if (common <= 0) return lines.join('\n');
    return lines.map((l) => (l.length >= common ? l.slice(common) : l.replace(/^[ \t]+/, ''))).join('\n');
}

function geminiWebMdEscape(s) {
    return String(s || '').replace(/[\\[\]*]/g, (c) => `\\${c}`);
}

function geminiWebMdUrl(u) {
    return String(u || '').replace(/[()\n\r ]/g, (c) => (c === '(' ? '%28' : c === ')' ? '%29' : c === ' ' ? '%20' : ''));
}

function geminiWebRenderUiComponentNodes(nodes, blocks) {
    let items = [];
    const flush = () => {
        if (items.length > 0) {
            blocks.push(items.join('\n'));
            items = [];
        }
    };
    for (const n of Array.isArray(nodes) ? nodes : []) {
        if (!n || typeof n !== 'object') return false;
        if (n.type === 'heading') {
            flush();
            if (n.title) blocks.push(`**${geminiWebMdEscape(n.title)}**`);
            if (n.subtitle) blocks.push(`*${geminiWebMdEscape(n.subtitle)}*`);
        }
        else if (n.type === 'progress') {
            let v = n.value_label || '';
            if (!v && typeof n.value === 'number') v = String(n.value);
            let item = String(n.label || '');
            if (v) item += ` — ${v}`;
            if (!GEMINI_WEB_UI_NUMBERED_LABEL_RE.test(item)) item = `- ${item}`;
            items.push(item);
        }
        else if (n.type === 'text') {
            flush();
            if (!n.text) continue;
            blocks.push(n.tone === 'muted' ? `*${geminiWebMdEscape(n.text)}*` : String(n.text));
        }
        else if (n.type === 'stack') {
            flush();
            if (!geminiWebRenderUiComponentNodes(n.children, blocks)) return false;
        }
        else {
            return false;
        }
    }
    flush();
    return true;
}

function geminiWebRenderUiComponents(js) {
    let root;
    try { root = JSON.parse(js); } catch { return null; }
    if (!root || !Array.isArray(root.children) || root.children.length === 0) return null;
    const blocks = [];
    if (!geminiWebRenderUiComponentNodes(root.children, blocks) || blocks.length === 0) return null;
    return blocks.join('\n\n');
}

function geminiWebRenderUiTemplate(attrs, body) {
    let head = attrs.header_title ? `**${attrs.header_title}**\n\n` : '';
    const raw = geminiWebDedent(body).trim();
    if (attrs.templateName === 'checklist') {
        const js = raw.replace(/^```json/, '').replace(/```$/, '');
        try {
            const data = JSON.parse(js);
            if (Array.isArray(data?.items) && data.items.length > 0) {
                const lines = data.items.map((it) => {
                    let line = `- ${it.checked ? '[x]' : '[ ]'} ${it.label || ''}`;
                    if (Array.isArray(it.sublines) && it.sublines.length > 0) line += ` — ${it.sublines.join('; ')}`;
                    return line;
                });
                return head + lines.join('\n');
            }
        }
        catch {
            // fall through to raw
        }
    }
    if (attrs.templateName === 'component_library') {
        const js = raw.replace(/^```json/, '').replace(/```$/, '');
        const md = geminiWebRenderUiComponents(js);
        if (md) {
            if (attrs.hide_header === 'true') head = '';
            return head + md;
        }
    }
    return (head + raw).trim();
}

function geminiWebRenderUiBlock(name, attrs, body, data) {
    switch (name) {
        case 'Sequence':
        case 'Steps': {
            const parts = [];
            geminiWebUiChildItems(body, 'Step').forEach((it, i) => {
                const a = it.attrs;
                let head = `**${i + 1}. ${a.title || ''}**`;
                if (a.subtitle) head += ` — ${a.subtitle}`;
                const c = geminiWebDedent(it.content).trim();
                if (c) head += `\n\n${c}`;
                parts.push(head);
            });
            return parts.join('\n\n');
        }
        case 'Carousel': {
            const items = [];
            for (const l of body) {
                const m = GEMINI_WEB_UI_VIDEO_RE.exec(geminiWebUiAttrs(l).component_placeholder_id || '');
                if (!m) continue;
                const n = Number(m[1]);
                const videos = (data.videos || [])[n];
                if (!videos) continue;
                for (const v of videos) {
                    let item = `- [${v.title}](${v.url})`;
                    if (v.channel) item += ` — ${v.channel}`;
                    items.push(item);
                }
            }
            return items.join('\n');
        }
        case 'ElicitationsGroup': {
            const lines = [attrs.message || ''];
            for (const l of body) {
                const a = geminiWebUiAttrs(l);
                if (a.label) lines.push(`- ${a.label}`);
            }
            return lines.join('\n').trim();
        }
        case 'FollowUp':
            return attrs.label || '';
        case 'TemplateWidget':
            return geminiWebRenderUiTemplate(attrs, body);
        case 'Timeline': {
            const parts = [];
            for (const it of geminiWebUiChildItems(body, 'TimelineEvent')) {
                let item = `- **${it.attrs.title || ''}**`;
                if (it.attrs.time) item += `\n  *${it.attrs.time}*`;
                const c = geminiWebDedent(it.content).trim();
                if (c) {
                    const lines = c.split('\n').map((l) => (l.trim() !== '' ? `  ${l}` : l));
                    item += `\n\n${lines.join('\n')}`;
                }
                parts.push(item);
            }
            return parts.join('\n\n');
        }
        case 'Image': {
            const src = attrs.src || '';
            const clean = src.startsWith(GEMINI_WEB_GOOGLE_USERCONTENT_PREFIX) ? src.slice(GEMINI_WEB_GOOGLE_USERCONTENT_PREFIX.length) : src;
            if (!clean.startsWith(GEMINI_WEB_IMAGE_AGENT_PREFIX)) return '';
            const caption = attrs.caption || '';
            const img = data.images?.[clean];
            const parts = [];
            if (img) {
                const alt = attrs.alt || caption;
                let md = `![${geminiWebMdEscape(alt)}](${geminiWebMdUrl(img.thumb)})`;
                if (img.page) md = `[${md}](${geminiWebMdUrl(img.page)})`;
                parts.push(md);
            }
            let desc = caption;
            if (img && img.credit) desc = desc ? `${desc} — ${img.credit}` : img.credit;
            if (!desc && !img) desc = attrs.alt || '';
            if (desc) parts.push(`*${geminiWebMdEscape(desc)}*`);
            return parts.join('\n\n');
        }
        default:
            return '';
    }
}

/** Render Gemini Web generative-UI component tags into Markdown outside code fences. */
function geminiWebRenderUiMarkup(text, data = {}, final = false) {
    if (!text || !text.includes('<')) return text;
    const lines = String(text).split('\n');
    const out = [];
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed.startsWith('```')) {
            inFence = !inFence;
            out.push(line);
            continue;
        }
        if (inFence) {
            out.push(line);
            continue;
        }
        const last = i === lines.length - 1;
        if (!final && last && geminiWebUiMaybeOpening(trimmed)) break;
        const m = GEMINI_WEB_UI_OPEN_RE.exec(trimmed);
        if (!m || !GEMINI_WEB_UI_BLOCK_TAGS.has(m[1])) {
            out.push(line);
            continue;
        }
        const name = m[1];
        let endIdx = -1;
        if (trimmed.endsWith('/>')) endIdx = i;
        else {
            for (let j = i + 1; j < lines.length; j++) {
                if (lines[j].trim() === `</${name}>`) { endIdx = j; break; }
            }
        }
        if (endIdx < 0) {
            if (final) {
                out.push(line);
                continue;
            }
            break;
        }
        const body = lines.slice(i + 1, Math.max(endIdx, i + 1));
        if (!geminiWebUiBlockWellFormed(name, trimmed, body)) {
            out.push(...lines.slice(i, endIdx + 1));
            i = endIdx;
            continue;
        }
        const rendered = geminiWebRenderUiBlock(name, geminiWebUiAttrs(trimmed), body, data);
        if (rendered === '') {
            if (endIdx + 1 < lines.length && lines[endIdx + 1].trim() === '' && out.length > 0 && out[out.length - 1].trim() === '') endIdx++;
        }
        else {
            out.push(rendered);
        }
        i = endIdx;
    }
    return out.join('\n');
}

function geminiWebStripImagePlaceholders(text, final) {
    let out = String(text || '');
    if (!final) {
        for (const p of GEMINI_WEB_PLACEHOLDER_PREFIXES) {
            const i = out.lastIndexOf(p);
            if (i >= 0 && out.slice(i + p.length).replace(/[0-9_]/g, '') === '') out = out.slice(0, i);
        }
    }
    if (out.includes(GEMINI_WEB_GOOGLE_USERCONTENT_PREFIX)) {
        GEMINI_WEB_IMAGE_PLACEHOLDER_RE.lastIndex = 0;
        out = out.replace(GEMINI_WEB_IMAGE_PLACEHOLDER_RE, '');
    }
    if (!final) {
        const cut = Math.max(out.lastIndexOf(' '), out.lastIndexOf('\t'), out.lastIndexOf('\n'));
        const tail = out.slice(cut + 1);
        if (tail) {
            for (const p of GEMINI_WEB_PLACEHOLDER_PREFIXES) {
                if (p.startsWith(tail)) {
                    out = out.slice(0, out.length - tail.length);
                    break;
                }
            }
        }
    }
    return out;
}

function geminiWebStripCiteMarkers(text) {
    if (!String(text || '').includes('[cite')) return text;
    const lines = String(text).split('\n');
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim().startsWith('```')) {
            inFence = !inFence;
            continue;
        }
        if (!inFence) {
            GEMINI_WEB_CITE_ANY_RE.lastIndex = 0;
            lines[i] = lines[i].replace(GEMINI_WEB_CITE_ANY_RE, '');
        }
    }
    return lines.join('\n');
}

function geminiWebExtractUiFrameData(inner) {
    const data = {};
    const cand = geminiWebNested(inner, [4, 0], null);
    if (!cand) return data;
    const videoGroups = geminiWebNested(cand, [12, 4], null);
    if (Array.isArray(videoGroups)) {
        data.videos = videoGroups.map((g) => {
            const items = geminiWebNested(g, [4, 0], []);
            const vs = [];
            if (Array.isArray(items)) {
                for (const it of items) {
                    const title = geminiWebNested(it, [0], '');
                    const url = geminiWebNested(it, [2], '');
                    const channel = geminiWebNested(it, [3], '');
                    if (typeof title === 'string' && title && typeof url === 'string' && url) vs.push({ title, url, channel: typeof channel === 'string' ? channel : '' });
                }
            }
            return vs;
        });
    }
    const imageItems = geminiWebNested(cand, [12, 1], null);
    if (Array.isArray(imageItems)) {
        const images = {};
        for (const it of imageItems) {
            let key = geminiWebNested(it, [7, 0], '');
            if (typeof key !== 'string') continue;
            if (key.startsWith(GEMINI_WEB_GOOGLE_USERCONTENT_PREFIX)) key = key.slice(GEMINI_WEB_GOOGLE_USERCONTENT_PREFIX.length);
            const thumb = geminiWebNested(it, [3, 0, 0], '');
            if (!key.startsWith(GEMINI_WEB_IMAGE_AGENT_PREFIX) || typeof thumb !== 'string' || !thumb.startsWith('https://')) continue;
            let page = geminiWebNested(it, [1, 0, 0], '');
            let credit = geminiWebNested(it, [1, 5], '');
            if (!credit) credit = geminiWebNested(it, [0, 10], '');
            if (typeof page !== 'string' || !/^https?:\/\//.test(page)) page = '';
            images[key] = { thumb, page, credit: typeof credit === 'string' ? credit : '' };
        }
        data.images = images;
    }
    return data;
}

function geminiWebRenderedTexts(text, frameData, final) {
    let out = String(text || '');
    out = geminiWebRenderUiMarkup(out, frameData, final);
    out = geminiWebStripImagePlaceholders(out, final);
    out = out.replace(GEMINI_WEB_ARTIFACTS_RE, '');
    return out;
}

function geminiWebCleanText(s, final = false, frameData = {}) {
    if (!s) return '';
    let out = geminiWebRenderedTexts(s, frameData, final);
    out = out.replace(GEMINI_WEB_CODE_ARTIFACT_RE, '');
    if (final && out.trim() === '' && String(s).trim() !== '') {
        // Whole reply was a code-execution artifact; downgrade the marker to a normal code fence.
        out = String(s).replace(GEMINI_WEB_CODE_MARKER_RE, '```$1');
    }
    out = geminiWebStripCiteMarkers(out);
    out = out.replace(GEMINI_WEB_FLICKER_RE, '');
    return out.trim();
}

function geminiWebTrimUnstableTrailingLink(s) {
    for (const re of [GEMINI_WEB_TRAILING_AUTOLINK_RE, GEMINI_WEB_TRAILING_OPENLINK_RE, GEMINI_WEB_TRAILING_BAREURL_RE, GEMINI_WEB_TRAILING_CITE_RE]) {
        const m = re.exec(s);
        if (m) return s.slice(0, m.index);
    }
    return s;
}

function geminiWebCommonPrefixLen(a, b) {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
    return i;
}

function geminiWebAlignPrefix(oldRunes, rest) {
    const win = [];
    const offs = [0];
    let unitPos = 0;
    for (const ch of rest) {
        if (win.length >= 2 * oldRunes.length + 64) break;
        win.push(ch);
        unitPos += ch.length;
        offs.push(unitPos);
    }
    const prev = new Array(win.length + 1);
    const cur = new Array(win.length + 1);
    for (let j = 0; j <= win.length; j++) prev[j] = j;
    for (let i = 1; i <= oldRunes.length; i++) {
        cur[0] = i;
        for (let j = 1; j <= win.length; j++) {
            const c = prev[j - 1] + (oldRunes[i - 1] === win[j - 1] ? 0 : 1);
            cur[j] = Math.min(c, prev[j] + 1, cur[j - 1] + 1);
        }
        for (let j = 0; j <= win.length; j++) prev[j] = cur[j];
    }
    let bestJ = 0;
    for (let j = 1; j <= win.length; j++) {
        if (prev[j] <= prev[bestJ]) bestJ = j;
    }
    return { offset: offs[bestJ], cost: prev[bestJ] };
}

/**
 * Find where to resume emitting after upstream rewrote already-sent text.
 * Common prefix, then edit-distance alignment for short rewrites (<=512 code points), else a 64-byte anchor.
 */
function geminiWebResyncOffset(sent, full) {
    let cp = geminiWebCommonPrefixLen(sent, full);
    if (cp > 0 && cp < full.length && /[\uDC00-\uDFFF]/.test(full[cp])) cp--;
    if (cp > 0 && cp < sent.length && /[\uDC00-\uDFFF]/.test(sent[cp])) cp--;
    const oldSeg = sent.slice(cp);
    const rest = full.slice(cp);
    if (!rest) return { resume: full.length, cp, cost: 0 };
    const old = Array.from(oldSeg);
    if (old.length <= 512) {
        const { offset, cost } = geminiWebAlignPrefix(old, rest);
        return { resume: cp + offset, cp, cost };
    }
    let a = Math.max(0, sent.length - 64);
    if (a > 0 && /[\uDC00-\uDFFF]/.test(sent[a])) a++;
    const anchor = sent.slice(a);
    const want = oldSeg.length;
    let best = -1;
    let bestDiff = 0;
    let from = 0;
    while (anchor) {
        const i = rest.indexOf(anchor, from);
        if (i < 0) break;
        const end = i + anchor.length;
        const diff = Math.abs(end - want);
        if (best < 0 || diff < bestDiff) {
            best = end;
            bestDiff = diff;
        }
        from = i + 1;
    }
    if (best >= 0) return { resume: cp + best, cp, cost: -1 };
    let j = Math.min(want, rest.length);
    if (j < rest.length && /[\uDC00-\uDFFF]/.test(rest[j])) j++;
    return { resume: cp + j, cp, cost: -2 };
}

function geminiWebPushDelta(state, rawText, final, frameData) {
    let safe = geminiWebCleanText(rawText, final, frameData);
    if (!final) safe = geminiWebTrimUnstableTrailingLink(safe);
    if (safe.length <= state.emitted.length) return '';
    if (!safe.startsWith(state.emitted)) {
        const { resume } = geminiWebResyncOffset(state.emitted, safe);
        state.emitted = safe;
        return safe.slice(resume);
    }
    const delta = safe.slice(state.emitted.length);
    state.emitted = safe;
    return delta;
}

/**
 * Parser for Gemini Web StreamGenerate length-prefixed JSON frames.
 * Each `wrb.fr` item carries an inner JSON string `[null, [cid, rid], metadata, null, candidates, ...]`.
 * Frames carry cumulative full text; deltas are produced by prefix diff with resync on rewrites.
 * Emits canonical text / reasoning / tool_call / finish events; error codes surface as `error` events.
 */
export async function* parseGeminiWebStream(chunks, options = {}) {
    let buffer = '';
    let prefixChecked = false;
    let scanIndex = 0;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let frameStart = -1;
    const toolTurn = options?.toolTurn && options.toolTurn.active ? options.toolTurn : null;
    let bufferedToolText = '';
    const textStates = new Map();
    const thoughtStates = new Map();
    let sawAny = false;
    let completed = false;
    let reportedModel = '';
    let failureReplySeen = false;

    const resetFrame = () => {
        scanIndex = 0;
        depth = 0;
        inString = false;
        escaped = false;
        frameStart = -1;
    };
    const stripPrefix = () => {
        if (prefixChecked) return;
        const prefix = ")]}'";
        if (buffer.length < prefix.length && prefix.startsWith(buffer)) return;
        if (buffer.startsWith(prefix)) buffer = buffer.slice(prefix.length);
        prefixChecked = true;
    };
    const skipLeading = () => {
        while (true) {
            let i = 0;
            while (i < buffer.length && /\s/.test(buffer[i])) i++;
            if (i > 0) {
                buffer = buffer.slice(i);
                resetFrame();
            }
            const m = /^(\d+)\n/.exec(buffer);
            if (m) {
                buffer = buffer.slice(m[1].length);
                resetFrame();
                continue;
            }
            if (/^\d+$/.test(buffer)) return false;
            return true;
        }
    };
    const extractFrames = () => {
        stripPrefix();
        const frames = [];
        if (!skipLeading()) return frames;
        while (buffer.length > 0) {
            if (frameStart < 0) {
                const ch = buffer[scanIndex];
                if (ch === undefined) break;
                if (ch !== '[' && ch !== '{') {
                    buffer = buffer.slice(scanIndex + 1);
                    resetFrame();
                    if (!skipLeading()) break;
                    continue;
                }
                frameStart = scanIndex;
                depth = 0;
                inString = false;
                escaped = false;
            }
            let idx = scanIndex;
            let done = false;
            for (; idx < buffer.length; idx++) {
                const ch = buffer[idx];
                if (escaped) {
                    escaped = false;
                    continue;
                }
                if (inString) {
                    if (ch === '\\') escaped = true;
                    else if (ch === '"') inString = false;
                    continue;
                }
                if (ch === '"') {
                    inString = true;
                }
                else if (ch === '[' || ch === '{') {
                    depth++;
                }
                else if (ch === ']' || ch === '}') {
                    depth--;
                    if (depth === 0) {
                        idx++;
                        done = true;
                        break;
                    }
                }
            }
            scanIndex = idx;
            if (!done) break;
            const chunk = buffer.slice(frameStart, idx);
            buffer = buffer.slice(idx);
            resetFrame();
            try {
                const parsed = JSON.parse(chunk);
                if (Array.isArray(parsed)) frames.push(...parsed);
                else frames.push(parsed);
            }
            catch {
                // skip malformed frame
            }
            if (!skipLeading()) break;
        }
        return frames;
    };

    const emitDelta = function* (raw, states, key, isFinal, isThought, frameData) {
        const state = states.get(key) || { emitted: '', lastRaw: '', lastData: {} };
        state.lastRaw = raw;
        state.lastData = frameData || {};
        const delta = geminiWebPushDelta(state, raw, isFinal, frameData);
        states.set(key, state);
        if (!delta) return;
        if (isThought) {
            yield { type: 'reasoning', text: delta };
            return;
        }
        if (toolTurn) {
            bufferedToolText += delta;
            return;
        }
        yield { type: 'text', text: delta };
    };

    const processItem = function* (item) {
        if (!Array.isArray(item)) return false;
        if (item[0] !== 'wrb.fr') return false;
        // Fatal error codes carried on the envelope: part[5][2][0][1][0]
        const errorCode = geminiWebNested(item, [5, 2, 0, 1, 0]);
        if (errorCode) {
            const code = Number(errorCode);
            const statusCode = code === 1037 ? 429 : code === 1060 ? 429 : code === 1061 ? 403 : code === 1016 ? 401 : code === 1100 ? 400 : (code === 1050 || code === 1052 || code === 1100) ? 400 : code === 1013 || code === 1155 ? 503 : 502;
            const msg = code === 1037
                ? 'Gemini Web 用量已达上限 (1037)，请切换其他模型或等待配额重置'
                : code === 1060
                    ? 'Gemini Web 当前 IP 被临时限制 (1060)，请更换代理或稍后重试'
                    : code === 1061
                        ? 'Gemini Web 当前账号不可用 (1061)，该 Google 账号无法使用 Gemini'
                        : code === 1100
                            ? 'Gemini Web 附件被拒绝 (1100)：匿名会话或账号无法引用上传文件'
                            : code === 1050
                                ? 'Gemini Web 模型与对话上下文不一致 (1050)，请开启新对话重试'
                                : code === 1052
                                    ? 'Gemini Web 模型标识无效或暂不可用 (1052)'
                                    : code === 1013
                                        ? 'Gemini Web 临时错误 (1013)，请稍后重试'
                                        : code === 1155
                                            ? 'Gemini Web 上游瞬时拒绝 (1155)，请重试'
                                            : `Gemini Web 上游返回错误 code=${code}`;
            yield { type: 'error', message: msg, statusCode, rawPayload: { error_code: String(code), message: msg } };
            return true;
        }
        const innerStr = item[2];
        if (typeof innerStr !== 'string' || !innerStr) return false;
        let inner;
        try {
            inner = JSON.parse(innerStr);
        }
        catch {
            return false;
        }
        if (!Array.isArray(inner)) return false;
        let reported = '';
        for (const cand of (Array.isArray(inner[4]) ? inner[4] : [])) {
            if (Array.isArray(cand) && typeof cand[42] === 'string' && cand[42].trim()) {
                reported = cand[42].trim();
                break;
            }
        }
        if (!reported) {
            const m = /\\"[0-9a-f]{16}\\",null,null,\\"([^"\\]{1,40})\\"/.exec(innerStr);
            if (m) reported = m[1];
        }
        if (reported && reported !== reportedModel) {
            reportedModel = reported;
            if (typeof options.onUpstreamModel === 'function') {
                try { options.onUpstreamModel(reportedModel); } catch {}
            }
        }
        // inner[31] = upstream "failure reply" marker (fixed error sentence, not a model answer).
        if (inner.length > 31 && (inner[31] === true || (typeof inner[31] === 'number' && inner[31] !== 0))) {
            failureReplySeen = true;
            const msg = 'Gemini Web 上游返回失败回复 (inner[31])，请重试';
            yield { type: 'error', message: msg, statusCode: 503, rawPayload: { error_code: '1155', message: msg } };
            return true;
        }
        const contextStr = inner[25];
        const isFinalChunk = typeof contextStr === 'string';
        const candidates = Array.isArray(inner[4]) ? inner[4] : [];
        if (candidates.length === 0) {
            if (isFinalChunk) completed = true;
            return false;
        }
        const frameData = geminiWebExtractUiFrameData(inner);
        for (let i = 0; i < candidates.length; i++) {
            const cand = candidates[i];
            if (!Array.isArray(cand)) continue;
            const rcid = String(cand[0] || `idx_${i}`);
            let text = geminiWebNested(cand, [1, 0], '');
            if (typeof text !== 'string') text = '';
            if (GEMINI_WEB_CARD_CONTENT_RE.test(text)) {
                const alt = geminiWebNested(cand, [22, 0], '');
                if (typeof alt === 'string' && alt) text = alt;
            }
            const thoughtsRaw = geminiWebNested(cand, [37, 0, 0], '');
            const thoughts = typeof thoughtsRaw === 'string' ? thoughtsRaw : '';
            const indicator = geminiWebNested(cand, [8, 0], null);
            const isCompleted = indicator === 2;
            if (isCompleted) completed = true;
            const isFinal = isCompleted || indicator === null || isFinalChunk;
            if (thoughts) {
                for (const ev of emitDelta(thoughts, thoughtStates, rcid, isFinal, true, frameData)) {
                    sawAny = true;
                    yield ev;
                }
            }
            if (text) {
                for (const ev of emitDelta(text, textStates, rcid, isFinal, false, frameData)) {
                    sawAny = true;
                    yield ev;
                }
            }
        }
        return false;
    };

    const processFrames = function* (frames) {
        for (const item of frames) {
            const stopped = yield* processItem(item);
            if (stopped) return true;
        }
        return false;
    };

    for await (const chunk of chunks) {
        buffer += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        const frames = extractFrames();
        if (frames.length > 0) {
            const stop = yield* processFrames(frames);
            if (stop) return;
        }
    }
    // Flush any trailing complete frame left in the buffer
    const tailFrames = extractFrames();
    if (tailFrames.length > 0) {
        const stop = yield* processFrames(tailFrames);
        if (stop) return;
    }
    // Final flush: re-clean the last cumulative text with final=true so held-back trailing
    // tags/links/code artifacts are released (emits only the remaining suffix).
    for (const [key, state] of textStates) {
        if (!state.lastRaw) continue;
        for (const ev of emitDelta(state.lastRaw, textStates, key, true, false, state.lastData || {})) {
            if (ev.type === 'text') sawAny = true;
            yield ev;
        }
    }
    for (const [key, state] of thoughtStates) {
        if (!state.lastRaw) continue;
        for (const ev of emitDelta(state.lastRaw, thoughtStates, key, true, true, state.lastData || {})) {
            if (ev.type === 'reasoning') sawAny = true;
            yield ev;
        }
    }

    let sawToolCall = false;
    if (toolTurn) {
        let parsed = null;
        const rawToolStr = bufferedToolText.trim();
        const unfenced = rawToolStr.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
        try { parsed = JSON.parse(unfenced); } catch {}
        if (!parsed && unfenced.includes(toolTurn.marker)) {
            const sIdx = unfenced.indexOf('{');
            const eIdx = unfenced.lastIndexOf('}');
            if (sIdx >= 0 && eIdx > sIdx) {
                try { parsed = JSON.parse(unfenced.slice(sIdx, eIdx + 1)); } catch {}
            }
        }
        const calls = parsed?.[toolTurn.marker];
        if (Array.isArray(calls) && calls.length > 0) {
            const allowed = new Set(toolTurn.names || []);
            let idx = 0;
            for (const c of calls) {
                if (c && typeof c.name === 'string' && (!allowed.size || allowed.has(c.name))) {
                    sawToolCall = true;
                    yield {
                        type: 'tool_call',
                        index: idx++,
                        id: 'call_' + Math.random().toString(36).slice(2, 12),
                        name: c.name,
                        argumentsDelta: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}),
                    };
                }
            }
        }
        if (!sawToolCall && bufferedToolText) {
            yield { type: 'text', text: bufferedToolText };
            sawAny = true;
        }
    }
    if (!sawAny && !sawToolCall) {
        return;
    }
    yield { type: 'finish', reason: sawToolCall ? 'tool_calls' : 'stop' };
}

export function parseUpstreamStreamToCanonical(upstreamProtocol, chunks, options = {}) {
    if (upstreamProtocol === 'openai-responses')
        return parseOpenAiResponsesSseStream(chunks);
    if (upstreamProtocol === 'anthropic-messages')
        return parseAnthropicSseStream(chunks);
    if (upstreamProtocol === 'google-gemini')
        return parseGeminiSseStream(chunks);
    if (upstreamProtocol === 'cloudcode-gemini')
        return parseCloudCodeGeminiSseStream(chunks);
    if (upstreamProtocol === 'gemini-web')
        return parseGeminiWebStream(chunks, options);
    if (upstreamProtocol === 'trae-native')
        return parseTraeSseStream(chunks);
    if (upstreamProtocol === 'doubao-native')
        return parseDoubaoSseStream(chunks, options);
    if (upstreamProtocol === 'kiro-native')
        return parseKiroNativeStream(chunks, options);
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
    const isContentEvent = (e) => e.type === 'text' ||
        e.type === 'reasoning' ||
        e.type === 'tool_call' ||
        e.type === 'image' ||
        e.type === 'video' ||
        e.type === 'audio' ||
        e.type === 'responses_item' ||
        e.type === 'compaction' ||
        e.type === 'anthropic_compaction';
    while (true) {
        const next = await iter.next();
        if (next.done) {
            if (buffered.some(isContentEvent)) {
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
        if (isContentEvent(ev)) {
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
        if (!sentRole && (ev.type === 'text' || ev.type === 'reasoning' || ev.type === 'tool_call' || (ev.type === 'image' && !ev.partial) || ev.type === 'audio')) {
            sentRole = true;
            yield emitChunk({ role: 'assistant' });
        }
        if (ev.type === 'reasoning') {
            yield emitChunk({ reasoning_content: ev.text });
        }
        else if (ev.type === 'text') {
            yield emitChunk({ content: ev.text });
        }
        else if (ev.type === 'image' && !ev.partial) {
            const imgUrl = buildImageEventUrl(ev);
            if (imgUrl) {
                yield emitChunk({ images: [{ type: 'image_url', image_url: { url: imgUrl } }] });
            }
        }
        else if (ev.type === 'audio') {
            const audioDelta = {};
            if (ev.id)
                audioDelta.id = ev.id;
            if (typeof ev.data === 'string')
                audioDelta.data = ev.data;
            if (typeof ev.transcript === 'string')
                audioDelta.transcript = ev.transcript;
            if (ev.expiresAt != null)
                audioDelta.expires_at = ev.expiresAt;
            if (Object.keys(audioDelta).length > 0) {
                yield emitChunk({ audio: audioDelta });
            }
        }
        else if (ev.type === 'annotation' && ev.annotation) {
            yield emitChunk({ annotations: [ev.annotation] });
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
export async function* formatCanonicalToAnthropicSse(events, requestedModel, onUsage, options = {}) {
    const msgId = `msg_${crypto.randomBytes(12).toString('hex')}`;
    const usage = { input: 0, output: 0, cached: 0, cacheCreation: 0, reasoningTokens: 0 };
    const fallbackInputTokens = Number(options?.fallbackInputTokens) > 0 ? Math.round(Number(options.fallbackInputTokens)) : 0;
    const preAppliedEdits = Array.isArray(options?.appliedEdits) ? options.appliedEdits : [];
    const upstreamAppliedEdits = [];
    const anthropicCompactionMode = Boolean(options?.anthropicCompactionMode);
    const prefixCompactionBlock = typeof options?.prefixCompactionBlock === 'string' && options.prefixCompactionBlock.trim()
        ? options.prefixCompactionBlock.trim()
        : '';
    const compactionIterationUsage = options?.compactionIterationUsage && typeof options.compactionIterationUsage === 'object'
        ? options.compactionIterationUsage
        : null;
    let estimatedOutputChars = 0;
    let compactionBufferedReasoning = '';
    let compactionEmittedAnyText = false;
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
    const effectiveUsage = (includeOutput = true) => {
        const hasUpstreamInput = usage.input > 0 || usage.cached > 0 || usage.cacheCreation > 0;
        const effInput = hasUpstreamInput ? usage.input : fallbackInputTokens;
        const effOutput = usage.output > 0
            ? usage.output
            : (includeOutput && fallbackInputTokens > 0 && estimatedOutputChars > 0
                ? Math.max(1, Math.ceil(estimatedOutputChars / 3.5))
                : 0);
        return {
            input: effInput,
            output: effOutput,
            cached: usage.cached,
            cacheCreation: usage.cacheCreation,
            reasoningTokens: usage.reasoningTokens,
        };
    };
    const anthropicUsageObj = (includeOutput = true, includeIterations = false) => {
        const eff = effectiveUsage(includeOutput);
        const uncachedInput = Math.max(0, eff.input - eff.cached - eff.cacheCreation);
        const out = {
            input_tokens: uncachedInput,
            output_tokens: includeOutput ? eff.output : 0,
        };
        if (eff.cached > 0)
            out.cache_read_input_tokens = eff.cached;
        if (eff.cacheCreation > 0)
            out.cache_creation_input_tokens = eff.cacheCreation;
        if (includeIterations) {
            if (anthropicCompactionMode) {
                out.iterations = [{
                    type: 'compaction',
                    input_tokens: uncachedInput,
                    output_tokens: eff.output,
                    ...(eff.cached > 0 ? { cache_read_input_tokens: eff.cached } : {}),
                    ...(eff.cacheCreation > 0 ? { cache_creation_input_tokens: eff.cacheCreation } : {}),
                }];
            }
            else if (compactionIterationUsage) {
                const cmpIn = Math.max(0, Number(compactionIterationUsage.input || 0) - Number(compactionIterationUsage.cached || 0) - Number(compactionIterationUsage.cacheCreation || 0));
                const cmpOut = Math.max(0, Number(compactionIterationUsage.output || 0));
                out.iterations = [
                    {
                        type: 'compaction',
                        input_tokens: cmpIn,
                        output_tokens: cmpOut,
                    },
                    {
                        type: 'message',
                        input_tokens: uncachedInput,
                        output_tokens: eff.output,
                        ...(eff.cached > 0 ? { cache_read_input_tokens: eff.cached } : {}),
                        ...(eff.cacheCreation > 0 ? { cache_creation_input_tokens: eff.cacheCreation } : {}),
                    },
                ];
            }
        }
        return out;
    };
    const ensureMessageStart = () => {
        if (messageStartSent)
            return [];
        messageStartSent = true;
        const frames = [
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
                    usage: anthropicUsageObj(false, false),
                },
            }),
        ];
        if (prefixCompactionBlock) {
            const cmpIdx = nextBlockIdx++;
            frames.push(sse('content_block_start', {
                type: 'content_block_start',
                index: cmpIdx,
                content_block: { type: 'compaction', content: '' },
            }));
            frames.push(sse('content_block_delta', {
                type: 'content_block_delta',
                index: cmpIdx,
                delta: { type: 'compaction_delta', content: prefixCompactionBlock },
            }));
            frames.push(sse('content_block_stop', { type: 'content_block_stop', index: cmpIdx }));
        }
        return frames;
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
            if (ev.reasoningTokens > 0)
                usage.reasoningTokens = Math.max(usage.reasoningTokens, ev.reasoningTokens);
            onUsage?.({ ...usage });
            continue;
        }
        if (ev.type === 'context_management' && Array.isArray(ev.appliedEdits)) {
            upstreamAppliedEdits.push(...ev.appliedEdits);
            continue;
        }
        if (anthropicCompactionMode) {
            if (ev.type === 'reasoning') {
                compactionBufferedReasoning += ev.text;
                estimatedOutputChars += ev.text.length;
                continue;
            }
            if (ev.type === 'text' || ev.type === 'anthropic_compaction') {
                const chunk = ev.type === 'anthropic_compaction' ? ev.content : ev.text;
                if (!chunk)
                    continue;
                compactionEmittedAnyText = true;
                estimatedOutputChars += chunk.length;
                for (const ms of ensureMessageStart())
                    yield ms;
                if (openBlockType !== 'compaction') {
                    const closed = closeNonToolOrActiveBlock();
                    if (closed)
                        yield closed;
                    openBlockType = 'compaction';
                    openBlockIdx = nextBlockIdx++;
                    yield sse('content_block_start', {
                        type: 'content_block_start',
                        index: openBlockIdx,
                        content_block: { type: 'compaction', content: '' },
                    });
                }
                yield sse('content_block_delta', {
                    type: 'content_block_delta',
                    index: openBlockIdx,
                    delta: { type: 'compaction_delta', content: chunk },
                });
            }
            continue;
        }
        for (const ms of ensureMessageStart())
            yield ms;
        if (ev.type === 'anthropic_compaction') {
            estimatedOutputChars += (ev.content || '').length;
            if (openBlockType !== 'compaction') {
                for (const f of flushAllBufferedTools())
                    yield f;
                openBlockType = 'compaction';
                openBlockIdx = nextBlockIdx++;
                yield sse('content_block_start', {
                    type: 'content_block_start',
                    index: openBlockIdx,
                    content_block: { type: 'compaction', content: '' },
                });
            }
            if (ev.content) {
                yield sse('content_block_delta', {
                    type: 'content_block_delta',
                    index: openBlockIdx,
                    delta: { type: 'compaction_delta', content: ev.content },
                });
            }
        }
        else if (ev.type === 'reasoning') {
            estimatedOutputChars += ev.text.length;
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
            estimatedOutputChars += ev.text.length;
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
        else if (ev.type === 'image' && !ev.partial) {
            const imgUrl = buildImageEventUrl(ev);
            if (imgUrl) {
                const md = `\n![image](${imgUrl})\n`;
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
                    delta: { type: 'text_delta', text: md },
                });
            }
        }
        else if (ev.type === 'thinking_signature') {
            if (ev.signature) {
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
                    delta: { type: 'signature_delta', signature: ev.signature },
                });
            }
        }
        else if (ev.type === 'tool_call') {
            sawTool = true;
            if (ev.argumentsDelta)
                estimatedOutputChars += ev.argumentsDelta.length;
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
                        : ev.reason === 'compaction'
                            ? 'compaction'
                            : ev.reason === 'pause_turn'
                                ? 'pause_turn'
                                : 'end_turn';
        }
    }
    if (anthropicCompactionMode && !compactionEmittedAnyText) {
        const fallbackSummary = compactionBufferedReasoning.trim();
        if (!fallbackSummary) {
            throw new UpstreamStreamError('上下文压缩上游未返回有效摘要内容', 502);
        }
        for (const ms of ensureMessageStart())
            yield ms;
        openBlockType = 'compaction';
        openBlockIdx = nextBlockIdx++;
        yield sse('content_block_start', {
            type: 'content_block_start',
            index: openBlockIdx,
            content_block: { type: 'compaction', content: '' },
        });
        yield sse('content_block_delta', {
            type: 'content_block_delta',
            index: openBlockIdx,
            delta: { type: 'compaction_delta', content: fallbackSummary },
        });
    }
    for (const ms of ensureMessageStart())
        yield ms;
    for (const f of flushAllBufferedTools())
        yield f;
    const effFinal = effectiveUsage(true);
    if ((usage.input === 0 && effFinal.input > 0) || (usage.output === 0 && effFinal.output > 0)) {
        onUsage?.({ ...effFinal });
    }
    const mergedAppliedEdits = [...preAppliedEdits, ...upstreamAppliedEdits];
    const finalStopReason = anthropicCompactionMode
        ? 'compaction'
        : (sawTool && stopReason === 'end_turn' ? 'tool_use' : stopReason);
    const messageDeltaPayload = {
        type: 'message_delta',
        delta: { stop_reason: finalStopReason, stop_sequence: null },
        usage: anthropicUsageObj(true, true),
    };
    if (mergedAppliedEdits.length > 0) {
        messageDeltaPayload.context_management = { applied_edits: mergedAppliedEdits };
    }
    yield sse('message_delta', messageDeltaPayload);
    yield sse('message_stop', { type: 'message_stop' });
}
/** Formats canonical stream events into OpenAI Responses SSE chunks (for Codex CLI `/v1/responses`) */
export async function* formatCanonicalToResponsesSse(events, requestedModel, onUsage, options = {}) {
    const respId = `resp_${crypto.randomBytes(12).toString('hex')}`;
    let rsItemId = `rs_${crypto.randomBytes(10).toString('hex')}`;
    let msgItemId = `msg_${crypto.randomBytes(10).toString('hex')}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const usage = { input: 0, output: 0, cached: 0, cacheCreation: 0, reasoningTokens: 0 };
    const fallbackInputTokens = Number(options?.fallbackInputTokens) > 0 ? Math.round(Number(options.fallbackInputTokens)) : 0;
    const customToolNames = options?.customToolNames instanceof Set
        ? options.customToolNames
        : (Array.isArray(options?.customToolNames) ? new Set(options.customToolNames) : null);
    let seqNum = 0;
    let estimatedOutputChars = 0;
    let nextOutputIndex = 0;
    let reasoningIdx = -1;
    let reasoningClosed = false;
    let fullReasoning = '';
    let textIdx = -1;
    let textClosed = false;
    let currentText = '';
    let currentAnnotations = [];
    let allText = '';
    let finishReason = 'stop';
    const toolMap = new Map();
    const indexToToolKey = new Map();
    let nextToolSeq = 0;
    const builtinOutIdxById = new Map();
    const builtinAddedIds = new Set();
    const builtinDoneIds = new Set();
    const finalOutputEntries = [];
    const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify({ type: event, sequence_number: seqNum++, ...data })}\n\n`;
    const isCustomToolName = (name, isNativeCustom) => Boolean(isNativeCustom || (name && customToolNames?.has(name)));
    const allocBuiltinOutIdx = (id) => {
        const key = String(id || `bi_${nextOutputIndex}`);
        if (builtinOutIdxById.has(key))
            return builtinOutIdxById.get(key);
        const idx = nextOutputIndex++;
        builtinOutIdxById.set(key, idx);
        return idx;
    };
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
    const closeTextIfOpen = () => {
        if (textIdx < 0 || textClosed)
            return [];
        textClosed = true;
        const anns = [...currentAnnotations];
        currentAnnotations = [];
        const msgDone = {
            id: msgItemId,
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: currentText, annotations: anns }],
        };
        finalOutputEntries.push({ outIdx: textIdx, item: msgDone });
        return [
            sse('response.output_text.done', {
                item_id: msgItemId,
                output_index: textIdx,
                content_index: 0,
                text: currentText,
            }),
            sse('response.content_part.done', {
                item_id: msgItemId,
                output_index: textIdx,
                content_index: 0,
                part: { type: 'output_text', text: currentText, annotations: anns },
            }),
            sse('response.output_item.done', { output_index: textIdx, item: msgDone }),
        ];
    };
    const effectiveUsage = (includeOutput = true) => {
        const effInput = (usage.input > 0 || usage.cached > 0) ? usage.input : fallbackInputTokens;
        const effOutput = usage.output > 0
            ? usage.output
            : (includeOutput && fallbackInputTokens > 0 && estimatedOutputChars > 0
                ? Math.max(1, Math.ceil(estimatedOutputChars / 3.5))
                : 0);
        return {
            input: effInput,
            output: effOutput,
            cached: usage.cached,
            cacheCreation: usage.cacheCreation,
            reasoningTokens: usage.reasoningTokens,
        };
    };
    const baseResp = (status, output = [], outputText, incompleteDetails) => {
        const eff = effectiveUsage(status !== 'in_progress');
        return {
            id: respId,
            object: 'response',
            created_at: createdAt,
            status,
            model: requestedModel,
            ...(incompleteDetails ? { incomplete_details: incompleteDetails } : {}),
            ...(outputText !== undefined ? { output_text: outputText } : {}),
            output,
            usage: {
                input_tokens: eff.input,
                output_tokens: eff.output,
                total_tokens: eff.input + eff.output,
                input_tokens_details: { cached_tokens: eff.cached },
                output_tokens_details: { reasoning_tokens: eff.reasoningTokens },
            },
        };
    };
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
            if (ev.reasoningTokens > 0)
                usage.reasoningTokens = Math.max(usage.reasoningTokens, ev.reasoningTokens);
            onUsage?.({ ...usage });
            continue;
        }
        if (ev.type === 'finish') {
            finishReason = ev.reason || 'stop';
            continue;
        }
        if (ev.type === 'reasoning') {
            estimatedOutputChars += ev.text.length;
            for (const frame of closeTextIfOpen())
                yield frame;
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
            estimatedOutputChars += ev.text.length;
            for (const frame of closeReasoningIfOpen())
                yield frame;
            if (textIdx < 0 || textClosed) {
                msgItemId = `msg_${crypto.randomBytes(10).toString('hex')}`;
                textIdx = nextOutputIndex++;
                textClosed = false;
                currentText = '';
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
            currentText += ev.text;
            allText += ev.text;
            yield sse('response.output_text.delta', {
                item_id: msgItemId,
                output_index: textIdx,
                content_index: 0,
                delta: ev.text,
            });
        }
        else if (ev.type === 'annotation' && ev.annotation) {
            currentAnnotations.push(ev.annotation);
            if (textIdx >= 0 && !textClosed) {
                yield sse('response.output_text.annotation.added', {
                    item_id: msgItemId,
                    output_index: textIdx,
                    content_index: 0,
                    annotation_index: currentAnnotations.length - 1,
                    annotation: ev.annotation,
                });
            }
        }
        else if (ev.type === 'responses_item') {
            if (ev.eventType === 'response.output_item.added' && ev.item) {
                for (const frame of closeReasoningIfOpen())
                    yield frame;
                for (const frame of closeTextIfOpen())
                    yield frame;
                const itemId = String(ev.item.id || ev.item.call_id || `bi_${nextOutputIndex}`);
                const outIdx = allocBuiltinOutIdx(itemId);
                if (!builtinAddedIds.has(itemId)) {
                    builtinAddedIds.add(itemId);
                    yield sse('response.output_item.added', { output_index: outIdx, item: ev.item });
                }
            }
            else if (ev.eventType === 'response.output_item.done' && ev.item) {
                for (const frame of closeReasoningIfOpen())
                    yield frame;
                for (const frame of closeTextIfOpen())
                    yield frame;
                const itemId = String(ev.item.id || ev.item.call_id || `bi_${nextOutputIndex}`);
                const outIdx = allocBuiltinOutIdx(itemId);
                if (!builtinAddedIds.has(itemId)) {
                    builtinAddedIds.add(itemId);
                    yield sse('response.output_item.added', {
                        output_index: outIdx,
                        item: { ...ev.item, status: 'in_progress' },
                    });
                }
                if (!builtinDoneIds.has(itemId)) {
                    builtinDoneIds.add(itemId);
                    yield sse('response.output_item.done', { output_index: outIdx, item: ev.item });
                    finalOutputEntries.push({ outIdx, item: ev.item });
                }
            }
            else if (ev.rawEvent && ev.eventType) {
                const rawCopy = { ...ev.rawEvent };
                delete rawCopy.type;
                delete rawCopy.sequence_number;
                const itemId = String(rawCopy.item_id || '');
                if (itemId) {
                    rawCopy.output_index = allocBuiltinOutIdx(itemId);
                }
                yield sse(ev.eventType, rawCopy);
            }
        }
        else if (ev.type === 'image') {
            if (ev.partial && ev.b64Json) {
                const itemId = String(ev.id || `ig_${crypto.randomBytes(6).toString('hex')}`);
                const outIdx = allocBuiltinOutIdx(itemId);
                if (!builtinAddedIds.has(itemId)) {
                    for (const frame of closeReasoningIfOpen())
                        yield frame;
                    for (const frame of closeTextIfOpen())
                        yield frame;
                    builtinAddedIds.add(itemId);
                    yield sse('response.output_item.added', {
                        output_index: outIdx,
                        item: { id: itemId, type: 'image_generation_call', status: 'generating', result: null },
                    });
                }
                yield sse('response.image_generation_call.partial_image', {
                    item_id: itemId,
                    output_index: outIdx,
                    partial_image_index: ev.partialIndex ?? 0,
                    partial_image_b64: ev.b64Json,
                });
            }
            else if (!ev.fromResponsesItem) {
                // Cross-protocol image (from Gemini or OpenAI Chat) -> emit native image_generation_call item
                for (const frame of closeReasoningIfOpen())
                    yield frame;
                for (const frame of closeTextIfOpen())
                    yield frame;
                const itemId = String(ev.id || `ig_${crypto.randomBytes(8).toString('hex')}`);
                const outIdx = allocBuiltinOutIdx(itemId);
                const b64OrUrl = extractImageEventB64(ev) || buildImageEventUrl(ev);
                if (b64OrUrl) {
                    const igItem = {
                        id: itemId,
                        type: 'image_generation_call',
                        status: 'completed',
                        result: b64OrUrl,
                        ...(ev.revisedPrompt ? { revised_prompt: ev.revisedPrompt } : {}),
                    };
                    yield sse('response.output_item.added', {
                        output_index: outIdx,
                        item: { id: itemId, type: 'image_generation_call', status: 'in_progress', result: null },
                    });
                    yield sse('response.output_item.done', { output_index: outIdx, item: igItem });
                    finalOutputEntries.push({ outIdx, item: igItem });
                }
            }
        }
        else if (ev.type === 'tool_call') {
            if (ev.argumentsDelta)
                estimatedOutputChars += ev.argumentsDelta.length;
            for (const frame of closeReasoningIfOpen())
                yield frame;
            for (const frame of closeTextIfOpen())
                yield frame;
            let key = indexToToolKey.get(ev.index);
            let entry = key !== undefined ? toolMap.get(key) : undefined;
            if (!entry || (ev.id && entry.callId && ev.id !== entry.callId)) {
                key = `fc_${ev.index}_${nextToolSeq++}`;
                const outIdx = nextOutputIndex++;
                const isNativeCustom = Boolean(ev.isCustomTool);
                const custom = isCustomToolName(ev.name || '', isNativeCustom);
                entry = {
                    outIdx,
                    itemId: `${custom ? 'ctc' : 'fc'}_${crypto.randomBytes(8).toString('hex')}`,
                    callId: ev.id || '',
                    name: ev.name || '',
                    args: '',
                    isNativeCustom,
                    isCustom: custom,
                    emittedAdded: false,
                    pendingDeltas: [],
                };
                toolMap.set(key, entry);
                indexToToolKey.set(ev.index, key);
            }
            else {
                if (ev.name)
                    entry.name = ev.name;
                if (ev.isCustomTool)
                    entry.isNativeCustom = true;
                if (isCustomToolName(entry.name, entry.isNativeCustom)) {
                    entry.isCustom = true;
                    if (!entry.emittedAdded && entry.itemId.startsWith('fc_')) {
                        entry.itemId = `ctc_${entry.itemId.slice(3)}`;
                    }
                }
                if (ev.id && !entry.emittedAdded)
                    entry.callId = ev.id;
            }
            if (ev.argumentsDelta) {
                entry.args += ev.argumentsDelta;
                if (!entry.emittedAdded) {
                    entry.pendingDeltas.push(ev.argumentsDelta);
                }
            }
            // Translated custom tools buffer JSON {"input":"..."} until completion so we unwrap cleanly before emitting deltas
            if (entry.isCustom && !entry.isNativeCustom) {
                continue;
            }
            if (!entry.emittedAdded && entry.name && (entry.callId || entry.args.length > 0)) {
                entry.emittedAdded = true;
                if (!entry.callId)
                    entry.callId = `call_${crypto.randomBytes(8).toString('hex')}`;
                if (entry.isCustom) {
                    yield sse('response.output_item.added', {
                        output_index: entry.outIdx,
                        item: {
                            id: entry.itemId,
                            type: 'custom_tool_call',
                            call_id: entry.callId,
                            name: entry.name,
                            input: '',
                            status: 'in_progress',
                        },
                    });
                    for (const d of entry.pendingDeltas) {
                        yield sse('response.custom_tool_call_input.delta', {
                            item_id: entry.itemId,
                            output_index: entry.outIdx,
                            delta: d,
                        });
                    }
                }
                else {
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
                }
                entry.pendingDeltas = [];
            }
            else if (entry.emittedAdded && ev.argumentsDelta) {
                yield sse(entry.isCustom ? 'response.custom_tool_call_input.delta' : 'response.function_call_arguments.delta', {
                    item_id: entry.itemId,
                    output_index: entry.outIdx,
                    delta: ev.argumentsDelta,
                });
            }
        }
    }
    for (const frame of closeReasoningIfOpen())
        yield frame;
    for (const frame of closeTextIfOpen())
        yield frame;
    for (const [, fc] of [...toolMap.entries()].sort((a, b) => a[1].outIdx - b[1].outIdx)) {
        if (!fc.callId)
            fc.callId = `call_${crypto.randomBytes(8).toString('hex')}`;
        fc.name = fc.name || 'tool';
        if (isCustomToolName(fc.name, fc.isNativeCustom)) {
            fc.isCustom = true;
        }
        if (fc.isCustom) {
            const finalInput = fc.isNativeCustom ? (fc.args || '') : unwrapResponsesCustomToolInput(fc.args || '');
            if (!fc.emittedAdded) {
                fc.emittedAdded = true;
                if (fc.itemId.startsWith('fc_'))
                    fc.itemId = `ctc_${fc.itemId.slice(3)}`;
                yield sse('response.output_item.added', {
                    output_index: fc.outIdx,
                    item: {
                        id: fc.itemId,
                        type: 'custom_tool_call',
                        call_id: fc.callId,
                        name: fc.name,
                        input: '',
                        status: 'in_progress',
                    },
                });
                if (finalInput) {
                    yield sse('response.custom_tool_call_input.delta', {
                        item_id: fc.itemId,
                        output_index: fc.outIdx,
                        delta: finalInput,
                    });
                }
                fc.pendingDeltas = [];
            }
            const ctcDone = {
                id: fc.itemId,
                type: 'custom_tool_call',
                call_id: fc.callId,
                name: fc.name,
                input: finalInput,
                status: 'completed',
            };
            yield sse('response.custom_tool_call_input.done', {
                item_id: fc.itemId,
                output_index: fc.outIdx,
                input: finalInput,
            });
            yield sse('response.output_item.done', { output_index: fc.outIdx, item: ctcDone });
            finalOutputEntries.push({ outIdx: fc.outIdx, item: ctcDone });
            continue;
        }
        if (!fc.emittedAdded) {
            fc.emittedAdded = true;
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
            name: fc.name,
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
    const effFinal = effectiveUsage(true);
    if ((usage.input === 0 && effFinal.input > 0) || (usage.output === 0 && effFinal.output > 0)) {
        onUsage?.({ ...effFinal });
    }
    const finalOutput = finalOutputEntries
        .sort((a, b) => a.outIdx - b.outIdx)
        .map((e) => e.item);
    const isIncomplete = finishReason === 'length' || finishReason === 'content_filter';
    if (isIncomplete) {
        const reason = finishReason === 'content_filter' ? 'content_filter' : 'max_output_tokens';
        yield sse('response.incomplete', { response: baseResp('incomplete', finalOutput, allText, { reason }) });
    }
    else {
        yield sse('response.completed', { response: baseResp('completed', finalOutput, allText) });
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
                else if (ev.type === 'image' && !ev.partial)
                    capture.imagesCount = (capture.imagesCount || 0) + 1;
                else if (ev.type === 'audio')
                    capture.hasAudio = true;
                else if (ev.type === 'responses_item' && ev.eventType === 'response.output_item.done' && ev.item?.type) {
                    capture.builtinItems = capture.builtinItems || [];
                    capture.builtinItems.push(ev.item.type);
                }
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
                            isCustomTool: Boolean(ev.isCustomTool),
                        };
                        toolCallsMap.set(entry.order, entry);
                        indexToEntry.set(ev.index, entry);
                    }
                    else {
                        if (ev.id)
                            entry.id = ev.id;
                        if (ev.name)
                            entry.name = ev.name;
                        if (ev.isCustomTool)
                            entry.isCustomTool = true;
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
                .map(({ id, name, arguments: args, isCustomTool }) => ({ id, name, arguments: args, ...(isCustomTool ? { isCustomTool: true } : {}) }));
        }
    }
}
/** Formats canonical stream events into a single OpenAI Responses v2 `compaction` output item SSE stream */
export async function* formatCanonicalToResponsesCompactionSse(events, requestedModel, onUsage, options = {}) {
    const respId = `resp_${crypto.randomBytes(12).toString('hex')}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const usage = { input: 0, output: 0, cached: 0, cacheCreation: 0, reasoningTokens: 0 };
    const fallbackInputTokens = Number(options?.fallbackInputTokens) > 0 ? Math.round(Number(options.fallbackInputTokens)) : 0;
    let seqNum = 0;
    let fullText = '';
    let fullReasoning = '';
    let nativeCompaction = null;
    const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify({ type: event, sequence_number: seqNum++, ...data })}\n\n`;
    const effectiveUsage = (includeOutput = true) => {
        const effInput = (usage.input > 0 || usage.cached > 0) ? usage.input : fallbackInputTokens;
        const outChars = fullText.length + fullReasoning.length;
        const effOutput = usage.output > 0
            ? usage.output
            : (includeOutput && fallbackInputTokens > 0 && outChars > 0 ? Math.max(1, Math.ceil(outChars / 3.5)) : 0);
        return {
            input: effInput,
            output: effOutput,
            cached: usage.cached,
            cacheCreation: usage.cacheCreation,
            reasoningTokens: usage.reasoningTokens,
        };
    };
    const baseResp = (status, output = []) => {
        const eff = effectiveUsage(status !== 'in_progress');
        return {
            id: respId,
            object: 'response',
            created_at: createdAt,
            status,
            model: requestedModel,
            output,
            usage: {
                input_tokens: eff.input,
                output_tokens: eff.output,
                total_tokens: eff.input + eff.output,
                input_tokens_details: { cached_tokens: eff.cached },
                output_tokens_details: { reasoning_tokens: eff.reasoningTokens },
            },
        };
    };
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
            if (ev.reasoningTokens > 0)
                usage.reasoningTokens = Math.max(usage.reasoningTokens, ev.reasoningTokens);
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
    const effFinal = effectiveUsage(true);
    if ((usage.input === 0 && effFinal.input > 0) || (usage.output === 0 && effFinal.output > 0)) {
        onUsage?.({ ...effFinal });
    }
    yield sse('response.output_item.added', { output_index: 0, item: cmpItem });
    yield sse('response.output_item.done', { output_index: 0, item: cmpItem });
    yield sse('response.completed', { response: baseResp('completed', [cmpItem]) });
}
export function formatCanonicalStreamForClient(clientProtocol, events, requestedModel, onUsage, capture, options = {}) {
    const tapped = capture ? tapCanonicalEvents(events, capture) : events;
    if (clientProtocol === 'anthropic') {
        return formatCanonicalToAnthropicSse(tapped, requestedModel, onUsage, options);
    }
    if (clientProtocol === 'responses') {
        if (options?.compactionMode) {
            return formatCanonicalToResponsesCompactionSse(tapped, requestedModel, onUsage, options);
        }
        return formatCanonicalToResponsesSse(tapped, requestedModel, onUsage, options);
    }
    return formatCanonicalToOpenAiSse(tapped, requestedModel, onUsage);
}
/** Collects a canonical stream into a complete non-streaming JSON payload for OpenAI / Anthropic / Responses */
export async function aggregateCanonicalStreamToJson(clientProtocol, events, requestedModel, options = {}) {
    let content = '';
    let reasoning = '';
    let thinkingSignature = '';
    const redactedThinkingBlocks = [];
    const anthropicCompactionParts = [];
    const upstreamAppliedEdits = [];
    let nativeCompaction = null;
    let finishReason = 'stop';
    const usage = { input: 0, output: 0, cached: 0, cacheCreation: 0, reasoningTokens: 0 };
    const fallbackInputTokens = Number(options?.fallbackInputTokens) > 0 ? Math.round(Number(options.fallbackInputTokens)) : 0;
    const preAppliedEdits = Array.isArray(options?.appliedEdits) ? options.appliedEdits : [];
    const anthropicCompactionMode = Boolean(options?.anthropicCompactionMode);
    const prefixCompactionBlock = typeof options?.prefixCompactionBlock === 'string' && options.prefixCompactionBlock.trim()
        ? options.prefixCompactionBlock.trim()
        : '';
    const compactionIterationUsage = options?.compactionIterationUsage && typeof options.compactionIterationUsage === 'object'
        ? options.compactionIterationUsage
        : null;
    const customToolNames = options?.customToolNames instanceof Set
        ? options.customToolNames
        : (Array.isArray(options?.customToolNames) ? new Set(options.customToolNames) : null);
    const toolCallsList = [];
    const indexToEntry = new Map();
    const collectedImages = [];
    const collectedResponsesItems = [];
    const collectedResponsesItemIds = new Set();
    const collectedAnnotations = [];
    let collectedAudio = null;
    for await (const ev of events) {
        if (ev.type === 'error') {
            throw new UpstreamStreamError(ev.message, ev.statusCode ?? 502, ev.rawPayload ?? null);
        }
        if (ev.type === 'text')
            content += ev.text;
        else if (ev.type === 'reasoning')
            reasoning += ev.text;
        else if (ev.type === 'image' && !ev.partial)
            collectedImages.push(ev);
        else if (ev.type === 'audio') {
            if (!collectedAudio) {
                collectedAudio = { id: ev.id || '', data: '', transcript: '', expires_at: ev.expiresAt ?? undefined };
            }
            if (ev.id)
                collectedAudio.id = ev.id;
            if (typeof ev.data === 'string')
                collectedAudio.data += ev.data;
            if (typeof ev.transcript === 'string')
                collectedAudio.transcript += ev.transcript;
            if (ev.expiresAt != null)
                collectedAudio.expires_at = ev.expiresAt;
        }
        else if (ev.type === 'annotation' && ev.annotation)
            collectedAnnotations.push(ev.annotation);
        else if (ev.type === 'responses_item' && ev.eventType === 'response.output_item.done' && ev.item) {
            const k = String(ev.item.id || ev.item.call_id || `${ev.item.type}:${collectedResponsesItems.length}`);
            if (!collectedResponsesItemIds.has(k)) {
                collectedResponsesItemIds.add(k);
                collectedResponsesItems.push(ev.item);
            }
        }
        else if (ev.type === 'anthropic_compaction' && ev.content)
            anthropicCompactionParts.push(ev.content);
        else if (ev.type === 'context_management' && Array.isArray(ev.appliedEdits))
            upstreamAppliedEdits.push(...ev.appliedEdits);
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
            if (ev.reasoningTokens > 0)
                usage.reasoningTokens = Math.max(usage.reasoningTokens, ev.reasoningTokens);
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
                    isCustomTool: Boolean(ev.isCustomTool),
                };
                toolCallsList.push(existing);
                indexToEntry.set(ev.index, existing);
            }
            else {
                if (ev.id)
                    existing.id = ev.id;
                if (ev.name)
                    existing.name = ev.name;
                if (ev.isCustomTool)
                    existing.isCustomTool = true;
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
    const totalOutChars = content.length + reasoning.length + anthropicCompactionParts.join('').length + toolCalls.reduce((acc, tc) => acc + (tc.arguments || '').length, 0);
    if (usage.input === 0 && usage.cached === 0 && usage.cacheCreation === 0 && fallbackInputTokens > 0) {
        usage.input = fallbackInputTokens;
    }
    if (usage.output === 0 && fallbackInputTokens > 0 && totalOutChars > 0) {
        usage.output = Math.max(1, Math.ceil(totalOutChars / 3.5));
    }
    const reconstructed = {
        text: content,
        reasoning,
        toolCalls: toolCalls.map(({ id, name, arguments: args, isCustomTool }) => ({ id, name, arguments: args, ...(isCustomTool ? { isCustomTool: true } : {}) })),
        ...(collectedImages.length > 0 ? { imagesCount: collectedImages.length } : {}),
        ...(collectedResponsesItems.length > 0 ? { builtinItems: collectedResponsesItems.map((it) => it.type) } : {}),
        ...(collectedAudio ? { hasAudio: true } : {}),
        finishReason,
    };
    if (clientProtocol === 'anthropic') {
        const blocks = [];
        const mergedAppliedEdits = [...preAppliedEdits, ...upstreamAppliedEdits];
        const uncachedInput = Math.max(0, usage.input - usage.cached - usage.cacheCreation);
        if (anthropicCompactionMode) {
            const summary = (anthropicCompactionParts.join('') || content || reasoning).trim();
            if (!summary) {
                throw new UpstreamStreamError('上下文压缩上游未返回有效摘要内容', 502);
            }
            blocks.push({ type: 'compaction', content: summary });
            const payload = {
                id: `msg_${crypto.randomBytes(12).toString('hex')}`,
                type: 'message',
                role: 'assistant',
                model: requestedModel,
                content: blocks,
                stop_reason: 'compaction',
                stop_sequence: null,
                usage: {
                    input_tokens: uncachedInput,
                    output_tokens: usage.output,
                    cache_read_input_tokens: usage.cached,
                    ...(usage.cacheCreation > 0 ? { cache_creation_input_tokens: usage.cacheCreation } : {}),
                    iterations: [{
                        type: 'compaction',
                        input_tokens: uncachedInput,
                        output_tokens: usage.output,
                        ...(usage.cached > 0 ? { cache_read_input_tokens: usage.cached } : {}),
                        ...(usage.cacheCreation > 0 ? { cache_creation_input_tokens: usage.cacheCreation } : {}),
                    }],
                },
            };
            if (mergedAppliedEdits.length > 0) {
                payload.context_management = { applied_edits: mergedAppliedEdits };
            }
            return { usage, reconstructed, payload };
        }
        if (prefixCompactionBlock) {
            blocks.push({ type: 'compaction', content: prefixCompactionBlock });
        }
        if (anthropicCompactionParts.length > 0) {
            blocks.push({ type: 'compaction', content: anthropicCompactionParts.join('') });
        }
        if (reasoning)
            blocks.push({ type: 'thinking', thinking: reasoning, signature: thinkingSignature || '' });
        for (const rt of redactedThinkingBlocks) {
            blocks.push({ type: 'redacted_thinking', data: rt });
        }
        if (content || collectedImages.length > 0 || (toolCalls.length === 0 && blocks.length === 0)) {
            const imgMd = collectedImages
                .map((img) => {
                const u = buildImageEventUrl(img);
                return u ? `![image](${u})` : '';
            })
                .filter(Boolean)
                .join('\n\n');
            const fullText = imgMd ? (content ? `${content}\n\n${imgMd}` : imgMd) : content;
            blocks.push({ type: 'text', text: fullText });
        }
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
        const usagePayload = {
            input_tokens: uncachedInput,
            output_tokens: usage.output,
            cache_read_input_tokens: usage.cached,
            ...(usage.cacheCreation > 0 ? { cache_creation_input_tokens: usage.cacheCreation } : {}),
        };
        if (compactionIterationUsage) {
            const cmpIn = Math.max(0, Number(compactionIterationUsage.input || 0) - Number(compactionIterationUsage.cached || 0) - Number(compactionIterationUsage.cacheCreation || 0));
            const cmpOut = Math.max(0, Number(compactionIterationUsage.output || 0));
            usagePayload.iterations = [
                { type: 'compaction', input_tokens: cmpIn, output_tokens: cmpOut },
                {
                    type: 'message',
                    input_tokens: uncachedInput,
                    output_tokens: usage.output,
                    ...(usage.cached > 0 ? { cache_read_input_tokens: usage.cached } : {}),
                    ...(usage.cacheCreation > 0 ? { cache_creation_input_tokens: usage.cacheCreation } : {}),
                },
            ];
        }
        const payload = {
            id: `msg_${crypto.randomBytes(12).toString('hex')}`,
            type: 'message',
            role: 'assistant',
            model: requestedModel,
            content: blocks,
            stop_reason: finishReason === 'tool_calls'
                ? 'tool_use'
                : finishReason === 'length'
                    ? 'max_tokens'
                    : finishReason === 'compaction'
                        ? 'compaction'
                        : finishReason === 'pause_turn'
                            ? 'pause_turn'
                            : 'end_turn',
            stop_sequence: null,
            usage: usagePayload,
        };
        if (mergedAppliedEdits.length > 0) {
            payload.context_management = { applied_edits: mergedAppliedEdits };
        }
        return {
            usage,
            reconstructed,
            payload,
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
                    object: options?.compactionObjectType || 'response',
                    created_at: Math.floor(Date.now() / 1000),
                    status: 'completed',
                    model: requestedModel,
                    output: [cmpItem],
                    usage: {
                        input_tokens: usage.input,
                        output_tokens: usage.output,
                        total_tokens: usage.input + usage.output,
                        input_tokens_details: { cached_tokens: usage.cached },
                        output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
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
        for (const bi of collectedResponsesItems) {
            output.push(bi);
        }
        for (const img of collectedImages) {
            if (img.fromResponsesItem)
                continue;
            const b64OrUrl = extractImageEventB64(img) || buildImageEventUrl(img);
            if (b64OrUrl) {
                output.push({
                    id: img.id || `ig_${crypto.randomBytes(8).toString('hex')}`,
                    type: 'image_generation_call',
                    status: 'completed',
                    result: b64OrUrl,
                    ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
                });
            }
        }
        if (content || (toolCalls.length === 0 && output.length === 0)) {
            output.push({
                id: `msg_${crypto.randomBytes(10).toString('hex')}`,
                type: 'message',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: content, annotations: collectedAnnotations }],
            });
        }
        for (const tc of toolCalls) {
            const isCustom = Boolean(tc.isCustomTool || (tc.name && customToolNames?.has(tc.name)));
            if (isCustom) {
                const finalInput = tc.isCustomTool ? (tc.arguments || '') : unwrapResponsesCustomToolInput(tc.arguments || '');
                output.push({
                    id: `ctc_${crypto.randomBytes(8).toString('hex')}`,
                    type: 'custom_tool_call',
                    call_id: tc.id,
                    name: tc.name || 'tool',
                    input: finalInput,
                    status: 'completed',
                });
            }
            else {
                output.push({
                    id: `fc_${crypto.randomBytes(8).toString('hex')}`,
                    type: 'function_call',
                    call_id: tc.id,
                    name: tc.name || 'tool',
                    arguments: tc.arguments || '{}',
                    status: 'completed',
                });
            }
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
                    output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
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
    if (collectedImages.length > 0) {
        const imgs = collectedImages
            .map((img) => {
            const u = buildImageEventUrl(img);
            return u ? { type: 'image_url', image_url: { url: u } } : null;
        })
            .filter(Boolean);
        if (imgs.length > 0)
            message.images = imgs;
    }
    if (collectedAudio) {
        const audioOut = {};
        if (collectedAudio.id)
            audioOut.id = collectedAudio.id;
        if (collectedAudio.data)
            audioOut.data = collectedAudio.data;
        if (collectedAudio.transcript)
            audioOut.transcript = collectedAudio.transcript;
        if (collectedAudio.expires_at != null)
            audioOut.expires_at = collectedAudio.expires_at;
        if (Object.keys(audioOut).length > 0)
            message.audio = audioOut;
    }
    if (collectedAnnotations.length > 0)
        message.annotations = collectedAnnotations;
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
