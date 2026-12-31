import { refreshCurrentAccount } from '../core/router/single-flight-refresh.js';
import crypto from 'node:crypto';
import { CHANNEL_IDS, isChannelId, } from '../types/channel.js';
import { hasCustomApiModelRules, matchCustomApiAccountModel, recordCustomApiLatency, recordCustomApiKeyResult, markCustomApiKeyFailed, countHealthyCustomApiKeys, acquireCustomApiKeySlot, releaseCustomApiKeySlot, isCustomApiPoolSaturationError } from '../channels/custom-api/index.js';
import { matchesAllowedModelList } from '../db/repos/api-key-repo.js';
import { NoAvailableAccountError, } from '../core/router/global-smart-router.js';
import { getAdminPassword, timingSafeEqualStr } from '../core/auth/admin-auth.js';
import { applyAnthropicContextManagementPreEdits, buildAnthropicCompactionChatBody, buildAnthropicPostCompactionBody, estimateAnthropicInputTokens, extractAnthropicCompactionConfig, extractResponsesCustomToolNames, hasResponsesCompactionTrigger, isOfficialAnthropicEndpoint, normalizeInboundToCanonicalChat, } from '../core/protocol/canonical.js';
import { aggregateCanonicalStreamToJson, formatCanonicalStreamForClient, inferJsonErrorStatus, openGatedCanonicalStream, parseUpstreamStreamToCanonical, StreamIdleTimeoutError, UpstreamStreamError, withIdleStallGuard, } from '../core/protocol/stream-translator.js';
import { executeModelScopeAsyncImage, UncertainImageChargeError, } from '../core/protocol/modelscope-images.js';
import { executeJimengAsyncImage, adaptJimengHistoryToOpenAiVideo, extractJimengHistoryId, extractJimengHistoryRecord, extractJimengVideoUrlFromRecord } from '../core/protocol/jimeng-media.js';
import { executeMuseAiChatCanonical, executeMuseAiImage, startMuseAiVideoJob, getMuseAiVideoJob, getMuseAiVideoFile, isMuseAiVideoId } from '../core/protocol/muse-ai-hatch.js';
import { readAllBuffer } from '../core/egress/account-transport.js';
import { adaptGeminiImageResponseToOpenAi, adaptGeminiVeoOperationToOpenAi, extractGeminiVeoVideoAsset, extractMediaResourceId, parseBase64DataUrl } from '../core/protocol/multipart.js';
import { computeOutputTps, parseCreditMultiplier } from '../db/repos/stats-repo.js';
import { classifyQuarantineReason } from '../core/scheduler/account-quarantine.js';
const NON_CHAT_PROTOCOLS = new Set([
    'images',
    'images-edits',
    'images-variations',
    'audio-speech',
    'audio-transcriptions',
    'audio-translations',
    'embeddings',
    'moderations',
    'rerank',
    'videos',
    'videos-generations',
    'files',
    'responses-resource',
]);
const RESOURCE_OPTIONAL_MODEL_PROTOCOLS = new Set(['videos', 'videos-generations', 'files', 'responses-resource']);
const DEFAULT_MODEL_BY_PROTOCOL = {
    'images-variations': 'dall-e-2',
    moderations: 'omni-moderation-latest',
};
import { parseUpstreamQuotaCooldownMs } from '../core/router/quota-cooldown.js';
import { parseContextSuffix, estimateInboundInputTokens, isContextLengthError, parseContextLimitFromError } from '../core/router/context-window.js';
import { applyRuntimeProtocolOverrides } from '../core/disguise/protocol-sync-manager.js';
const STREAM_IDLE_STALL_MS = 300_000;
const SENSITIVE_HEADER_RE = /^(authorization|x-authorization|x-api-key|cookie|set-cookie|x-cloudide-token|x-ide-token|x-refresh-token|x-security-token|dpop|proxy-authorization|x-aliyun-captcha-verify-param)$/i;
const JWT_TOKEN_RE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
function safeJsonStringify(val, maxLen = 65536) {
    try {
        const str = JSON.stringify(val, null, 2);
        return str ?? 'null';
    }
    catch {
        return String(val);
    }
}
function redactSecretsInText(raw, maxLen = 65536) {
    const scrubbed = String(raw || '')
        .replace(JWT_TOKEN_RE, 'eyJ***REDACTED_JWT***')
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***REDACTED***')
        .replace(/(?<![A-Za-z0-9_-])(sk-cph-|sk-ant-|sk-proj-|ms-|pt-|drt-|cpa_|cph_ps_|cph_rx_)[A-Za-z0-9_-]{6,}/g, '$1***REDACTED***')
        .replace(/(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/g, 'AIza***REDACTED***')
        .replace(/([?&](?:api_?key|key|token|access_token|secret|auth|password|sig|signature)=)[^&\s"'\\]+/gi, '$1***REDACTED***')
        .replace(/(^|[&?\s"'])(at=)[^&\s"'\\]+/gi, '$1$2***REDACTED***');
    return maxLen > 0 && scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen)}... [truncated]` : scrubbed;
}
function redactAndShrinkValue(val, maxStrLen = 4096, maxArrayLen = 32, depth = 0) {
    if (val === null || val === undefined)
        return val;
    if (typeof val === 'string') {
        const clean = redactSecretsInText(val, 0);
        return clean.length > maxStrLen ? `${clean.slice(0, maxStrLen)}... [truncated ${clean.length} chars]` : clean;
    }
    if (typeof val !== 'object')
        return val;
    if (depth >= 6)
        return '[nested]';
    if (Array.isArray(val)) {
        const slice = val.slice(0, maxArrayLen).map((item) => redactAndShrinkValue(item, maxStrLen, maxArrayLen, depth + 1));
        if (val.length > maxArrayLen) {
            slice.push(`[... ${val.length - maxArrayLen} more items truncated]`);
        }
        return slice;
    }
    const out = {};
    for (const [k, v] of Object.entries(val)) {
        out[k] = redactAndShrinkValue(v, maxStrLen, maxArrayLen, depth + 1);
    }
    return out;
}
function redactHeaders(headers) {
    const safeHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
        const strVal = Array.isArray(v) ? v.join(', ') : String(v ?? '');
        if (SENSITIVE_HEADER_RE.test(k)) {
            safeHeaders[k] = strVal
                ? /^bearer\s+/i.test(strVal)
                    ? 'Bearer ***REDACTED***'
                    : '***REDACTED***'
                : '';
        }
        else {
            safeHeaders[k] = redactSecretsInText(strVal, 512);
        }
    }
    return safeHeaders;
}
function buildRedactedInboundSnapshot(req, rawBody, protocol) {
    return {
        method: req.method,
        url: redactSecretsInText(req.url, 2048),
        protocol,
        headers: redactHeaders(req.headers || {}),
        body: rawBody,
    };
}
function buildRedactedDebugReq(prepared, inboundSnapshot = null) {
    const doc = {};
    if (inboundSnapshot)
        doc.inbound = { ...inboundSnapshot };
    if (prepared) {
        const safePreparedBody = Buffer.isBuffer(prepared.body)
            ? `[binary ${prepared.body.length} bytes (${prepared.headers?.['Content-Type'] || prepared.headers?.['content-type'] || 'application/octet-stream'})]`
            : prepared.body;
        doc.upstream = {
            method: prepared.method,
            url: redactSecretsInText(prepared.url, 2048),
            protocol: prepared.upstreamProtocol ?? 'openai-chat',
            headers: redactHeaders(prepared.headers || {}),
            body: safePreparedBody,
        };
    }
    let out = redactSecretsInText(safeJsonStringify(doc, 65536), 0);
    if (out.length <= 65536) {
        return out;
    }
    // Always preserve valid JSON when oversized (>64KB) so log viewer & cURL replay never break
    if (doc.upstream && doc.upstream.body !== undefined) {
        doc.upstream = { ...doc.upstream, body: redactAndShrinkValue(doc.upstream.body, 2048, 16) };
    }
    out = redactSecretsInText(safeJsonStringify(doc, 65536), 0);
    if (out.length <= 65536) {
        return out;
    }
    if (doc.inbound && doc.inbound.body !== undefined) {
        doc.inbound = { ...doc.inbound, body: redactAndShrinkValue(doc.inbound.body, 2048, 16) };
    }
    out = redactSecretsInText(safeJsonStringify(doc, 65536), 0);
    if (out.length <= 65536) {
        return out;
    }
    if (doc.upstream && doc.upstream.body !== undefined) {
        doc.upstream = { ...doc.upstream, body: '[omitted: oversized request payload]' };
    }
    if (doc.inbound && doc.inbound.body !== undefined) {
        doc.inbound = { ...doc.inbound, body: redactAndShrinkValue(doc.inbound.body, 512, 8) };
    }
    out = redactSecretsInText(safeJsonStringify(doc, 65536), 0);
    if (out.length <= 65536) {
        return out;
    }
    return safeJsonStringify({
        truncated: true,
        inbound: doc.inbound ? { method: doc.inbound.method, url: doc.inbound.url, protocol: doc.inbound.protocol, model: doc.inbound.body?.model } : null,
        upstream: doc.upstream ? { method: doc.upstream.method, url: doc.upstream.url, protocol: doc.upstream.protocol } : null,
    }, 65536);
}
function extractReconstructedFromJson(protocol, data) {
    if (!data || typeof data !== 'object')
        return null;
    if (protocol === 'anthropic' && Array.isArray(data.content)) {
        const textParts = [];
        const reasoningParts = [];
        const toolCalls = [];
        for (const blk of data.content) {
            if (!blk || typeof blk !== 'object')
                continue;
            if (blk.type === 'text' && typeof blk.text === 'string')
                textParts.push(blk.text);
            else if (blk.type === 'compaction' && typeof blk.content === 'string')
                textParts.push(`[compaction len=${blk.content.length}]`);
            else if (blk.type === 'thinking' && typeof blk.thinking === 'string')
                reasoningParts.push(blk.thinking);
            else if (blk.type === 'tool_use') {
                toolCalls.push({
                    id: blk.id || '',
                    name: blk.name || '',
                    arguments: typeof blk.input === 'string' ? blk.input : safeJsonStringify(blk.input ?? {}, 4096),
                });
            }
        }
        return {
            text: textParts.join(''),
            reasoning: reasoningParts.join('\n'),
            toolCalls,
            finishReason: data.stop_reason ?? 'end_turn',
        };
    }
    if (protocol === 'responses' && Array.isArray(data.output)) {
        const textParts = [];
        const reasoningParts = [];
        const toolCalls = [];
        for (const item of data.output) {
            if (!item || typeof item !== 'object')
                continue;
            if (item.type === 'reasoning' && Array.isArray(item.summary)) {
                for (const sp of item.summary) {
                    if (typeof sp?.text === 'string')
                        reasoningParts.push(sp.text);
                }
            }
            else if (item.type === 'message' && Array.isArray(item.content)) {
                for (const cp of item.content) {
                    if (typeof cp?.text === 'string')
                        textParts.push(cp.text);
                }
            }
            else if (item.type === 'function_call') {
                toolCalls.push({
                    id: item.call_id || item.id || '',
                    name: item.name || '',
                    arguments: typeof item.arguments === 'string' ? item.arguments : safeJsonStringify(item.arguments ?? {}, 4096),
                });
            }
            else if (item.type === 'custom_tool_call') {
                toolCalls.push({
                    id: item.call_id || item.id || '',
                    name: item.name || '',
                    arguments: typeof item.input === 'string' ? item.input : safeJsonStringify(item.input ?? '', 4096),
                });
            }
            else if ((item.type === 'compaction' || item.type === 'context_compaction') && typeof item.encrypted_content === 'string') {
                textParts.push(`[compaction item len=${item.encrypted_content.length}]`);
            }
            else if (item.type === 'image_generation_call') {
                const desc = typeof item.revised_prompt === 'string' && item.revised_prompt ? item.revised_prompt.slice(0, 160) : 'image';
                textParts.push(`[image_generation_call: ${desc}]`);
            }
        }
        return {
            text: textParts.join('') || (typeof data.output_text === 'string' ? data.output_text : ''),
            reasoning: reasoningParts.join('\n'),
            toolCalls,
            finishReason: data.status ?? 'completed',
        };
    }
    if (Array.isArray(data.choices) && data.choices[0]?.message) {
        const msg = data.choices[0].message;
        const toolCalls = Array.isArray(msg.tool_calls)
            ? msg.tool_calls.map((tc) => ({
                id: tc.id || '',
                name: tc.function?.name || '',
                arguments: tc.function?.arguments || '{}',
            }))
            : [];
        return {
            text: typeof msg.content === 'string' ? msg.content : '',
            reasoning: typeof msg.reasoning_content === 'string' ? msg.reasoning_content : (typeof msg.reasoning === 'string' ? msg.reasoning : ''),
            toolCalls,
            ...(Array.isArray(msg.images) && msg.images.length > 0 ? { imagesCount: msg.images.length } : {}),
            ...(msg.audio ? { hasAudio: true } : {}),
            finishReason: data.choices[0].finish_reason ?? 'stop',
        };
    }
    return null;
}
function buildRedactedDebugRes(statusCode, payload, extra = null) {
    const doc = { statusCode };
    if (extra && typeof extra === 'object')
        Object.assign(doc, extra);
    if (payload !== undefined)
        doc.body = payload;
    let out = safeJsonStringify(doc, 65536);
    if (out.length > 65536 && doc.body !== undefined) {
        const bodyStr = typeof payload === 'string' ? payload : safeJsonStringify(payload, 32768);
        doc.body = bodyStr.length > 32768 ? `${bodyStr.slice(0, 32768)}... [truncated]` : bodyStr;
        out = safeJsonStringify(doc, 65536);
    }
    return redactSecretsInText(out, 65536);
}
function extractGatewayKey(req) {
    const auth = String(req.headers.authorization || '').trim();
    if (auth.toLowerCase().startsWith('bearer '))
        return auth.slice(7).trim();
    const xApiKey = String(req.headers['x-api-key'] || '').trim();
    if (xApiKey)
        return xApiKey;
    return '';
}
function extractSessionKey(req, body) {
    for (const h of [
        'x-session-id',
        'x-conversation-id',
        'x-client-session-id',
        'session_id',
        'session-id',
        'x-codex-session-id',
        'openai-conversation-id',
        'x-axonhub-session-id',
        'x-axonhub-conversation-id',
        'x-opencode-session',
        'x-opencode-session-id',
        'x-claude-code-session-id',
    ]) {
        const val = req.headers[h];
        if (typeof val === 'string' && val.trim())
            return val.trim();
    }
    if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim()) {
        return body.prompt_cache_key.trim();
    }
    if (typeof body.conversation === 'string' && body.conversation.trim()) {
        return body.conversation.trim();
    }
    const meta = body.metadata;
    if (meta && typeof meta.user_id === 'string' && meta.user_id.trim()) {
        return meta.user_id.trim();
    }
    return undefined;
}
function extractUsageTokens(data) {
    const u = data?.usage;
    if (!u || typeof u !== 'object')
        return { input: 0, output: 0, cached: 0 };
    const safeInt = (v) => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    };
    const output = safeInt(u.completion_tokens ?? u.output_tokens ?? 0);
    let input = 0;
    let cached = 0;
    if (u.prompt_tokens != null) {
        input = safeInt(u.prompt_tokens);
        cached = safeInt(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0);
    }
    else if (u.input_tokens != null) {
        if (u.input_tokens_details != null) {
            input = safeInt(u.input_tokens);
            cached = safeInt(u.input_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0);
        }
        else if (u.cache_read_input_tokens != null || u.cache_creation_input_tokens != null) {
            cached = safeInt(u.cache_read_input_tokens ?? 0);
            const cacheCreation = safeInt(u.cache_creation_input_tokens ?? 0);
            input = safeInt(u.input_tokens) + cached + cacheCreation;
        }
        else {
            input = safeInt(u.input_tokens);
            cached = safeInt(u.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0);
        }
    }
    else {
        cached = safeInt(u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? u.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0);
        input = cached + safeInt(u.cache_creation_input_tokens ?? 0);
    }
    return { input, output, cached };
}
const THINKING_SUFFIX_MAP = {
    off: 'none',
    none: 'none',
    disabled: 'none',
    minimal: 'minimal',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
};
function parseThinkingSuffix(rawModel) {
    const idx = rawModel.lastIndexOf(':');
    if (idx <= 0 || idx === rawModel.length - 1)
        return null;
    const suffix = rawModel.slice(idx + 1).trim().toLowerCase();
    const mapped = THINKING_SUFFIX_MAP[suffix];
    if (!mapped)
        return null;
    const baseModel = rawModel.slice(0, idx).trim();
    if (!baseModel)
        return null;
    return { baseModel, effort: mapped };
}
function resolveVirtualModelSuffixes(requestedModel, exactExistsFn, modelExistsFn) {
    const ctxFirst = parseContextSuffix(requestedModel);
    const afterCtx = ctxFirst ? ctxFirst.baseModel : requestedModel;
    const thinkParsed = parseThinkingSuffix(afterCtx);
    const afterThink = thinkParsed ? thinkParsed.baseModel : afterCtx;
    const ctxSecond = !ctxFirst ? parseContextSuffix(afterThink) : null;
    const stripped = ctxSecond ? ctxSecond.baseModel : afterThink;
    if (stripped === requestedModel) {
        return { lookupModel: requestedModel, suffixReasoningEffort: '', clientContextTag: '' };
    }
    if (!exactExistsFn() && modelExistsFn(stripped)) {
        return {
            lookupModel: stripped,
            suffixReasoningEffort: thinkParsed ? thinkParsed.effort : '',
            clientContextTag: ctxFirst ? ctxFirst.tag : (ctxSecond ? ctxSecond.tag : ''),
        };
    }
    return { lookupModel: requestedModel, suffixReasoningEffort: '', clientContextTag: '' };
}
function describeClientReasoning(body) {
    if (typeof body.reasoning_effort === 'string' && body.reasoning_effort.trim()) {
        return body.reasoning_effort.trim().toLowerCase();
    }
    if (body.reasoning && typeof body.reasoning === 'object' && typeof body.reasoning.effort === 'string' && body.reasoning.effort.trim()) {
        return body.reasoning.effort.trim().toLowerCase();
    }
    if (body.thinking && typeof body.thinking === 'object') {
        const t = String(body.thinking.type || '').trim().toLowerCase();
        if (t === 'disabled')
            return 'none';
        if (t)
            return t;
    }
    return '';
}
function resolveUpstreamCooldownMs(pod, status, parsedErr, headers, errKind, globalSettings) {
    const gs = globalSettings || {};
    if (errKind === 'concurrency_limited') {
        const retryAfter = parseRetryAfterMs(headers);
        if (retryAfter != null) {
            return Math.min(15_000, Math.max(1_500, retryAfter));
        }
        const podMs = pod?.getUpstreamCooldownMs?.(status, parsedErr, headers);
        if (typeof podMs === 'number' && Number.isFinite(podMs) && podMs > 0) {
            return Math.min(15_000, Math.max(1_500, podMs));
        }
        return 2_500;
    }
    if (errKind === 'quota_limited') {
        const defaultRateMs = Math.max(1000, Math.round(Number(gs.rateLimitCooldownSec ?? 60) * 1000));
        return (parseRetryAfterMs(headers) ??
            pod?.getUpstreamCooldownMs?.(status, parsedErr, headers) ??
            parseUpstreamQuotaCooldownMs(status, parsedErr, headers) ??
            defaultRateMs);
    }
    if (errKind === 'token_expired') {
        return Math.max(1000, Math.round(Number(gs.authErrorCooldownSec ?? 300) * 1000));
    }
    return Math.max(1000, Math.round(Number(gs.errorCooldownSec ?? 30) * 1000));
}
function parseRetryAfterMs(headers) {
    const raw = headers?.['retry-after'] ?? headers?.['Retry-After'];
    if (raw == null)
        return undefined;
    const s = String(Array.isArray(raw) ? raw[0] : raw).trim();
    if (!s)
        return undefined;
    const secs = Number(s);
    if (Number.isFinite(secs) && secs > 0) {
        return Math.min(86_400_000, Math.max(5_000, Math.round(secs * 1000)));
    }
    const ts = Date.parse(s);
    if (!Number.isNaN(ts)) {
        const delta = ts - Date.now();
        if (delta > 0)
            return Math.min(86_400_000, Math.max(5_000, delta));
    }
    return undefined;
}
function formatProtocolError(protocol, message, type = 'api_error', code = null) {
    if (protocol === 'anthropic') {
        return { type: 'error', error: { type, message } };
    }
    return { error: { message, type, ...(code ? { param: null, code } : {}) } };
}
function extractErrorMessageText(rawErr, fallback = '') {
    if (rawErr && typeof rawErr === 'object') {
        const candidates = [
            rawErr.error?.message,
            typeof rawErr.error === 'string' ? rawErr.error : '',
            rawErr.message,
            rawErr.msg,
            rawErr.error_msg,
            rawErr.detail,
        ];
        for (const c of candidates) {
            if (typeof c === 'string' && c.trim())
                return c.trim();
        }
        try {
            const s = JSON.stringify(rawErr);
            if (s && s !== '{}')
                return s.slice(0, 400);
        }
        catch {
            // ignore
        }
    }
    else if (typeof rawErr === 'string' && rawErr.trim()) {
        return rawErr.trim();
    }
    return String(fallback || 'Upstream request failed').trim() || 'Upstream request failed';
}
function mapStatusToAnthropicErrorType(statusCode) {
    const s = Number(statusCode || 0);
    if (s === 400 || s === 422)
        return 'invalid_request_error';
    if (s === 401)
        return 'authentication_error';
    if (s === 403)
        return 'permission_error';
    if (s === 404)
        return 'not_found_error';
    if (s === 413)
        return 'request_too_large';
    if (s === 429)
        return 'rate_limit_error';
    if (s === 529)
        return 'overloaded_error';
    return 'api_error';
}
function mapStatusToOpenAiErrorMeta(statusCode) {
    const s = Number(statusCode || 0);
    if (s === 400 || s === 422)
        return { type: 'invalid_request_error', code: 'invalid_request_error' };
    if (s === 401)
        return { type: 'authentication_error', code: 'invalid_api_key' };
    if (s === 403)
        return { type: 'permission_error', code: 'insufficient_permissions' };
    if (s === 404)
        return { type: 'not_found_error', code: 'model_not_found' };
    if (s === 413)
        return { type: 'invalid_request_error', code: 'context_length_exceeded' };
    if (s === 429)
        return { type: 'rate_limit_error', code: 'rate_limit_exceeded' };
    if (s === 529)
        return { type: 'server_error', code: 'server_overloaded' };
    return { type: 'server_error', code: 'upstream_error' };
}
function normalizeAnthropicContextLengthMessage(rawMsg, estInputTokens = 0) {
    if (/prompt is too long/i.test(rawMsg))
        return rawMsg;
    const parsedLimit = parseContextLimitFromError(rawMsg);
    const tail = rawMsg.slice(0, 220);
    if (parsedLimit && estInputTokens > 0) {
        const reportedEst = Math.max(Math.round(estInputTokens), parsedLimit + 1024);
        return `prompt is too long: ${reportedEst} tokens > ${parsedLimit} maximum (${tail})`;
    }
    if (parsedLimit) {
        return `prompt is too long: exceeds ${parsedLimit} maximum (${tail})`;
    }
    return `prompt is too long: ${tail}`;
}
function formatGatewayClientError(protocol, statusCode, rawErr, fallbackMsg = '', estInputTokens = 0) {
    const numStatus = Number(statusCode || 0) || 502;
    const rawMsg = extractErrorMessageText(rawErr, fallbackMsg);
    const ctxOverflow = isContextLengthError(numStatus, rawMsg);
    if (protocol === 'anthropic') {
        if (ctxOverflow) {
            const outStatus = numStatus === 413 ? 413 : 400;
            const errType = outStatus === 413 ? 'request_too_large' : 'invalid_request_error';
            const msg = normalizeAnthropicContextLengthMessage(rawMsg, estInputTokens);
            return { status: outStatus, body: { type: 'error', error: { type: errType, message: msg } } };
        }
        if (rawErr && typeof rawErr === 'object' && rawErr.type === 'error' && rawErr.error && typeof rawErr.error.type === 'string' && typeof rawErr.error.message === 'string') {
            return { status: numStatus, body: rawErr };
        }
        return {
            status: numStatus,
            body: { type: 'error', error: { type: mapStatusToAnthropicErrorType(numStatus), message: rawMsg } },
        };
    }
    if (ctxOverflow) {
        return {
            status: 400,
            body: {
                error: {
                    message: rawMsg,
                    type: 'invalid_request_error',
                    param: null,
                    code: 'context_length_exceeded',
                },
            },
        };
    }
    if (rawErr && typeof rawErr === 'object' && rawErr.error && typeof rawErr.error === 'object' && typeof rawErr.error.message === 'string') {
        if (protocol === 'responses' && rawErr.error.code == null) {
            const meta = mapStatusToOpenAiErrorMeta(numStatus);
            return {
                status: numStatus,
                body: {
                    ...rawErr,
                    error: {
                        ...rawErr.error,
                        type: rawErr.error.type || meta.type,
                        param: rawErr.error.param ?? null,
                        code: meta.code,
                    },
                },
            };
        }
        return { status: numStatus, body: rawErr };
    }
    const meta = mapStatusToOpenAiErrorMeta(numStatus);
    return {
        status: numStatus,
        body: {
            error: {
                message: rawMsg,
                type: meta.type,
                param: null,
                code: meta.code,
            },
        },
    };
}
const gatewayAuthFailMap = new Map();

function checkGatewayAuthRateLimit(req) {
    const ip = String(req.ip || req.headers['x-real-ip'] || 'unknown');
    const now = Date.now();
    const rec = gatewayAuthFailMap.get(ip);
    if (rec && rec.resetAt > now && rec.count >= 30) {
        return Math.max(1, Math.ceil((rec.resetAt - now) / 1000));
    }
    return 0;
}
function recordGatewayAuthFail(req) {
    const ip = String(req.ip || req.headers['x-real-ip'] || 'unknown');
    const now = Date.now();
    if (gatewayAuthFailMap.size > 1024) {
        for (const [k, v] of gatewayAuthFailMap.entries()) {
            if (v.resetAt <= now)
                gatewayAuthFailMap.delete(k);
        }
        if (gatewayAuthFailMap.size > 1024)
            gatewayAuthFailMap.clear();
    }
    const prev = gatewayAuthFailMap.get(ip);
    const next = prev && prev.resetAt > now ? prev.count + 1 : 1;
    gatewayAuthFailMap.set(ip, { count: next, resetAt: now + 60_000 });
}
export function registerProxyGatewayRoutes(app, deps) {
    let consecutiveGatewayFailCount = 0;
    let failureAlertActive = false;
    const resourceAffinityMap = new Map();
    const RESOURCE_AFFINITY_TTL_MS = 24 * 3600_000;
    const RESOURCE_AFFINITY_META_KEY = 'media_resource_affinity_v1';
    const RESOURCE_AFFINITY_PERSIST_MAX = 200;
    // Hydrate recent non-secret video/file affinity from SQLite so in-flight async video tasks survive restarts
    if (deps.db) {
        try {
            const row = deps.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(RESOURCE_AFFINITY_META_KEY);
            if (row && typeof row.value === 'string' && row.value.trim()) {
                const parsed = JSON.parse(row.value);
                const now = Date.now();
                if (Array.isArray(parsed)) {
                    for (const item of parsed) {
                        if (!item || typeof item.k !== 'string' || !item.channelId || !item.accountId)
                            continue;
                        const createdAt = Number(item.createdAt || 0);
                        if (!createdAt || now - createdAt > RESOURCE_AFFINITY_TTL_MS)
                            continue;
                        resourceAffinityMap.set(item.k, {
                            channelId: String(item.channelId),
                            accountId: String(item.accountId),
                            keyIndex: Number.isInteger(item.keyIndex) ? item.keyIndex : undefined,
                            model: typeof item.model === 'string' ? item.model : undefined,
                            seconds: typeof item.seconds === 'string' ? item.seconds : undefined,
                            size: typeof item.size === 'string' ? item.size : undefined,
                            createdAt,
                        });
                    }
                }
            }
        }
        catch {
            // ignore corrupted/missing meta row
        }
    }
    const persistResourceAffinity = () => {
        if (!deps.db)
            return;
        try {
            const now = Date.now();
            const rows = [];
            for (const [ek, ev] of resourceAffinityMap.entries()) {
                if (!ev || now - ev.createdAt > RESOURCE_AFFINITY_TTL_MS) {
                    resourceAffinityMap.delete(ek);
                    continue;
                }
                if (!ek.startsWith('videos:') && !ek.startsWith('files:'))
                    continue;
                rows.push({
                    k: ek,
                    channelId: ev.channelId,
                    accountId: ev.accountId,
                    ...(Number.isInteger(ev.keyIndex) ? { keyIndex: ev.keyIndex } : {}),
                    ...(ev.model ? { model: ev.model } : {}),
                    ...(ev.seconds ? { seconds: ev.seconds } : {}),
                    ...(ev.size ? { size: ev.size } : {}),
                    createdAt: ev.createdAt,
                });
            }
            rows.sort((a, b) => b.createdAt - a.createdAt);
            const bounded = rows.slice(0, RESOURCE_AFFINITY_PERSIST_MAX);
            deps.db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(RESOURCE_AFFINITY_META_KEY, JSON.stringify(bounded));
        }
        catch {
            // best-effort persistence
        }
    };
    const rememberResourceAffinity = (kind, id, info) => {
        const k = `${String(kind || '').trim()}:${String(id || '').trim()}`;
        if (!kind || !id || !info?.channelId || !info?.accountId)
            return;
        if (resourceAffinityMap.size >= 4096) {
            const now = Date.now();
            for (const [ek, ev] of resourceAffinityMap.entries()) {
                if (now - ev.createdAt > RESOURCE_AFFINITY_TTL_MS)
                    resourceAffinityMap.delete(ek);
            }
            if (resourceAffinityMap.size >= 4096) {
                const oldestKey = resourceAffinityMap.keys().next().value;
                if (oldestKey)
                    resourceAffinityMap.delete(oldestKey);
            }
        }
        const prev = resourceAffinityMap.get(k);
        resourceAffinityMap.set(k, {
            channelId: info.channelId,
            accountId: info.accountId,
            keyIndex: Number.isInteger(info.keyIndex) ? info.keyIndex : prev?.keyIndex,
            model: info.model || prev?.model,
            seconds: info.seconds != null ? String(info.seconds) : prev?.seconds,
            size: info.size != null ? String(info.size) : prev?.size,
            createdAt: prev?.createdAt || Date.now(),
        });
        if (kind === 'videos' || kind === 'files') {
            persistResourceAffinity();
        }
    };
    const lookupResourceAffinity = (kind, id) => {
        if (!kind || !id)
            return null;
        const k = `${String(kind || '').trim()}:${String(id || '').trim()}`;
        const hit = resourceAffinityMap.get(k);
        if (!hit)
            return null;
        if (Date.now() - hit.createdAt > RESOURCE_AFFINITY_TTL_MS) {
            resourceAffinityMap.delete(k);
            return null;
        }
        return hit;
    };
    const safeRecordRequest = (rawEntry, apiKey) => {
        try {
            const { _customApiKey, _skipKeyRecord, ...entry } = rawEntry;
            if (entry.channelId === 'custom-api') {
                const ok = entry.statusCode >= 200 && entry.statusCode < 300;
                const sample = Number(entry.ttftMs || entry.latencyMs || 0);
                if (ok && sample > 0)
                    recordCustomApiLatency(entry.accountId, sample);
                if (_customApiKey && !_skipKeyRecord) {
                    recordCustomApiKeyResult(entry.accountId, _customApiKey, {
                        ok,
                        latencyMs: sample,
                        statusCode: entry.statusCode,
                        errorMsg: entry.errorMsg,
                        model: entry.upstreamModel,
                        tokens: Number(entry.inputTokens || 0) + Number(entry.outputTokens || 0),
                    });
                }
            }
            if (!entry.isTest && entry.accountId !== 'gateway-cache') {
                if (entry.statusCode >= 200 && entry.statusCode < 300) {
                    if (failureAlertActive) {
                        failureAlertActive = false;
                        void deps.notifier?.notify({
                            event: 'gateway_recovered', level: 'info', targetId: 'global',
                            title: '网关连续失败已结束',
                            message: `连续失败 ${consecutiveGatewayFailCount} 次后，网关已收到成功的上游响应。`,
                        });
                    }
                    consecutiveGatewayFailCount = 0;
                }
                else if (entry.statusCode >= 401 && entry.statusCode !== 404 && entry.statusCode !== 499) {
                    consecutiveGatewayFailCount++;
                    const burstThresh = Math.max(1, Number(deps.globalSettingsRepo?.get?.().alertFailureBurstThreshold ?? 5));
                    if (consecutiveGatewayFailCount >= burstThresh) {
                        failureAlertActive = true;
                        void deps.notifier?.notify({
                            event: 'gateway_failover_exhausted',
                            level: 'critical',
                            targetId: entry.channelId || 'global',
                            title: `网关连续失败告警 (${consecutiveGatewayFailCount} 次)`,
                            message: `最近请求 [${entry.model}] 在 [${entry.channelId}] 最终返回 HTTP ${entry.statusCode}：${String(entry.errorMsg || '').slice(0, 140)}`,
                            details: { channelId: entry.channelId, model: entry.model, statusCode: entry.statusCode },
                        });
                    }
                }
            }
            const writeStats = () => deps.statsRepo.recordRequest(entry);
            if (apiKey && !entry.isTest)
                deps.apiKeyRepo.recordUsage(apiKey.id, entry.inputTokens + entry.outputTokens, writeStats);
            else writeStats();
            deps.accountLimiter?.invalidateUsage(entry.accountId);
        }
        catch (err) {
            console.error('[proxy-gateway] recordRequest failed:', err?.message || err);
        }
    };
    const findMatchingDisabledDbKey = (got) => {
        if (!got)
            return null;
        for (const k of deps.apiKeyRepo.listAll()) {
            if (!k.enabled && timingSafeEqualStr(got, k.keyValue))
                return k;
        }
        return null;
    };
    const enforceKeyStanding = (apiKey, req, reply) => {
        if (!apiKey)
            return true;
        const now = Date.now();
        const rolled = deps.apiKeyRepo._maybeRolloverQuota ? deps.apiKeyRepo._maybeRolloverQuota(apiKey, now) : apiKey;
        const authErrProto = String(req.url || '').includes('/v1/messages') ? 'anthropic' : 'openai';
        if (rolled.expiresAt && now >= rolled.expiresAt) {
            reply.code(403).send(formatProtocolError(authErrProto, `API Key (${rolled.name}) 已过期`, 'permission_error'));
            return false;
        }
        if (rolled.maxTotalTokens && rolled.totalTokens >= rolled.maxTotalTokens) {
            if (rolled.quotaResetAt > now) reply.header('Retry-After', String(Math.ceil((rolled.quotaResetAt - now) / 1000)));
            reply.header('X-CPH-Limit-Source', 'key-budget').code(429).send(formatProtocolError(authErrProto, `API Key (${rolled.name}) 累计 Token 已达额度上限 (${rolled.totalTokens} / ${rolled.maxTotalTokens})`, 'quota_exceeded'));
            return false;
        }
        return true;
    };
    /** Unified Global Gateway Key Auth: accepts DB managed multi-keys OR GLOBAL_GATEWAY_KEY env var */
    const authenticateGlobalGateway = (req, reply) => {
        const blockedSec = checkGatewayAuthRateLimit(req);
        if (blockedSec > 0) {
            const authErrProto = String(req.url || '').includes('/v1/messages') ? 'anthropic' : 'openai';
            reply.header('Retry-After', String(blockedSec)).code(429).send(formatProtocolError(authErrProto, 'API Key 鉴权失败次数过多，请稍后再试', 'rate_limit_error'));
            return { ok: false, apiKey: null, keyLabel: null };
        }
        const got = extractGatewayKey(req);
        const envRequired = (process.env.GLOBAL_GATEWAY_KEY || '').trim();
        const settings = deps.globalSettingsRepo.get();
        const authErrProto = String(req.url || '').includes('/v1/messages') ? 'anthropic' : 'openai';
        if (got) {
            const matchedDbKey = deps.apiKeyRepo.findMatchingEnabledKey(got);
            if (matchedDbKey) {
                if (!enforceKeyStanding(matchedDbKey, req, reply)) {
                    return { ok: false, apiKey: null, keyLabel: null };
                }
                return { ok: true, apiKey: matchedDbKey, keyLabel: matchedDbKey.name };
            }
            if (envRequired && timingSafeEqualStr(got, envRequired)) {
                return { ok: true, apiKey: null, keyLabel: 'GLOBAL_GATEWAY_KEY' };
            }
            const disabledKey = findMatchingDisabledDbKey(got);
            if (disabledKey) {
                recordGatewayAuthFail(req);
                reply.code(401).send(formatProtocolError(authErrProto, `API Key (${disabledKey.name}) 已被停用`, 'authentication_error'));
                return { ok: false, apiKey: null, keyLabel: null };
            }
        }
        const strictRequired = Boolean(envRequired) ||
            settings.requireApiKey ||
            (Boolean(getAdminPassword()) && process.env.ALLOW_PUBLIC_GATEWAY !== 'true');
        if (strictRequired) {
            recordGatewayAuthFail(req);
            reply.code(401).send(formatProtocolError(authErrProto, '全局网关 API Key 无效或未提供，请在「系统设置 → 全局 API Keys」中创建/复制密钥', 'authentication_error'));
            return { ok: false, apiKey: null, keyLabel: null };
        }
        return { ok: true, apiKey: null, keyLabel: null };
    };
    const enforceChannelKey = (channelId, req, reply) => {
        const blockedSec = checkGatewayAuthRateLimit(req);
        if (blockedSec > 0) {
            const authErrProto = String(req.url || '').includes('/v1/messages') ? 'anthropic' : 'openai';
            reply.header('Retry-After', String(blockedSec)).code(429).send(formatProtocolError(authErrProto, 'API Key 鉴权失败次数过多，请稍后再试', 'rate_limit_error'));
            return { ok: false, apiKey: null, keyLabel: null };
        }
        const got = extractGatewayKey(req);
        const authErrProto = String(req.url || '').includes('/v1/messages') ? 'anthropic' : 'openai';
        if (got) {
            const matchedDbKey = deps.apiKeyRepo.findMatchingEnabledKey(got);
            if (matchedDbKey) {
                if (!enforceKeyStanding(matchedDbKey, req, reply)) {
                    return { ok: false, apiKey: null, keyLabel: null };
                }
                return { ok: true, apiKey: matchedDbKey, keyLabel: matchedDbKey.name };
            }
            const disabledKey = findMatchingDisabledDbKey(got);
            if (disabledKey) {
                recordGatewayAuthFail(req);
                reply.code(401).send(formatProtocolError(authErrProto, `API Key (${disabledKey.name}) 已被停用`, 'authentication_error'));
                return { ok: false, apiKey: null, keyLabel: null };
            }
        }
        const envRequired = (process.env.GLOBAL_GATEWAY_KEY || '').trim();
        const requireAuth = Boolean(envRequired) ||
            process.env.REQUIRE_CHANNEL_API_KEY === 'true' ||
            deps.globalSettingsRepo.get().requireApiKey ||
            (Boolean(getAdminPassword()) && process.env.ALLOW_PUBLIC_GATEWAY !== 'true');
        if (!requireAuth)
            return { ok: true, apiKey: null, keyLabel: null };
        if (envRequired && got && timingSafeEqualStr(got, envRequired)) {
            return { ok: true, apiKey: null, keyLabel: 'GLOBAL_GATEWAY_KEY' };
        }
        const cfg = deps.configRepo.getOrCreate(channelId);
        if (!got || !timingSafeEqualStr(got, cfg.apiKey)) {
            recordGatewayAuthFail(req);
            reply.code(401).send(formatProtocolError(authErrProto, 'API Key 无效', 'authentication_error'));
            return { ok: false, apiKey: null, keyLabel: null };
        }
        return { ok: true, apiKey: null, keyLabel: `channel:${channelId}` };
    };
    const hasEnabledCustomApiMatch = (modelName, requireDeclaration = false) => {
        const reg = deps.modelRepo.findAnyByModelOrAlias('custom-api', modelName);
        if (reg && !reg.enabled)
            return false;
        return deps.accountRepo
            .listByChannel('custom-api')
            .some((a) => a.enabled && (!requireDeclaration || hasCustomApiModelRules(a)) && Boolean(matchCustomApiAccountModel(a, modelName)));
    };
    const buildFallbackTargetsForModel = (requestedModel) => {
        const targets = [];
        let prio = 1;
        for (const cid of CHANNEL_IDS) {
            const m = deps.modelRepo.findAnyByModelOrAlias(cid, requestedModel);
            if (m && m.enabled) {
                targets.push({ channelId: cid, upstreamModel: m.upstreamId, priority: prio++, enabled: true });
            }
        }
        if (!targets.some((t) => t.channelId === 'custom-api') && hasEnabledCustomApiMatch(requestedModel, true)) {
            targets.push({ channelId: 'custom-api', upstreamModel: requestedModel, priority: prio++, enabled: true });
        }
        return targets;
    };
    async function dispatchRequest(params) {
        // Hold once across all retries and the full lifetime of a stream.
        const budget = {};
        try {
            return await dispatchWithBudget(params, budget);
        } finally {
            budget.hold?.release?.();
        }
    }
    async function dispatchWithBudget(params, budget) {
        const { req, reply, routeSource, forcedChannelId: rawForcedChannelId, pinnedAccountId: rawPinnedAccountId, ignoreModelGate, isTest, protocol, auth, compactionEndpointMode = false, upstreamSubpath = '', resourceKind = '', resourceId = '', httpMethod = '', } = params;
        const incomingBody = req.body && typeof req.body === 'object' ? req.body : {};
        let rawBody = incomingBody;
        if (compactionEndpointMode && protocol === 'responses') {
            if (hasResponsesCompactionTrigger(incomingBody)) {
                rawBody = { ...incomingBody, stream: false };
            }
            else {
                const baseInput = Array.isArray(incomingBody.input)
                    ? [...incomingBody.input]
                    : typeof incomingBody.input === 'string' && incomingBody.input.trim()
                        ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: incomingBody.input }] }]
                        : [];
                baseInput.push({ type: 'compaction_trigger' });
                rawBody = { ...incomingBody, input: baseInput, stream: false };
            }
        }
        let forcedChannelId = rawForcedChannelId;
        let pinnedAccountId = rawPinnedAccountId;
        let preferredKeyIndex = undefined;
        const apiKey = auth?.apiKey ?? null;
        const allowedChannels = apiKey && apiKey.allowedChannels.length > 0 ? new Set(apiKey.allowedChannels) : undefined;
        if (resourceKind && resourceId && !pinnedAccountId) {
            const aff = lookupResourceAffinity(resourceKind, resourceId);
            if (aff && (!forcedChannelId || forcedChannelId === aff.channelId) && (!allowedChannels || allowedChannels.has(aff.channelId))) {
                const affAcc = deps.accountRepo.getById(aff.channelId, aff.accountId);
                if (affAcc?.enabled) {
                    forcedChannelId = aff.channelId;
                    pinnedAccountId = aff.accountId;
                    preferredKeyIndex = aff.keyIndex;
                }
            }
        }
        const queryModel = typeof req.query?.model === 'string' ? req.query.model.trim() : '';
        const headerModel = typeof req.headers['x-cph-model'] === 'string' ? req.headers['x-cph-model'].trim() : '';
        let requestedModel = String(rawBody.model || queryModel || headerModel || DEFAULT_MODEL_BY_PROTOCOL[protocol] || '').trim();
        const isResourceOptionalModel = RESOURCE_OPTIONAL_MODEL_PROTOCOLS.has(protocol);
        if (!requestedModel) {
            if (isResourceOptionalModel) {
                if (!forcedChannelId) {
                    forcedChannelId = isMuseAiVideoId(resourceId)
                        ? 'muse-ai'
                        : (String(resourceId || '').startsWith('jm_') ? 'jimeng' : 'custom-api');
                }
            }
            else {
                reply.code(400).send(formatProtocolError(protocol, '请求体缺少 model 字段', 'invalid_request_error'));
                return;
            }
        }
        const statModelLabel = requestedModel || protocol;
        const isImageReq = protocol === 'images' || protocol === 'images-edits' || protocol === 'images-variations';
        const isVideoReq = protocol === 'videos' || protocol === 'videos-generations';
        const isBillableVideoCreate = isVideoReq && (!httpMethod || String(httpMethod).toUpperCase() === 'POST') && !upstreamSubpath;
        const isNonChatReq = NON_CHAT_PROTOCOLS.has(protocol);
        const isResponsesCompactionV2 = protocol === 'responses' && (compactionEndpointMode || hasResponsesCompactionTrigger(rawBody));
        const customToolNames = protocol === 'responses' ? extractResponsesCustomToolNames(rawBody) : null;
        const anthropicCompactionCfg = protocol === 'anthropic' ? extractAnthropicCompactionConfig(rawBody) : null;
        const hasAnthropicContextEdits = protocol === 'anthropic' && Array.isArray(rawBody.context_management?.edits) && rawBody.context_management.edits.length > 0;
        let canonicalBody = isNonChatReq
            ? rawBody
            : normalizeInboundToCanonicalChat(protocol, rawBody);
        // Optional virtual context suffix (e.g. Claude Code model[1m] / model[200k]) AND thinking suffix (e.g. model:high)
        // Only activates when the exact model string is NOT registered verbatim in routes or channel models.
        let lookupModel = requestedModel;
        let suffixReasoningEffort = '';
        let clientContextTag = '';
        if (!isNonChatReq) {
            const modelExists = (mStr) => forcedChannelId
                ? Boolean(deps.modelRepo.findAnyByModelOrAlias(forcedChannelId, mStr)) ||
                    (forcedChannelId === 'custom-api' && hasEnabledCustomApiMatch(mStr))
                : Boolean(deps.routerRepo.findByModelOrAlias(mStr)) ||
                    CHANNEL_IDS.some((cid) => Boolean(deps.modelRepo.findAnyByModelOrAlias(cid, mStr))) ||
                    hasEnabledCustomApiMatch(mStr);
            const exactModelExistsFn = () => (forcedChannelId
                ? Boolean(deps.modelRepo.findAnyByModelOrAlias(forcedChannelId, requestedModel))
                : Boolean(deps.routerRepo.findByModelOrAlias(requestedModel)) ||
                    CHANNEL_IDS.some((cid) => Boolean(deps.modelRepo.findAnyByModelOrAlias(cid, requestedModel))));
            const resolved = resolveVirtualModelSuffixes(requestedModel, exactModelExistsFn, modelExists);
            lookupModel = resolved.lookupModel;
            suffixReasoningEffort = resolved.suffixReasoningEffort;
            clientContextTag = resolved.clientContextTag;
        }
        const ctxEst = !isNonChatReq
            ? estimateInboundInputTokens(protocol, rawBody, canonicalBody)
            : { estInputTokens: 0, requestedMaxOutputTokens: 0 };
        // Enforce API Key model allowlist scope (supports wildcard globs like deepseek-*)
        if (apiKey && requestedModel && !matchesAllowedModelList(apiKey.allowedModels, requestedModel, (suffixReasoningEffort || clientContextTag) ? lookupModel : undefined)) {
            reply
                .code(403)
                .send(formatProtocolError(protocol, `当前 API Key (${apiKey.name}) 未授权调用模型 "${requestedModel}"`, 'permission_error'));
            return;
        }
        if (forcedChannelId && allowedChannels && !allowedChannels.has(forcedChannelId)) {
            reply
                .code(403)
                .send(formatProtocolError(protocol, `当前 API Key (${apiKey?.name}) 未授权访问专区 "${forcedChannelId}"`, 'permission_error'));
            return;
        }
        if (apiKey) {
            const rl = deps.apiKeyRepo.checkAndConsumeRateLimit(apiKey, Date.now(), true);
            if (!rl.ok) {
                if (rl.status === 429) reply.header('X-CPH-Limit-Source', rl.source || 'key-budget');
                if (rl.retryAfterSec) {
                    reply.header('Retry-After', String(rl.retryAfterSec));
                }
                reply
                    .code(rl.status || 429)
                    .send(formatProtocolError(protocol, rl.message, rl.type || 'rate_limit_error'));
                return;
            }
        }
        const findChannelModelRec = (cid, hint, includeDisabled = false) => {
            if (!hint)
                return null;
            return deps.modelRepo.findAnyByModelOrAlias(cid, hint) ||
                (cid !== 'custom-api' && deps.modelRepo.findNormalizedMatch?.(cid, hint, { includeDisabled })) ||
                null;
        };
        let forcedUpstreamModel = lookupModel;
        if (forcedChannelId) {
            const anyMatch = findChannelModelRec(forcedChannelId, lookupModel, true);
            if (anyMatch && !anyMatch.enabled && !ignoreModelGate) {
                reply
                    .code(404)
                    .send(formatProtocolError(protocol, `模型 "${requestedModel}" 在专区 [${forcedChannelId}] 中已被禁用`, 'not_found_error'));
                return;
            }
            if (anyMatch)
                forcedUpstreamModel = anyMatch.upstreamId;
        }
        const globalSettings = deps.globalSettingsRepo.get();
        const idleStallMs = Math.max(5000, Number(globalSettings.streamIdleStallMs ?? STREAM_IDLE_STALL_MS));
        const requestTimeoutMs = Math.max(5000, Number(globalSettings.requestTimeoutMs ?? 300_000));
        const streamHeaderTimeoutMs = Math.max(5000, Number(globalSettings.streamHeaderTimeoutMs ?? 300_000));
        const retryOn429 = globalSettings.retryOn429 !== false;
        const retryOn5xx = globalSettings.retryOn5xx !== false;
        const retryDelayMs = Math.max(0, Math.min(10_000, Number(globalSettings.retryDelayMs ?? 0)));
        const forcedCfg = forcedChannelId ? deps.configRepo.getOrCreate(forcedChannelId) : null;
        const matchedRoute = !forcedChannelId ? deps.routerRepo.findByModelOrAlias(lookupModel) : null;
        if (!forcedChannelId && !matchedRoute) {
            const disabledRoute = deps.routerRepo.findAnyByModelOrAlias?.(lookupModel);
            if (disabledRoute && !disabledRoute.enabled) {
                reply
                    .code(404)
                    .send(formatProtocolError(protocol, `全局路由 "${disabledRoute.unifiedModel}" 当前已停用，请在「全局路由」启用后再调用`, 'not_found_error'));
                return;
            }
        }
        const rawMaxRetries = pinnedAccountId
            ? 0
            : (forcedCfg?.maxRetries != null
                ? forcedCfg.maxRetries
                : matchedRoute?.maxRetries != null
                    ? matchedRoute.maxRetries
                    : globalSettings.maxRetries);
        const configuredRetries = params.analysisOnly ? 0 : Math.max(0, Math.min(15, Number(rawMaxRetries ?? 3)));
        const clientWantsStream = compactionEndpointMode ? false : Boolean(rawBody.stream);
        const incomingReqId = typeof req.headers['x-request-id'] === 'string'
            ? req.headers['x-request-id'].trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 48)
            : '';
        const cphRequestId = incomingReqId || `cph_${crypto.randomBytes(6).toString('hex')}`;
        reply.header('X-CPH-Request-Id', cphRequestId);
        const streamKeepaliveSec = Math.max(0, Math.min(120, Number(globalSettings.streamKeepaliveSec ?? 15)));
        const cacheEligible = !isNonChatReq && !isResponsesCompactionV2 && !anthropicCompactionCfg && !hasAnthropicContextEdits && Boolean(deps.responseCache?.isCacheable({
            protocol,
            isImageReq,
            isTest,
            clientWantsStream,
            rawBody,
            headers: req.headers,
            settings: globalSettings,
        }));
        const budgeted = apiKey && !isTest && (apiKey.maxTotalTokens || apiKey.tpmLimit);
        const cacheGeneration = deps.responseCache?.generation;
        const cacheKey = cacheEligible
            ? deps.responseCache.buildKey({
                protocol,
                model: lookupModel,
                requestedModel,
                suffixReasoningEffort: suffixReasoningEffort || undefined,
                upstreamHint: forcedChannelId ? `${forcedChannelId}:${forcedUpstreamModel}` : (matchedRoute?.unifiedModel || 'auto'),
                budgetScope: budgeted ? apiKey.id : undefined,
                allowedChannelsKey: allowedChannels ? Array.from(allowedChannels).sort().join(',') : '*',
                body: rawBody?.text && !canonicalBody?.text ? { ...canonicalBody, text: rawBody.text } : canonicalBody,
            })
            : null;
        if (cacheKey) {
            const cachedHit = deps.responseCache.get(cacheKey);
            if (cachedHit) {
                const hitPayload = cachedHit.payload && typeof cachedHit.payload === 'object' && !Array.isArray(cachedHit.payload)
                    ? { ...cachedHit.payload, model: requestedModel }
                    : cachedHit.payload;
                safeRecordRequest({
                    channelId: cachedHit.channelId || forcedChannelId || 'custom-api',
                    accountId: 'gateway-cache',
                    proxyId: null,
                    proxyLabel: 'response-cache',
                    model: requestedModel,
                    upstreamModel: cachedHit.upstreamModel || lookupModel,
                    routeSource,
                    statusCode: 200,
                    inputTokens: Number(cachedHit.usage?.input || 0),
                    outputTokens: Number(cachedHit.usage?.output || 0),
                    cachedTokens: Number(cachedHit.usage?.input || 0),
                    latencyMs: 1,
                    ttftMs: 1,
                    outputTps: null,
                    apiKeyId: apiKey?.id ?? null,
                    apiKeyName: auth?.keyLabel ?? null,
                    isTest: false,
                    stickyHit: true,
                    attemptsCount: 1,
                    creditMultiplier: 0,
                    creditsCost: 0,
                    trace: [{ attempt: 1, channelId: cachedHit.channelId || 'cache', accountId: 'gateway-cache', accountName: '响应缓存命中', proxyLabel: 'cache', statusCode: 200, latencyMs: 1, stickyHit: true }],
                    disguiseReport: `[Gateway Response Cache HIT · TTL ${globalSettings.responseCacheTtlSec}s] [req:${cphRequestId}]`,
                    errorMsg: null,
                    debugReqJson: null,
                    debugResJson: null,
                }, null);
                reply
                    .code(200)
                    .header('X-CPH-Request-Id', cphRequestId)
                    .header('X-CPH-Cache', 'HIT')
                    .header('X-CPH-Channel', cachedHit.channelId || forcedChannelId || 'cache')
                    .header('X-CPH-Account', encodeURIComponent('response-cache'))
                    .header('X-CPH-Upstream-Model', encodeURIComponent(cachedHit.upstreamModel || lookupModel))
                    .header('Access-Control-Expose-Headers', 'X-CPH-Request-Id,X-CPH-Channel,X-CPH-Account,X-CPH-Proxy,X-CPH-Upstream-Model,X-CPH-Sticky,X-CPH-Attempts,X-CPH-Reasoning,X-CPH-Cache')
                    .send(hitPayload);
                return;
            }
        }
        if (budgeted) {
            const count = Math.max(1, Math.ceil(Number(rawBody.n) || 1));
            const hold = budget.hold = deps.apiKeyRepo.reserveBudget(apiKey, ctxEst.estInputTokens,
                isNonChatReq ? 0 : ctxEst.requestedMaxOutputTokens, count);
            if (hold.blocked) {
                if (hold.held) reply.header('Retry-After', '1');
                reply.header('X-CPH-Limit-Source', 'key-budget').code(429).send(formatProtocolError(protocol,
                    hold.held ? '密钥剩余预算不足，部分额度正被在途请求占用' : '密钥剩余预算不足以容纳当前请求', 'quota_exceeded'));
                return;
            }
            if (!isNonChatReq) {
                ctxEst.requestedMaxOutputTokens = hold.output;
                const limitBody = (body, field) => {
                    const copy = { ...body };
                    for (const name of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) delete copy[name];
                    copy[field] = hold.output;
                    return copy;
                };
                const chatField = protocol === 'openai' && rawBody.max_completion_tokens != null ? 'max_completion_tokens' : 'max_tokens';
                rawBody = limitBody(rawBody, protocol === 'responses' ? 'max_output_tokens' : chatField);
                canonicalBody = limitBody(canonicalBody, chatField);
            }
        }
        const canStoreResponse = payload => {
            if (!cacheKey || deps.responseCache.generation !== cacheGeneration) return false;
            return !budgeted || !(payload?.choices?.some?.(c => c.finish_reason === 'length') ||
                payload?.stop_reason === 'max_tokens' || payload?.status === 'incomplete');
        };
        const sessionKey = extractSessionKey(req, rawBody);
        const excludedAccountIds = new Set();
        const concurrencyExcludedIds = new Set();
        const channelFailureCounts = new Map();
        const customKeyRetryCounts = new Map();
        let concurrencyBackoffRounds = 0;
        const refreshedAccountIds = new Set();
        const attemptsTrace = [];
        const autoFallbackTargets = !forcedChannelId && !matchedRoute ? buildFallbackTargetsForModel(lookupModel) : null;
        const routeTargets = !forcedChannelId ? (matchedRoute?.targets ?? autoFallbackTargets) : null;
        const enabledRouteTargets = routeTargets
            ? routeTargets.filter((t) => t.enabled && (!allowedChannels || allowedChannels.has(t.channelId)))
            : [];
        // A configured retry budget is a hard ceiling, independent of unrelated pool sizes.
        const maxAttempts = pinnedAccountId ? 1 : 1 + Math.floor(configuredRetries);
        const isModelOrEndpointError = (statusCode, errSnippet = '') => !isContextLengthError(statusCode, errSnippet) && (statusCode === 404 ||
            ([400, 403, 422].includes(statusCode) &&
                /非法模型|模型不存在|不支持该?模型|无权调用|无.*模型|param model unsupport|model[^"}\n]{0,40}(not.?found|not.?exist|unsupport|invalid|unknown)|invalid.?model|unknown.?model|does not exist|100004|forbidden.*model|not.*authorized.*model/i.test(String(errSnippet))));
        const isFatal4xxError = (statusCode, errKind, errSnippet = '') => errKind === 'fatal' &&
            statusCode >= 400 &&
            statusCode < 500 &&
            statusCode !== 401 &&
            statusCode !== 408 &&
            statusCode !== 429 &&
            classifyQuarantineReason({ statusCode, errKind, message: errSnippet }) !== 'risk_blocked';
        const isAccountSelectableForFailover = (channelId, upstreamModel, acc, now) =>
            acc?.channelId === channelId && deps.router.isAvailableForModel(acc, upstreamModel, now, excludedAccountIds);
        const isSameFailedRouteTarget = (t, failedLease) => {
            if (t.upstreamModel === failedLease.upstreamModel || (failedLease.routeTargetModel && t.upstreamModel === failedLease.routeTargetModel))
                return true;
            const tCanon = deps.router?.canonicalModel?.(t.channelId, t.upstreamModel) || t.upstreamModel;
            const fCanon = deps.router?.canonicalModel?.(failedLease.channelId, failedLease.upstreamModel) || failedLease.upstreamModel;
            return tCanon === fCanon;
        };
        const shouldExcludeChannelOnFatal4xx = (failedLease, statusCode, errKind) => {
            if (!failedLease || failedLease.channelId === 'custom-api')
                return false;
            if (!isFatal4xxError(statusCode, errKind))
                return false;
            const hasAltUpstreamModel = !forcedChannelId &&
                Boolean(routeTargets?.some((t) => t.enabled &&
                    t.channelId === failedLease.channelId &&
                    !isSameFailedRouteTarget(t, failedLease) &&
                    (!allowedChannels || allowedChannels.has(t.channelId))));
            return !hasAltUpstreamModel;
        };
        const excludeChannelIfScopedFatal = (failedLease, statusCode, errKind, errSnippet = '') => {
            if (failedLease && isContextLengthError(statusCode, errSnippet)) {
                deps.router?.recordContextOverflow?.(failedLease.channelId, failedLease.upstreamModel, ctxEst.estInputTokens, errSnippet, failedLease.account?.id || '');
                if (failedLease.channelId === 'custom-api') {
                    if (failedLease.account?.id) excludedAccountIds.add(failedLease.account.id);
                } else {
                    for (const chAcc of deps.accountRepo.listByChannel(failedLease.channelId)) {
                        excludedAccountIds.add(chAcc.id);
                    }
                }
                return;
            }
            if (!shouldExcludeChannelOnFatal4xx(failedLease, statusCode, errKind))
                return;
            for (const chAcc of deps.accountRepo.listByChannel(failedLease.channelId)) {
                excludedAccountIds.add(chAcc.id);
            }
        };
        const hasUntriedFallbackChannel = (currentChannelId) => {
            if (forcedChannelId || enabledRouteTargets.length <= 1)
                return false;
            const now = Date.now();
            return enabledRouteTargets.some((t) => {
                if (t.channelId === currentChannelId)
                    return false;
                if (deps.router?.isTargetModelEnabled && !deps.router.isTargetModelEnabled(t.channelId, t.upstreamModel))
                    return false;
                return deps.accountRepo
                    .listByChannel(t.channelId)
                    .some((a) => (!t.accountId || a.id === t.accountId) &&
                    isAccountSelectableForFailover(t.channelId, t.upstreamModel, a, now));
            });
        };
        const maybeCascadeFailingChannel = (failedLease, statusCode, errKind) => {
            if (!failedLease || forcedChannelId || enabledRouteTargets.length <= 1)
                return;
            const cid = failedLease.channelId;
            const count = (channelFailureCounts.get(cid) ?? 0) + 1;
            channelFailureCounts.set(cid, count);
            const threshold = (statusCode === 402 || errKind === 'quota_limited' || statusCode === 403) ? 2 : 3;
            if (count >= threshold && hasUntriedFallbackChannel(cid)) {
                for (const chAcc of deps.accountRepo.listByChannel(cid)) {
                    excludedAccountIds.add(chAcc.id);
                    if (errKind === 'concurrency_limited') {
                        concurrencyExcludedIds.add(chAcc.id);
                    }
                }
            }
        };
        const shouldRotateCustomKeyInPlace = (failedLease, prepObj, statusCode, errKind, errSnippet, isProxyErr = false, errPayload = undefined, errHeaders = undefined) => {
            if (!failedLease || failedLease.channelId !== 'custom-api' || !prepObj || Number(prepObj.totalKeys || 1) <= 1)
                return false;
            const eligibleErr = isProxyErr ||
                errKind === 'quota_limited' ||
                errKind === 'concurrency_limited' ||
                errKind === 'token_expired' ||
                errKind === 'transient';
            if (!eligibleErr)
                return false;
            const keyCoolMs = isProxyErr
                ? 90_000
                : resolveUpstreamCooldownMs(deps.registry?.['custom-api'], statusCode, errPayload ?? errSnippet, errHeaders, errKind, globalSettings);
            markCustomApiKeyFailed(failedLease.account, prepObj.selectedKey ?? prepObj.selectedKeyIndex, keyCoolMs, errSnippet, statusCode, failedLease.upstreamModel);
            if (countHealthyCustomApiKeys(failedLease.account, failedLease.upstreamModel) <= 0)
                return false;
            if (!isProxyErr && hasUntriedFallbackChannel('custom-api')) {
                if (isCustomApiPoolSaturationError(statusCode, errSnippet)) {
                    return false;
                }
                if (statusCode === 429 || statusCode === 529) {
                    const prevRetries = customKeyRetryCounts.get(failedLease.account.id) ?? 0;
                    if (prevRetries >= 1) {
                        return false;
                    }
                    customKeyRetryCounts.set(failedLease.account.id, prevRetries + 1);
                }
            }
            return true;
        };
        const hasRouteFailoverCandidate = (failedLease, statusCode, errKind) => {
            if (!failedLease || !isFatal4xxError(statusCode, errKind))
                return false;
            const now = Date.now();
            if (forcedChannelId) {
                if (forcedChannelId === 'custom-api' && !pinnedAccountId) {
                    return deps.accountRepo
                        .listByChannel('custom-api')
                        .some((a) => a.id !== failedLease.account.id &&
                        isAccountSelectableForFailover('custom-api', failedLease.upstreamModel, a, now));
                }
                return false;
            }
            if (!routeTargets || routeTargets.length === 0)
                return false;
            return routeTargets.some((t) => {
                if (!t.enabled)
                    return false;
                if (allowedChannels && !allowedChannels.has(t.channelId))
                    return false;
                if (deps.router?.isTargetModelEnabled && !deps.router.isTargetModelEnabled(t.channelId, t.upstreamModel))
                    return false;
                if (t.channelId === failedLease.channelId) {
                    if (t.channelId === 'custom-api') {
                        return deps.accountRepo
                            .listByChannel('custom-api')
                            .some((a) => (!t.accountId || a.id === t.accountId) &&
                            a.id !== failedLease.account.id &&
                            isAccountSelectableForFailover('custom-api', t.upstreamModel, a, now));
                    }
                    if (isSameFailedRouteTarget(t, failedLease))
                        return false;
                }
                return deps.accountRepo
                    .listByChannel(t.channelId)
                    .some((a) => (!t.accountId || a.id === t.accountId) &&
                    isAccountSelectableForFailover(t.channelId, t.upstreamModel, a, now));
            });
        };
        const buildFailureReleaseOutcome = (podRef, statusCode, errKind, errPayload, headers, errSnippet, isProxyErr = false) => {
            if (isTest)
                return { cancelled: true };
            if (!isProxyErr && isContextLengthError(statusCode, errSnippet)) {
                return { cancelled: true, breakSticky: true };
            }
            if (!isProxyErr && errKind === 'content_blocked') {
                return { cancelled: true, breakSticky: true };
            }
            const quarantineCat = !isProxyErr
                ? classifyQuarantineReason({ statusCode, errKind, message: errSnippet, isProxyErr })
                : null;
            if (quarantineCat === 'risk_blocked') {
                return {
                    failed: true,
                    is429: false,
                    rateLimited: true,
                    transientConcurrency: false,
                    accountWide: true,
                    authFailure: false,
                    statusCode,
                    errKind: 'risk_blocked',
                    isProxyErr: false,
                    cooldownMs: 12 * 3600_000,
                    reason: String(errSnippet || '').slice(0, 140),
                    breakSticky: true,
                };
            }
            if (!isProxyErr && isFatal4xxError(statusCode, errKind, errSnippet) && !isModelOrEndpointError(statusCode, errSnippet)) {
                return { cancelled: true, breakSticky: true };
            }
            const isConc = errKind === 'concurrency_limited';
            return {
                failed: true,
                is429: !isConc && (statusCode === 429 || errKind === 'quota_limited'),
                rateLimited: !isConc && (statusCode === 429 ||
                    errKind === 'quota_limited' ||
                    errKind === 'token_expired' ||
                    isProxyErr),
                transientConcurrency: isConc,
                retryAfterMs: parseRetryAfterMs(headers),
                accountWide: errKind === 'token_expired' || isProxyErr,
                authFailure: !isProxyErr && errKind === 'token_expired',
                statusCode,
                errKind,
                isProxyErr,
                cooldownMs: errKind === 'fatal' && isModelOrEndpointError(statusCode, errSnippet)
                    ? (podRef?.meta?.id === 'custom-api' ? 15_000 : 15 * 60_000)
                    : resolveUpstreamCooldownMs(podRef, statusCode, errPayload, headers, errKind, globalSettings),
                reason: errSnippet.slice(0, 120),
                breakSticky: true,
            };
        };
        const shouldRetryError = (statusCode, errKind, attempt, failedLease, _errSnippet = '', hasHealthyMultiKey = false) => {
            if (attempt + 1 >= maxAttempts)
                return false;
            if (statusCode === 429 || errKind === 'quota_limited' || errKind === 'concurrency_limited')
                return retryOn429;
            if (statusCode >= 500 || statusCode === 408 || errKind === 'upstream_error' || errKind === 'transient')
                return retryOn5xx;
            if (hasHealthyMultiKey)
                return true;
            if (hasRouteFailoverCandidate(failedLease, statusCode, errKind))
                return true;
            if (errKind === 'fatal' || ((statusCode === 400 || statusCode === 404 || statusCode === 413 || statusCode === 414 || statusCode === 422) && errKind !== 'quota_limited' && errKind !== 'concurrency_limited' && errKind !== 'token_expired'))
                return false;
            return true;
        };
        const waitInterruptible = async (ms) => {
            if (ms > 0 && !isClientGone()) {
                await new Promise((resolve) => {
                    const done = () => {
                        clearTimeout(t);
                        req.raw.off('aborted', done);
                        reply.raw.off('close', done);
                        resolve();
                    };
                    const t = setTimeout(done, ms);
                    req.raw.once('aborted', done);
                    reply.raw.once('close', done);
                });
            }
        };
        let pendingRetryDelay = 0;
        const scheduleRetry = (errKind) => {
            const delay = retryDelayMs > 0
                ? retryDelayMs
                : (errKind === 'concurrency_limited' ? 150 + Math.floor(Math.random() * 200) : 0);
            pendingRetryDelay = delay;
        };
        const resolveCreditMultiplier = (l) => {
            const mRec = findChannelModelRec(l.channelId, l.upstreamModel, true) ||
                findChannelModelRec(l.channelId, requestedModel, true);
            return parseCreditMultiplier(mRec?.capabilities?.credits ?? mRec?.capabilities?.creditRatio);
        };
        const isClientGone = () => reply.raw.destroyed ||
            reply.raw.writableEnded ||
            Boolean(reply.raw.socket?.destroyed) ||
            req.raw.aborted ||
            (!req.raw.complete && req.raw.destroyed);
        let retryDeadline = 0;
        const rememberRetry = (status, headers) => {
            const delay = status === 429 ? parseRetryAfterMs(headers) : null;
            retryDeadline = delay ? Date.now() + delay : 0;
        };
        const upstreamRetrySec = () => retryDeadline ? Math.max(1, Math.ceil((retryDeadline - Date.now()) / 1000)) : 5;
        let lastErrorStatus = 502;
        let lastErrorBody = formatProtocolError(protocol, '无可用上游账号');
        let pendingFailureRecord = null;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            // Backoff only after the previous lease, key slot and listeners were released in finally.
            if (pendingRetryDelay) {
                await waitInterruptible(pendingRetryDelay);
                pendingRetryDelay = 0;
            }
            if (isClientGone()) {
                if (pendingFailureRecord) {
                    safeRecordRequest(pendingFailureRecord, apiKey);
                    pendingFailureRecord = null;
                }
                return;
            }
            const queuedAt = Date.now();
            const queueAbort = new AbortController();
            const onQueueClientAbort = () => queueAbort.abort();
            req.raw.once('aborted', onQueueClientAbort);
            reply.raw.once('close', onQueueClientAbort);
            let lease;
            try {
                if (forcedChannelId && pinnedAccountId) {
                    lease = deps.router.acquirePinnedLease(forcedChannelId, forcedUpstreamModel, pinnedAccountId);
                }
                else if (forcedChannelId) {
                    const cfg = forcedCfg || deps.configRepo.getOrCreate(forcedChannelId);
                    lease = await deps.router.acquireChannelLease(forcedChannelId, forcedUpstreamModel, {
                        strategy: cfg.loadBalanceStrategy,
                        stickyTtlSec: globalSettings.stickyEnabled === false ? 0 : Number(cfg.sessionAffinityTtlSec ?? globalSettings.defaultStickyTtlSec),
                        queueTimeoutMs: globalSettings.defaultQueueTimeoutMs,
                        sessionKey,
                        apiKeyId: apiKey?.id ?? null,
                        messages: Array.isArray(canonicalBody.messages) ? canonicalBody.messages : undefined,
                        system: rawBody.system,
                        excludeAccountIds: excludedAccountIds,
                        queueTimeoutMsOverride: concurrencyBackoffRounds > 0 ? 3500 : (attempt > 0 ? 0 : undefined),
                        signal: queueAbort.signal,
                    });
                }
                else {
                    const fallbackTargets = autoFallbackTargets;
                    lease = await deps.router.acquireRouteLease(lookupModel, {
                        sessionKey,
                        apiKeyId: apiKey?.id ?? null,
                        messages: Array.isArray(canonicalBody.messages) ? canonicalBody.messages : undefined,
                        system: rawBody.system,
                        excludeAccountIds: excludedAccountIds,
                        allowedChannels,
                        fallbackTargets,
                        estimatedInputTokens: ctxEst.estInputTokens,
                        requestedMaxOutputTokens: ctxEst.requestedMaxOutputTokens,
                        fallbackDefaults: {
                            strategy: globalSettings.defaultStrategy,
                            stickyTtlSec: globalSettings.stickyEnabled === false ? 0 : globalSettings.defaultStickyTtlSec,
                            queueTimeoutMs: globalSettings.defaultQueueTimeoutMs,
                        },
                        queueTimeoutMsOverride: concurrencyBackoffRounds > 0 ? 3500 : (attempt > 0 ? 0 : undefined),
                        signal: queueAbort.signal,
                    });
                }
            }
            catch (err) {
                if (err instanceof NoAvailableAccountError) {
                    if (err.statusCode === 499 || isClientGone())
                        return;
                    if (attempt > 0 &&
                        concurrencyExcludedIds.size > 0 &&
                        concurrencyBackoffRounds < 2 &&
                        retryOn429 &&
                        !isClientGone()) {
                        concurrencyBackoffRounds++;
                        for (const id of concurrencyExcludedIds) {
                            excludedAccountIds.delete(id);
                        }
                        concurrencyExcludedIds.clear();
                        const backoffMs = (concurrencyBackoffRounds === 1 ? 2_600 : 4_200) + Math.floor(Math.random() * 600);
                        await waitInterruptible(backoffMs);
                        if (isClientGone())
                            return;
                        attempt--;
                        continue;
                    }
                    reply.header('X-CPH-Queue-Ms', String(Math.max(0, Date.now() - queuedAt)));
                    const replyStatus = attempt > 0 ? lastErrorStatus : err.statusCode;
                    const errType = replyStatus === 404
                        ? 'not_found_error'
                        : replyStatus === 403
                            ? 'permission_error'
                            : 'rate_limit_or_unavailable';
                    const replyBody = attempt > 0
                        ? lastErrorBody
                        : formatProtocolError(protocol, err.message, errType);
                    if (attempt > 0 && pendingFailureRecord) {
                        safeRecordRequest(pendingFailureRecord, apiKey);
                        pendingFailureRecord = null;
                    }
                    else if (attempt === 0 && (replyStatus === 429 || replyStatus === 503)) {
                        const targetChannelId = forcedChannelId || err.primaryChannelId || 'global';
                        const targetUpstream = forcedChannelId ? forcedUpstreamModel : (err.primaryUpstreamModel || lookupModel);
                        // Skip serializing full inbound prompt body (debugReqJson) on local router-blocked 429/503
                        // so high-frequency concurrency-saturation bursts cannot bloat SQLite or stall the event loop.
                        safeRecordRequest({
                            channelId: targetChannelId,
                            accountId: 'router-blocked',
                            proxyId: null,
                            proxyLabel: 'gateway',
                            model: requestedModel,
                            upstreamModel: targetUpstream,
                            routeSource,
                            statusCode: replyStatus,
                            inputTokens: 0,
                            outputTokens: 0,
                            cachedTokens: 0,
                            latencyMs: Math.max(0, Date.now() - queuedAt),
                            ttftMs: null,
                            outputTps: null,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            trace: null,
                            disguiseReport: `[Router Rejected HTTP ${replyStatus}] ${err.limitSource}`,
                            errorMsg: err.message.slice(0, 300),
                            debugReqJson: null,
                            debugResJson: null,
                        }, apiKey);
                        if (err.retryAfterSec && replyStatus === 429) {
                            reply.header('Retry-After', String(err.retryAfterSec));
                        }
                    }
                    if (replyStatus === 429) {
                        reply.header('X-CPH-Limit-Source', attempt > 0 ? 'upstream' : err.limitSource);
                        if (!reply.getHeader('Retry-After')) reply.header('Retry-After', String(attempt > 0 ? upstreamRetrySec() : (err.retryAfterSec || 5)));
                    }
                    reply.code(replyStatus).send(replyBody);
                    return;
                }
                throw err;
            }
            finally {
                req.raw.off('aborted', onQueueClientAbort);
                reply.raw.off('close', onQueueClientAbort);
            }
            reply.header('X-CPH-Queue-Ms', String(Math.max(0, Date.now() - queuedAt)));
            const pod = deps.registry[lease.channelId];
            const proxy = lease.account.proxyMode === 'bound' && lease.account.proxyId
                ? deps.proxyRepo.getById(lease.account.proxyId)
                : null;
            let effectiveProxyId = lease.account.proxyId;
            let proxyLabel = proxy
                ? `${proxy.label} (${proxy.protocol})`
                : lease.account.proxyMode === 'bound'
                    ? 'missing-proxy'
                    : 'direct';
            const startMs = Date.now();
            let leaseTransferredToStream = false;
            let releaseOutcome;
            const abortController = new AbortController();
            let clientDisconnected = false;
            let adminAborted = false;
            let idleStalled = false;
            const onClientAborted = () => {
                clientDisconnected = true;
                abortController.abort();
            };
            const onReplyCloseEarly = () => {
                if (!reply.raw.writableEnded) {
                    clientDisconnected = true;
                    abortController.abort();
                }
            };
            req.raw.once('aborted', onClientAborted);
            reply.raw.once('close', onReplyCloseEarly);
            if (isClientGone()) {
                clientDisconnected = true;
                abortController.abort();
            }
            const detachPreStreamListeners = () => {
                req.raw.off('aborted', onClientAborted);
                reply.raw.off('close', onReplyCloseEarly);
            };
            const inFlightId = deps.router.registerInFlightRequest({
                leaseId: lease.leaseId,
                channelId: lease.channelId,
                accountId: lease.account.id,
                accountName: lease.account.name,
                proxyLabel,
                model: requestedModel,
                upstreamModel: lease.upstreamModel,
                routeSource,
                protocol,
                startedAt: startMs,
                abort: () => {
                    adminAborted = true;
                    abortController.abort();
                },
            });
            const captureMode = globalSettings.debugCaptureMode ?? 'all';
            const shouldCaptureDebug = (isErr) => captureMode === 'all' || (captureMode === 'errors-only' && isErr);
            const inboundSnapshot = buildRedactedInboundSnapshot(req, rawBody, protocol);
            const sanitized = !isNonChatReq && deps.promptSanitizer
                ? deps.promptSanitizer.sanitizeChatBody(canonicalBody, lease.channelId)
                : { body: canonicalBody, hitCount: 0 };
            const sanitizedRaw = !isNonChatReq && (protocol === 'anthropic' || protocol === 'responses') && deps.promptSanitizer?.sanitizeNativeBody
                ? deps.promptSanitizer.sanitizeNativeBody(rawBody, lease.channelId, protocol)
                : { body: rawBody, hitCount: 0 };
            let activeBodyOverride = null;
            const buildPrepared = async (degradedMode, overrides = null) => {
                const effOverrides = overrides || activeBodyOverride;
                const passthroughHeaders = {};
                for (const hk of [
                    'anthropic-beta',
                    'openai-beta',
                    'x-codex-beta-features',
                    'x-session-id',
                    'x-session-affinity',
                    'x-claude-code-session-id',
                    'x-codex-session-id',
                    'x-phanthy-session',
                    'x-request-id',
                    'x-zcode-trace-id',
                    'x-query-id',
                    'x-parent-session-id',
                    'x-opencode-session',
                    'x-opencode-session-id',
                    'x-opencode-project',
                    'x-opencode-request',
                    'x-autoclaw-session-id',
                    'x-autoclaw-agent-id',
                    'x-autoclaw-zcode-invocation-id',
                ]) {
                    const val = req.headers[hk];
                    if (typeof val === 'string' && val.trim())
                        passthroughHeaders[hk] = val.trim();
                }
                const modelRec = findChannelModelRec(lease.channelId, lease.upstreamModel, true) ||
                    findChannelModelRec(lease.channelId, lookupModel, true);
                let outboundBody = effOverrides?.body ?? sanitized.body;
                const outboundRawProto = effOverrides?.rawProtocol ?? protocol;
                const outboundRawBody = effOverrides?.rawBody ?? sanitizedRaw.body;
                const configuredEffort = typeof modelRec?.capabilities?.reasoningEffort === 'string'
                    ? modelRec.capabilities.reasoningEffort.trim().toLowerCase()
                    : '';
                const rawPolicy = typeof modelRec?.capabilities?.reasoningPolicy === 'string'
                    ? modelRec.capabilities.reasoningPolicy.trim().toLowerCase()
                    : 'default';
                const reasoningPolicy = rawPolicy === 'override' || rawPolicy === 'passthrough' ? rawPolicy : 'default';
                const clientReasoningDesc = describeClientReasoning(outboundBody);
                const clientSpecifiedReasoning = Boolean(clientReasoningDesc);
                let effectiveReasoning = isNonChatReq ? '' : 'upstream-default';
                let applyReasoningOverrideToRaw = false;
                if (!isNonChatReq && !effOverrides?.skipReasoningOverride) {
                    if (suffixReasoningEffort) {
                        const nextBody = { ...outboundBody, reasoning_effort: suffixReasoningEffort };
                        delete nextBody.reasoning;
                        delete nextBody.thinking;
                        outboundBody = nextBody;
                        effectiveReasoning = `suffix:${suffixReasoningEffort}`;
                        applyReasoningOverrideToRaw = true;
                    }
                    else if (reasoningPolicy === 'passthrough') {
                        effectiveReasoning = clientSpecifiedReasoning ? `client:${clientReasoningDesc}` : 'passthrough';
                    }
                    else if (reasoningPolicy === 'override' && configuredEffort) {
                        const nextBody = { ...outboundBody, reasoning_effort: configuredEffort };
                        delete nextBody.reasoning;
                        delete nextBody.thinking;
                        outboundBody = nextBody;
                        effectiveReasoning = `override:${configuredEffort}`;
                        applyReasoningOverrideToRaw = true;
                    }
                    else if (configuredEffort && !clientSpecifiedReasoning) {
                        outboundBody = { ...outboundBody, reasoning_effort: configuredEffort };
                        effectiveReasoning = `default:${configuredEffort}`;
                        applyReasoningOverrideToRaw = true;
                    }
                    else if (clientSpecifiedReasoning) {
                        effectiveReasoning = `client:${clientReasoningDesc}`;
                    }
                }
                const p = await pod.prepareChatRequest(lease.account, {
                    model: requestedModel,
                    upstreamModel: lease.upstreamModel,
                    body: outboundBody,
                    rawProtocol: outboundRawProto,
                    rawBody: outboundRawBody,
                    applyReasoningOverrideToRaw,
                    stream: clientWantsStream,
                    protocol,
                    httpMethod: httpMethod || req.method,
                    upstreamSubpath,
                    multipartParts: req._multipartParts,
                    ...(preferredKeyIndex != null ? { keyIndex: preferredKeyIndex } : {}),
                    degraded: degradedMode,
                    modelCapabilities: modelRec?.capabilities,
                    stickyKey: sessionKey,
                    stickyHit: lease.stickyHit,
                    isFailoverAttempt: attempt > 0,
                    clientHeaders: Object.keys(passthroughHeaders).length > 0 ? passthroughHeaders : undefined,
                });
                applyRuntimeProtocolOverrides(lease.channelId, p);
                // Keep routing/cooldown keys stable; report the model actually sent separately.
                if (lease.channelId === 'custom-api' || lease.channelId === 'raccoon') {
                    lease.outboundModel = p.resolvedModel || (typeof p.body?.model === 'string' ? p.body.model : '') || lease.upstreamModel;
                }
                // Some adapters raise the output limit when adding reasoning. Respect the reservation.
                if (budget.hold && !isNonChatReq && p.body && typeof p.body === 'object' && !Buffer.isBuffer(p.body)) {
                    for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
                        if (p.body[field] > budget.hold.output) p.body[field] = budget.hold.output;
                    }
                    if (p.body.thinking?.type === 'enabled' && p.body.thinking.budget_tokens >= p.body.max_tokens) {
                        p.body.thinking = p.body.max_tokens > 1024
                            ? { ...p.body.thinking, budget_tokens: p.body.max_tokens - 1 }
                            : { type: 'disabled' };
                    }
                }
                p.effectiveReasoning = effectiveReasoning;
                if (effectiveReasoning && effectiveReasoning !== 'upstream-default') {
                    p.disguiseReport = `${p.disguiseReport} [思考:${effectiveReasoning}]`;
                }
                const totalSanitizeHits = Math.max(sanitized.hitCount, sanitizedRaw.hitCount);
                if (totalSanitizeHits > 0) {
                    p.disguiseReport = `${p.disguiseReport} [脱敏命中 ${totalSanitizeHits} 处]`;
                }
                if (lease.contextRouting?.mode === 'overflow-long' && lease.contextRouting.skippedCount > 0) {
                    const estK = Math.round(lease.contextRouting.estimatedInputTokens / 1000);
                    const minSkipped = Math.min(...lease.contextRouting.skippedTargets.map((s) => Number(s.maxContextTokens || 0)).filter((n) => n > 0));
                    const capLabel = minSkipped ? `${Math.round(minSkipped / 1000)}K` : '短上下文';
                    p.disguiseReport = `${p.disguiseReport} [上下文 ~${estK}K · 自动跳过 ${capLabel}→长上下文]`;
                }
                if (clientContextTag) {
                    p.disguiseReport = `${p.disguiseReport} [后缀 ${clientContextTag}]`;
                }
                if (isResponsesCompactionV2) {
                    p.disguiseReport = `${p.disguiseReport} [${compactionEndpointMode ? 'Responses Compact' : 'Remote Compaction v2'}]`;
                }
                if (effOverrides?.extraReportTag) {
                    p.disguiseReport = `${p.disguiseReport} ${effOverrides.extraReportTag}`;
                }
                if (cphRequestId && !String(p.disguiseReport || '').includes('[req:')) {
                    p.disguiseReport = `${p.disguiseReport || ''} [req:${cphRequestId}]`.trim();
                }
                return p;
            };
            const tryRefreshToken = async () => {
                if (!pod.refreshCredentials || refreshedAccountIds.has(lease.account.id))
                    return false;
                refreshedAccountIds.add(lease.account.id);
                try {
                    const res = await deps.refreshMutex.runExclusive(lease.account.id, () =>
                        refreshCurrentAccount(deps, lease.channelId, lease.account, fresh => pod.refreshCredentials(fresh)));
                    const current = deps.accountRepo.getById(lease.channelId, lease.account.id);
                    if (!current?.enabled || !(res === true || res?.credentials)) return false;
                    lease.account.credentials = current.credentials;
                    return true;
                } catch (err) {
                    if (lease.channelId === 'workbuddy-cn') throw err;
                    return false;
                }
            };
            const exposeHeaders = (r, attemptsCount, effectiveReasoning = '') => {
                let base = r
                    .header('X-CPH-Request-Id', cphRequestId)
                    .header('X-CPH-Channel', lease.channelId)
                    .header('X-CPH-Account', encodeURIComponent(lease.account.name))
                    .header('X-CPH-Proxy', encodeURIComponent(proxyLabel))
                    .header('X-CPH-Upstream-Model', encodeURIComponent(lease.outboundModel || lease.upstreamModel))
                    .header('X-CPH-Sticky', lease.stickyHit ? 'hit' : 'miss')
                    .header('X-CPH-Attempts', String(attemptsCount))
                    .header('Access-Control-Expose-Headers', 'X-CPH-Request-Id,X-CPH-Channel,X-CPH-Account,X-CPH-Proxy,X-CPH-Upstream-Model,X-CPH-Sticky,X-CPH-Attempts,X-CPH-Reasoning,X-CPH-Cache,X-CPH-Context-Est,X-CPH-Context-Routed');
                if (ctxEst.estInputTokens > 0) {
                    base = base.header('X-CPH-Context-Est', String(ctxEst.estInputTokens));
                }
                if (lease.contextRouting?.mode) {
                    base = base.header('X-CPH-Context-Routed', lease.contextRouting.skippedCount > 0 ? `${lease.contextRouting.mode}:skip-${lease.contextRouting.skippedCount}` : lease.contextRouting.mode);
                }
                if (cacheKey) {
                    base = base.header('X-CPH-Cache', 'MISS');
                }
                return effectiveReasoning ? base.header('X-CPH-Reasoning', encodeURIComponent(effectiveReasoning)) : base;
            };
            let currentPrepared = null;
            let activeCustomKeySlot = null;
            let degradedAttempted = false;
            const syncCustomKeySlot = (p) => {
                if (activeCustomKeySlot) {
                    releaseCustomApiKeySlot(activeCustomKeySlot);
                    activeCustomKeySlot = null;
                }
                if (lease.channelId === 'custom-api' && p?.selectedKey) {
                    activeCustomKeySlot = acquireCustomApiKeySlot(lease.account.id, p.selectedKey);
                }
            };
            const classifyChatError = (status, body) => pod.classifyChatError
                ? pod.classifyChatError(status, body) : pod.classifyUpstreamError(status, body);
            const stopSessionRetry = (kind) => {
                releaseOutcome = { cancelled: true };
                const revoked = kind === 'session_revoked';
                if (revoked && !isTest) {
                    deps.quarantineManager?.recordLiveGatewayFailure?.(lease.channelId, lease.account, {
                        statusCode: 401,
                        errKind: 'session_revoked',
                        message: 'WorkBuddy 会话已吊销 (session_revoked)',
                    });
                }
                reply.code(revoked ? 401 : 403).send(formatProtocolError(protocol, revoked
                    ? 'WorkBuddy 国内版会话已失效，请通过官方登录重新授权。'
                    : 'WorkBuddy 国内版上游拒绝请求，未确认登录过期，已保留凭据。', 'permission_error', kind));
            };
            const sendChatPause = (ms, fromUpstreamRisk = false) => {
                releaseOutcome = { cancelled: true };
                if (fromUpstreamRisk && !isTest) {
                    deps.quarantineManager?.recordLiveGatewayFailure?.(lease.channelId, lease.account, {
                        statusCode: 403,
                        errKind: 'risk_blocked',
                        message: 'WorkBuddy 国内版触发风控/异常行为拦截 (risk_blocked)',
                    });
                }
                reply.header('Retry-After', String(Math.ceil(ms / 1000))).code(403).send(formatProtocolError(protocol,
                    'WorkBuddy 国内版检测到异常行为，已暂停该渠道的对话请求。请在官方客户端核实账号状态。',
                    'permission_error', 'risk_blocked'));
            };
            try {
                const pauseMs = pod.chatPauseMs?.();
                if (pauseMs > 0) return sendChatPause(pauseMs);
                if (typeof pod.ensureReadyForChat === 'function') {
                  try {
                    const runReady = () => refreshCurrentAccount(deps, lease.channelId, lease.account, async fresh => ({
                        credentials: await pod.ensureReadyForChat(fresh, { signal: abortController.signal }),
                    }));
                    if (deps.refreshMutex) await deps.refreshMutex.runExclusive(lease.account.id, runReady);
                    else await runReady();
                  } catch {
                    // Best effort pre-chat bootstrap
                  }
                  const current = deps.accountRepo.getById(lease.channelId, lease.account.id);
                  if (!current || (!current.enabled && !isTest)) {
                      releaseOutcome = { cancelled: true, breakSticky: true };
                      reply.code(503).send(formatProtocolError(protocol, '账号在准备请求时已停用或删除'));
                      return;
                  }
                  lease.account.credentials = current.credentials;
                }
                let prepared = await buildPrepared(false);
                currentPrepared = prepared;
                const getEffTransportAccount = (p) => (p && p.transportAccount) || lease.account;
                const syncEffectiveProxyInfo = (p) => {
                    const ta = getEffTransportAccount(p);
                    if (ta !== lease.account) {
                        effectiveProxyId = ta.proxyId ?? null;
                        const kPx = ta.proxyMode === 'bound' && ta.proxyId ? deps.proxyRepo.getById(ta.proxyId) : null;
                        proxyLabel = kPx
                            ? `${kPx.label} (${kPx.protocol})`
                            : ta.proxyMode === 'bound'
                                ? 'missing-proxy'
                                : 'direct';
                    }
                };
                const streamPrepared = (p) => {
                    const proto = p.upstreamProtocol ?? 'openai-chat';
                    const isGemini = proto === 'google-gemini' || proto === 'cloudcode-gemini';
                    const isDoubao = proto === 'doubao-native';
                    const isGeminiWeb = proto === 'gemini-web';
                    const preserveBody = isGemini || isDoubao || isGeminiWeb || typeof p.body === 'string' || Buffer.isBuffer(p.body);
                    const nextBody = preserveBody
                        ? (p.body && typeof p.body === 'object' && !Buffer.isBuffer(p.body) ? { ...p.body } : p.body)
                        : { ...p.body, stream: true };
                    if (proto === 'openai-chat' && !nextBody.stream_options) {
                        nextBody.stream_options = { include_usage: true };
                    }
                    const nextUrl = isGemini && /:generateContent(?:\?|$)/i.test(String(p.url || ''))
                        ? String(p.url).replace(/:generateContent(\?.*)?$/i, (_, qs) => {
                            if (!qs)
                                return ':streamGenerateContent?alt=sse';
                            return /[?&]alt=sse(?:&|$)/i.test(qs)
                                ? `:streamGenerateContent${qs}`
                                : `:streamGenerateContent${qs}&alt=sse`;
                        })
                        : p.url;
                    const next = {
                        ...p,
                        url: nextUrl,
                        headers: { ...p.headers, Accept: isGeminiWeb ? '*/*' : isDoubao ? 'text/event-stream, application/json' : 'text/event-stream' },
                        body: nextBody,
                    };
                    return typeof pod.signPreparedRequest === 'function'
                        ? pod.signPreparedRequest(lease.account, next)
                        : next;
                };
                const absorbUpstreamCookies = (headers) => {
                    if (!headers || typeof pod.absorbUpstreamResponse !== 'function') return;
                    try {
                        const nextCreds = pod.absorbUpstreamResponse(lease.account, headers);
                        if (!nextCreds) return;
                        lease.account.credentials = nextCreds;
                        const updated = deps.accountRepo.update(lease.channelId, lease.account.id, { credentials: nextCreds });
                        if (updated?.credentials && typeof updated.credentials === 'object')
                            lease.account.credentials = updated.credentials;
                    }
                    catch {
                        // best-effort cookie rotation persistence
                    }
                };
                const execStream = async (p) => {
                    const res = typeof pod.executeStream === 'function'
                        ? await pod.executeStream(getEffTransportAccount(p), p, {
                            transport: deps.transport,
                            headerTimeoutMs: streamHeaderTimeoutMs,
                            signal: abortController.signal,
                        })
                        : await deps.transport.requestStream(getEffTransportAccount(p), {
                            method: p.method,
                            url: p.url,
                            headers: p.headers,
                            body: p.body,
                            headerTimeoutMs: streamHeaderTimeoutMs,
                            signal: abortController.signal,
                        });
                    absorbUpstreamCookies(res?.headers);
                    return res;
                };
                // ── Anthropic context_management & compact_20260112 gateway orchestration ──
                let appliedAnthropicEdits = [];
                let anthropicCompactionMode = false;
                let prefixCompactionBlock = '';
                let compactionIterationUsage = null;
                const isOfficialAnthTarget = protocol === 'anthropic' &&
                    (prepared.upstreamProtocol ?? 'openai-chat') === 'anthropic-messages' &&
                    isOfficialAnthropicEndpoint(prepared.url);
                if (!isImageReq && protocol === 'anthropic' && !isOfficialAnthTarget) {
                    if (anthropicCompactionCfg && ctxEst.estInputTokens >= anthropicCompactionCfg.triggerTokens) {
                        const rawCmpChat = buildAnthropicCompactionChatBody(rawBody, anthropicCompactionCfg.instructions);
                        const sanitizedCmp = deps.promptSanitizer
                            ? deps.promptSanitizer.sanitizeChatBody(rawCmpChat, lease.channelId).body
                            : rawCmpChat;
                        if (anthropicCompactionCfg.pauseAfterCompaction) {
                            anthropicCompactionMode = true;
                            activeBodyOverride = {
                                body: sanitizedCmp,
                                rawProtocol: 'openai',
                                rawBody: sanitizedCmp,
                                skipReasoningOverride: true,
                                extraReportTag: '[Anthropic Auto-Compact · pause]',
                            };
                            prepared = await buildPrepared(false);
                            currentPrepared = prepared;
                        }
                        else {
                            const cmpPrepared = streamPrepared(await buildPrepared(false, {
                                body: sanitizedCmp,
                                rawProtocol: 'openai',
                                rawBody: sanitizedCmp,
                                skipReasoningOverride: true,
                                extraReportTag: '[Anthropic Auto-Compact · pre-pass]',
                            }));
                            currentPrepared = cmpPrepared;
                            syncEffectiveProxyInfo(cmpPrepared);
                            syncCustomKeySlot(cmpPrepared);
                            const cmpRes = await execStream(cmpPrepared);
                            if (cmpRes.status < 200 || cmpRes.status >= 300) {
                                let cmpParsedErr = null;
                                try { cmpParsedErr = JSON.parse(cmpRes.rawErrorText || '{}'); } catch { cmpParsedErr = cmpRes.rawErrorText || null; }
                                throw new UpstreamStreamError(String(cmpRes.rawErrorText || `HTTP ${cmpRes.status}`).slice(0, 300), cmpRes.status || 502, cmpParsedErr);
                            }
                            const cmpGuarded = withIdleStallGuard(cmpRes.stream, idleStallMs, () => {
                                idleStalled = true;
                                abortController.abort();
                            });
                            const cmpProto = cmpPrepared.upstreamProtocol ?? 'openai-chat';
                            const cmpStripHb = lease.channelId === 'workbuddy-cn' ||
                                lease.channelId === 'workbuddy-intl' ||
                                lease.channelId === 'autoclaw-cn' ||
                                lease.channelId === 'autoclaw-intl';
                            const cmpCanonicalEvents = parseUpstreamStreamToCanonical(cmpProto, cmpGuarded, {
                                filterLeadingNewlineHeartbeats: cmpStripHb,
                                ...(cmpPrepared.streamOptions || {}),
                            });
                            const gatedCmp = await openGatedCanonicalStream(cmpCanonicalEvents);
                            const cmpAgg = await aggregateCanonicalStreamToJson('openai', gatedCmp.stream, requestedModel, {
                                fallbackInputTokens: ctxEst.estInputTokens,
                            });
                            const summaryText = (cmpAgg.reconstructed?.text || cmpAgg.reconstructed?.reasoning || '').trim();
                            if (!summaryText) {
                                throw new UpstreamStreamError('上下文压缩上游未返回有效摘要内容', 502);
                            }
                            prefixCompactionBlock = summaryText;
                            compactionIterationUsage = cmpAgg.usage;
                            const postCompactRaw = buildAnthropicPostCompactionBody(rawBody, summaryText);
                            const postCanonicalRaw = normalizeInboundToCanonicalChat('anthropic', postCompactRaw);
                            const postSanitized = deps.promptSanitizer
                                ? deps.promptSanitizer.sanitizeChatBody(postCanonicalRaw, lease.channelId).body
                                : postCanonicalRaw;
                            const postSanitizedRaw = deps.promptSanitizer?.sanitizeNativeBody
                                ? deps.promptSanitizer.sanitizeNativeBody(postCompactRaw, lease.channelId, 'anthropic').body
                                : postCompactRaw;
                            activeBodyOverride = {
                                body: postSanitized,
                                rawProtocol: 'anthropic',
                                rawBody: postSanitizedRaw,
                                extraReportTag: '[Anthropic Auto-Compact · continue]',
                            };
                            prepared = await buildPrepared(false);
                            currentPrepared = prepared;
                        }
                    }
                    else if (hasAnthropicContextEdits) {
                        const cmRes = applyAnthropicContextManagementPreEdits(rawBody, {
                            estimatedInputTokens: ctxEst.estInputTokens,
                        });
                        if (cmRes.appliedEdits.length > 0) {
                            appliedAnthropicEdits = cmRes.appliedEdits;
                            const cmCanonicalRaw = normalizeInboundToCanonicalChat('anthropic', cmRes.body);
                            const cmSanitized = deps.promptSanitizer
                                ? deps.promptSanitizer.sanitizeChatBody(cmCanonicalRaw, lease.channelId).body
                                : cmCanonicalRaw;
                            const cmSanitizedRaw = deps.promptSanitizer?.sanitizeNativeBody
                                ? deps.promptSanitizer.sanitizeNativeBody(cmRes.body, lease.channelId, 'anthropic').body
                                : cmRes.body;
                            activeBodyOverride = {
                                body: cmSanitized,
                                rawProtocol: 'anthropic',
                                rawBody: cmSanitizedRaw,
                                extraReportTag: `[Anthropic Context-Edit ×${appliedAnthropicEdits.length}]`,
                            };
                            prepared = await buildPrepared(false);
                            currentPrepared = prepared;
                        }
                    }
                }
                syncEffectiveProxyInfo(prepared);
                syncCustomKeySlot(prepared);
                const effReqTimeoutMs = prepared.timeoutMsOverride || requestTimeoutMs;
                const upstreamProto = prepared.upstreamProtocol ?? 'openai-chat';
                // ── Path A-MuseAi: Meta Muse Web (muse.ai) Pure-Protocol Noise Chat / Image / Video ──
                if (lease.channelId === 'muse-ai') {
                    const persistMuseCreds = (updatedCreds) => {
                        try {
                            deps.accountRepo.update('muse-ai', lease.account.id, { credentials: updatedCreds });
                        } catch {}
                    };
                    if (upstreamProto === 'muse-ai-image') {
                        const imgRes = await executeMuseAiImage({
                            transport: deps.transport,
                            account: lease.account,
                            creds: prepared.museAiCreds,
                            model: prepared.museAiModel || lease.upstreamModel,
                            body: prepared.body,
                            multipartParts: prepared.multipartParts || [],
                            onCredentialsUpdated: persistMuseCreds,
                            signal: abortController.signal,
                        });
                        const latencyMs = Date.now() - startMs;
                        attemptsTrace.push({
                            attempt: attempt + 1,
                            routeModel: lease.routeTargetModel || lease.upstreamModel,
                            outboundModel: lease.outboundModel || lease.upstreamModel,
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            accountName: lease.account.name,
                            proxyLabel,
                            statusCode: imgRes.status,
                            latencyMs,
                            error: imgRes.status >= 400 ? JSON.stringify(imgRes.data).slice(0, 200) : null,
                            stickyHit: lease.stickyHit,
                        });
                        const imgRecord = {
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            proxyId: lease.account.proxyId,
                            proxyLabel,
                            model: requestedModel,
                            upstreamModel: lease.upstreamModel,
                            routeSource,
                            statusCode: imgRes.status,
                            inputTokens: 0,
                            outputTokens: 0,
                            cachedTokens: 0,
                            latencyMs,
                            ttftMs: latencyMs,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            stickyHit: lease.stickyHit,
                            attemptsCount: attemptsTrace.length,
                            trace: [...attemptsTrace],
                            disguiseReport: prepared.disguiseReport,
                            errorMsg: imgRes.status >= 400 ? JSON.stringify(imgRes.data).slice(0, 200) : null,
                            outputTps: null,
                            debugReqJson: shouldCaptureDebug(imgRes.status >= 400) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                            debugResJson: shouldCaptureDebug(imgRes.status >= 400) ? buildRedactedDebugRes(imgRes.status, imgRes.data) : null,
                        };
                        if (imgRes.status >= 200 && imgRes.status < 300) {
                            safeRecordRequest(imgRecord, apiKey);
                            if (lease.account.lastError) {
                                try { deps.accountRepo.update(lease.channelId, lease.account.id, { lastError: null }); } catch {}
                            }
                            exposeHeaders(reply.code(imgRes.status), attemptsTrace.length).send(imgRes.data);
                            return;
                        }
                        const imgErrSnippet = JSON.stringify(imgRes.data ?? '').slice(0, 300);
                        const imgErrKind = classifyChatError(imgRes.status, imgRes.data);
                        if (isFatal4xxError(imgRes.status, imgErrKind) &&
                            imgRes.status !== 403 &&
                            !(attempt + 1 < maxAttempts && hasRouteFailoverCandidate(lease, imgRes.status, imgErrKind))) {
                            safeRecordRequest(imgRecord, apiKey);
                            releaseOutcome = { cancelled: true, breakSticky: true };
                            exposeHeaders(reply.code(imgRes.status), attemptsTrace.length).send(imgRes.data);
                            return;
                        }
                        pendingFailureRecord = imgRecord;
                        excludeChannelIfScopedFatal(lease, imgRes.status, imgErrKind);
                        excludedAccountIds.add(lease.account.id);
                        rememberRetry(imgRes.status, imgRes.headers);
                        lastErrorStatus = imgRes.status;
                        lastErrorBody = imgRes.data;
                        releaseOutcome = buildFailureReleaseOutcome(pod, imgRes.status, imgErrKind, imgRes.data, imgRes.headers, imgErrSnippet);
                        if (!shouldRetryError(imgRes.status, imgErrKind, attempt, lease, imgErrSnippet))
                            break;
                        scheduleRetry(imgErrKind);
                        continue;
                    }
                    if (upstreamProto === 'muse-ai-video-create') {
                        const job = startMuseAiVideoJob({
                            transport: deps.transport,
                            account: lease.account,
                            creds: prepared.museAiCreds,
                            model: prepared.museAiModel || lease.upstreamModel,
                            body: prepared.body,
                            multipartParts: prepared.multipartParts || [],
                            onCredentialsUpdated: persistMuseCreds,
                        });
                        rememberResourceAffinity('videos', job.id, {
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            model: lease.upstreamModel,
                            seconds: job.seconds,
                            size: job.size,
                        });
                        const latencyMs = Date.now() - startMs;
                        attemptsTrace.push({
                            attempt: attempt + 1,
                            routeModel: lease.routeTargetModel || lease.upstreamModel,
                            outboundModel: lease.outboundModel || lease.upstreamModel,
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            accountName: lease.account.name,
                            proxyLabel,
                            statusCode: 200,
                            latencyMs,
                            stickyHit: lease.stickyHit,
                        });
                        safeRecordRequest({
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            proxyId: lease.account.proxyId,
                            proxyLabel,
                            model: requestedModel,
                            upstreamModel: lease.upstreamModel,
                            routeSource,
                            statusCode: 200,
                            inputTokens: 0,
                            outputTokens: 0,
                            cachedTokens: 0,
                            latencyMs,
                            ttftMs: latencyMs,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            stickyHit: lease.stickyHit,
                            attemptsCount: attemptsTrace.length,
                            trace: [...attemptsTrace],
                            disguiseReport: `${prepared.disguiseReport} [Async Video Job]`,
                            errorMsg: null,
                            outputTps: null,
                            debugReqJson: shouldCaptureDebug(false) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                            debugResJson: shouldCaptureDebug(false) ? buildRedactedDebugRes(200, job) : null,
                        }, apiKey);
                        exposeHeaders(reply.code(200), attemptsTrace.length).send(job);
                        return;
                    }
                    if (upstreamProto === 'muse-ai-video-poll') {
                        const vid = prepared.museAiMeta?.videoId || resourceId;
                        const job = getMuseAiVideoJob(vid);
                        if (!job) {
                            exposeHeaders(reply.code(404), attemptsTrace.length + 1).send(formatProtocolError(protocol, `未找到 Muse.ai 视频任务 ${vid} 或已过期`, 'not_found_error'));
                            return;
                        }
                        exposeHeaders(reply.code(200), attemptsTrace.length + 1).send(job);
                        return;
                    }
                    if (upstreamProto === 'muse-ai-video-content') {
                        const vid = prepared.museAiMeta?.videoId || resourceId;
                        const vFile = getMuseAiVideoFile(vid);
                        if (vFile.status !== 200) {
                            exposeHeaders(reply.code(vFile.status), attemptsTrace.length + 1).send(formatProtocolError(protocol, vFile.error, vFile.status === 409 ? 'invalid_request_error' : 'server_error', vFile.status === 409 ? 'video_not_ready' : undefined));
                            return;
                        }
                        leaseTransferredToStream = true;
                        const safeFileId = String(vid || 'muse-ai-video').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
                        const outHeaders = {
                            'Content-Type': vFile.mimeType || 'video/mp4',
                            'Content-Length': String(vFile.size),
                            'Content-Disposition': `inline; filename="${safeFileId}.mp4"`,
                            'X-Content-Type-Options': 'nosniff',
                            'Access-Control-Allow-Origin': '*',
                            'X-CPH-Request-Id': cphRequestId,
                            'X-CPH-Channel': lease.channelId,
                            'X-CPH-Account': encodeURIComponent(lease.account.name),
                        };
                        try {
                            reply.hijack();
                            reply.raw.writeHead(200, outHeaders);
                            for await (const chunk of vFile.createStream()) {
                                if (reply.raw.destroyed || abortController.signal.aborted) break;
                                if (!reply.raw.write(chunk)) await new Promise((r) => reply.raw.once('drain', r));
                            }
                        }
                        finally {
                            try { if (!reply.raw.writableEnded) reply.raw.end(); } catch {}
                            detachPreStreamListeners();
                            deps.router.unregisterInFlightRequest(inFlightId);
                            deps.router.releaseLease(lease.leaseId, { ok: true, latencyMs: Date.now() - startMs });
                        }
                        return;
                    }
                    if (upstreamProto === 'muse-ai-chat') {
                        const rawMuseEvents = executeMuseAiChatCanonical({
                            transport: deps.transport,
                            account: lease.account,
                            creds: prepared.museAiCreds,
                            body: prepared.body,
                            onCredentialsUpdated: persistMuseCreds,
                            signal: abortController.signal,
                            timeoutMs: effReqTimeoutMs,
                        });
                        let gatedMuse;
                        try {
                            gatedMuse = await openGatedCanonicalStream(rawMuseEvents);
                        } catch (mErr) {
                            const mStatus = Number(mErr?.status || mErr?.statusCode) || (mErr?.code === 'MUSE_AUTH_EXPIRED' ? 401 : 502);
                            const mBody = formatProtocolError(protocol, mErr?.message || 'Muse.ai 纯协议对话失败', mStatus === 401 ? 'authentication_error' : 'server_error');
                            const mKind = classifyChatError(mStatus, mBody);
                            pendingFailureRecord = {
                                channelId: lease.channelId,
                                accountId: lease.account.id,
                                proxyId: effectiveProxyId,
                                proxyLabel,
                                model: requestedModel,
                                upstreamModel: lease.upstreamModel,
                                routeSource,
                                statusCode: mStatus,
                                inputTokens: 0,
                                outputTokens: 0,
                                cachedTokens: 0,
                                latencyMs: Date.now() - startMs,
                                ttftMs: null,
                                outputTps: null,
                                apiKeyId: apiKey?.id ?? null,
                                apiKeyName: auth?.keyLabel ?? null,
                                isTest,
                                stickyHit: lease.stickyHit,
                                attemptsCount: attemptsTrace.length + 1,
                                trace: [...attemptsTrace],
                                disguiseReport: prepared.disguiseReport,
                                errorMsg: String(mErr?.message || 'Muse.ai chat error').slice(0, 300),
                                debugReqJson: shouldCaptureDebug(true) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                                debugResJson: shouldCaptureDebug(true) ? buildRedactedDebugRes(mStatus, mBody) : null,
                            };
                            excludedAccountIds.add(lease.account.id);
                            lastErrorStatus = mStatus;
                            lastErrorBody = mBody;
                            releaseOutcome = buildFailureReleaseOutcome(pod, mStatus, mKind, mBody, {}, String(mErr?.message || ''));
                            if (!shouldRetryError(mStatus, mKind, attempt, lease, String(mErr?.message || '')))
                                break;
                            scheduleRetry(mKind);
                            continue;
                        }
                        const museTtftMs = Date.now() - startMs;
                        const museFormatOpts = { fallbackInputTokens: ctxEst.estInputTokens };
                        if (!clientWantsStream) {
                            const { payload, usage, reconstructed } = await aggregateCanonicalStreamToJson(protocol, gatedMuse.stream, requestedModel, museFormatOpts);
                            const latencyMs = Date.now() - startMs;
                            const outputTps = computeOutputTps(usage.output, latencyMs, museTtftMs);
                            attemptsTrace.push({
                                attempt: attempt + 1,
                                routeModel: lease.routeTargetModel || lease.upstreamModel,
                                outboundModel: lease.outboundModel || lease.upstreamModel,
                                channelId: lease.channelId,
                                accountId: lease.account.id,
                                accountName: lease.account.name,
                                proxyLabel,
                                statusCode: 200,
                                latencyMs,
                                stickyHit: lease.stickyHit,
                            });
                            safeRecordRequest({
                                channelId: lease.channelId,
                                accountId: lease.account.id,
                                proxyId: effectiveProxyId,
                                proxyLabel,
                                model: requestedModel,
                                upstreamModel: lease.upstreamModel,
                                routeSource,
                                statusCode: 200,
                                inputTokens: usage.input,
                                outputTokens: usage.output,
                                cachedTokens: usage.cached,
                                latencyMs,
                                ttftMs: museTtftMs,
                                outputTps,
                                apiKeyId: apiKey?.id ?? null,
                                apiKeyName: auth?.keyLabel ?? null,
                                isTest,
                                stickyHit: lease.stickyHit,
                                attemptsCount: attemptsTrace.length,
                                creditMultiplier: resolveCreditMultiplier(lease),
                                trace: [...attemptsTrace],
                                disguiseReport: prepared.disguiseReport,
                                errorMsg: null,
                                debugReqJson: shouldCaptureDebug(false) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                                debugResJson: shouldCaptureDebug(false) ? buildRedactedDebugRes(200, payload, { streamed: false, ttftMs: museTtftMs, latencyMs, outputTps, usage, reconstructed }) : null,
                            }, apiKey);
                            exposeHeaders(reply.code(200), attemptsTrace.length).send(payload);
                            return;
                        }
                        leaseTransferredToStream = true;
                        const usageState = { input: 0, output: 0, cached: 0 };
                        const streamCapture = { text: '', reasoning: '', toolCalls: [], finishReason: '' };
                        const formattedOut = formatCanonicalStreamForClient(protocol, gatedMuse.stream, requestedModel, (u) => {
                            usageState.input = u.input;
                            usageState.output = u.output;
                            usageState.cached = u.cached;
                        }, streamCapture, museFormatOpts);
                        await pipeFormattedStreamToReply({
                            stream: formattedOut,
                            req,
                            reply,
                            abortController,
                            detachPreStreamListeners,
                            getAbortState: () => ({ clientDisconnected, adminAborted, idleStalled }),
                            inFlightId,
                            lease,
                            effectiveProxyId,
                            proxyLabel,
                            requestedModel,
                            protocol,
                            routeSource,
                            disguiseReport: prepared.disguiseReport,
                            effectiveReasoning: '',
                            preparedForDebug: prepared,
                            inboundForDebug: inboundSnapshot,
                            streamCapture,
                            shouldCaptureDebug,
                            startMs,
                            ttftMs: museTtftMs,
                            usageState,
                            apiKey,
                            keyLabel: auth?.keyLabel ?? null,
                            isTest: Boolean(isTest),
                            priorAttempts: attemptsTrace,
                            idleStallMs,
                            keepaliveSec: streamKeepaliveSec,
                            creditMultiplier: resolveCreditMultiplier(lease),
                            customKeySlot: activeCustomKeySlot,
                            cphRequestId,
                        });
                        return;
                    }
                }
                // ── Path A-Jimeng: 即梦 AI Async Image Generation ──────────
                if (isImageReq && lease.channelId === 'jimeng') {
                    const imgRes = await executeJimengAsyncImage({
                        transport: deps.transport,
                        account: lease.account,
                        creds: prepared.jimengCreds,
                        model: prepared.jimengModel || lease.upstreamModel,
                        body: prepared.body,
                        signal: abortController.signal,
                    });
                    const latencyMs = Date.now() - startMs;
                    attemptsTrace.push({
                        attempt: attempt + 1,
                        routeModel: lease.routeTargetModel || lease.upstreamModel,
                        outboundModel: lease.outboundModel || lease.upstreamModel,
                        channelId: lease.channelId,
                        accountId: lease.account.id,
                        accountName: lease.account.name,
                        proxyLabel,
                        statusCode: imgRes.status,
                        latencyMs,
                        error: imgRes.status >= 400 ? JSON.stringify(imgRes.data).slice(0, 200) : null,
                        stickyHit: lease.stickyHit,
                    });
                    const imgRecord = {
                        channelId: lease.channelId,
                        accountId: lease.account.id,
                        proxyId: lease.account.proxyId,
                        proxyLabel,
                        model: requestedModel,
                        upstreamModel: lease.upstreamModel,
                        routeSource,
                        statusCode: imgRes.status,
                        inputTokens: 0,
                        outputTokens: 0,
                        cachedTokens: 0,
                        latencyMs,
                        ttftMs: latencyMs,
                        apiKeyId: apiKey?.id ?? null,
                        apiKeyName: auth?.keyLabel ?? null,
                        isTest,
                        stickyHit: lease.stickyHit,
                        attemptsCount: attemptsTrace.length,
                        trace: [...attemptsTrace],
                        disguiseReport: `${prepared.disguiseReport} [Async Image Poll]`,
                        errorMsg: imgRes.status >= 400 ? JSON.stringify(imgRes.data).slice(0, 200) : null,
                        outputTps: null,
                        debugReqJson: shouldCaptureDebug(imgRes.status >= 400) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                        debugResJson: shouldCaptureDebug(imgRes.status >= 400) ? buildRedactedDebugRes(imgRes.status, imgRes.data) : null,
                    };
                    if (imgRes.status >= 200 && imgRes.status < 300) {
                        safeRecordRequest(imgRecord, apiKey);
                        if (lease.account.lastError) {
                            try { deps.accountRepo.update(lease.channelId, lease.account.id, { lastError: null }); } catch {}
                        }
                        exposeHeaders(reply.code(imgRes.status), attemptsTrace.length).send(imgRes.data);
                        return;
                    }
                    const imgErrSnippet = JSON.stringify(imgRes.data ?? '').slice(0, 300);
                    const imgErrKind = classifyChatError(imgRes.status, imgRes.data);
                    if (isFatal4xxError(imgRes.status, imgErrKind) &&
                        imgRes.status !== 403 &&
                        !(attempt + 1 < maxAttempts && hasRouteFailoverCandidate(lease, imgRes.status, imgErrKind))) {
                        safeRecordRequest(imgRecord, apiKey);
                        releaseOutcome = { cancelled: true, breakSticky: true };
                        exposeHeaders(reply.code(imgRes.status), attemptsTrace.length).send(imgRes.data);
                        return;
                    }
                    pendingFailureRecord = imgRecord;
                    excludeChannelIfScopedFatal(lease, imgRes.status, imgErrKind);
                    excludedAccountIds.add(lease.account.id);
                    rememberRetry(imgRes.status, imgRes.headers);
                    lastErrorStatus = imgRes.status;
                    lastErrorBody = imgRes.data;
                    releaseOutcome = buildFailureReleaseOutcome(pod, imgRes.status, imgErrKind, imgRes.data, imgRes.headers, imgErrSnippet);
                    if (!shouldRetryError(imgRes.status, imgErrKind, attempt, lease, imgErrSnippet))
                        break;
                    scheduleRetry(imgErrKind);
                    continue;
                }
                // ── Path A: ModelScope Official Async Image Generation / Edit ──────────
                if (isImageReq && (lease.channelId === 'modelscope-cn' || lease.channelId === 'modelscope-intl')) {
                    const base = prepared.url.replace(/\/images\/(generations|edits)$/, '');
                    const ep = protocol === 'images-edits' ? '/images/edits' : '/images/generations';
                    const imgRes = await executeModelScopeAsyncImage({
                        transport: deps.transport,
                        account: lease.account,
                        baseUrl: base,
                        endpointPath: ep,
                        headers: prepared.headers,
                        body: prepared.body,
                        responseFormat: rawBody?.response_format,
                        signal: abortController.signal,
                    });
                    const latencyMs = Date.now() - startMs;
                    attemptsTrace.push({
                        attempt: attempt + 1,
                        routeModel: lease.routeTargetModel || lease.upstreamModel,
                        outboundModel: lease.outboundModel || lease.upstreamModel,
                        channelId: lease.channelId,
                        accountId: lease.account.id,
                        accountName: lease.account.name,
                        proxyLabel,
                        statusCode: imgRes.status,
                        latencyMs,
                        error: imgRes.status >= 400 ? JSON.stringify(imgRes.data).slice(0, 200) : null,
                        stickyHit: lease.stickyHit,
                    });
                    const imgRecord = {
                        channelId: lease.channelId,
                        accountId: lease.account.id,
                        proxyId: lease.account.proxyId,
                        proxyLabel,
                        model: requestedModel,
                        upstreamModel: lease.upstreamModel,
                        routeSource,
                        statusCode: imgRes.status,
                        inputTokens: 0,
                        outputTokens: 0,
                        cachedTokens: 0,
                        latencyMs,
                        ttftMs: latencyMs,
                        apiKeyId: apiKey?.id ?? null,
                        apiKeyName: auth?.keyLabel ?? null,
                        isTest,
                        stickyHit: lease.stickyHit,
                        attemptsCount: attemptsTrace.length,
                        trace: [...attemptsTrace],
                        disguiseReport: `${prepared.disguiseReport} [Async Image Poll]`,
                        errorMsg: imgRes.status >= 400 ? JSON.stringify(imgRes.data).slice(0, 200) : null,
                        outputTps: null,
                        debugReqJson: shouldCaptureDebug(imgRes.status >= 400) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                        debugResJson: shouldCaptureDebug(imgRes.status >= 400) ? buildRedactedDebugRes(imgRes.status, imgRes.data) : null,
                    };
                    if (imgRes.status >= 200 && imgRes.status < 300) {
                        safeRecordRequest(imgRecord, apiKey);
                        if (lease.account.lastError) {
                            try {
                                deps.accountRepo.update(lease.channelId, lease.account.id, { lastError: null });
                            }
                            catch {
                                // ignore db write error
                            }
                        }
                        exposeHeaders(reply.code(imgRes.status), attemptsTrace.length).send(imgRes.data);
                        return;
                    }
                    const imgErrSnippet = JSON.stringify(imgRes.data ?? '').slice(0, 300);
                    const imgErrKind = classifyChatError(imgRes.status, imgRes.data);
                    // Non-uncertain submit error (e.g. 429/401) can rotate; deterministic 4xx returns unless another failover target exists
                    if (isFatal4xxError(imgRes.status, imgErrKind) &&
                        imgRes.status !== 403 &&
                        !(attempt + 1 < maxAttempts && hasRouteFailoverCandidate(lease, imgRes.status, imgErrKind))) {
                        safeRecordRequest(imgRecord, apiKey);
                        releaseOutcome = { cancelled: true, breakSticky: true };
                        exposeHeaders(reply.code(imgRes.status), attemptsTrace.length).send(imgRes.data);
                        return;
                    }
                    pendingFailureRecord = imgRecord;
                    excludeChannelIfScopedFatal(lease, imgRes.status, imgErrKind);
                    excludedAccountIds.add(lease.account.id);
                    if (imgErrKind === 'concurrency_limited')
                        concurrencyExcludedIds.add(lease.account.id);
                    rememberRetry(imgRes.status, imgRes.headers);
                    lastErrorStatus = imgRes.status;
                    lastErrorBody = imgRes.data;
                    releaseOutcome = buildFailureReleaseOutcome(pod, imgRes.status, imgErrKind, imgRes.data, imgRes.headers, imgErrSnippet);
                    if (!shouldRetryError(imgRes.status, imgErrKind, attempt, lease, imgErrSnippet))
                        break;
                    scheduleRetry(imgErrKind);
                    continue;
                }
                // ── Path A2: Raw Passthrough for Non-Chat OpenAI Endpoints (Images / Audio / Embeddings / Videos / Files / Streaming Images) ──
                if (isNonChatReq && prepared.rawPassthrough && typeof deps.transport.requestRaw === 'function' && lease.channelId !== 'modelscope-cn' && lease.channelId !== 'modelscope-intl') {
                    if (typeof pod.signPreparedRequest === 'function') {
                        prepared = pod.signPreparedRequest(lease.account, prepared);
                        currentPrepared = prepared;
                    }
                    syncEffectiveProxyInfo(prepared);
                    syncCustomKeySlot(prepared);
                    let rawRes = await deps.transport.requestRaw(getEffTransportAccount(prepared), {
                        method: prepared.method,
                        url: prepared.url,
                        headers: prepared.headers,
                        body: prepared.body,
                        headerTimeoutMs: effReqTimeoutMs,
                        timeoutMs: effReqTimeoutMs,
                        signal: abortController.signal,
                    });
                    absorbUpstreamCookies(rawRes?.headers);
                    if (rawRes.status < 200 || rawRes.status >= 300) {
                        const parseRawErr = (raw) => {
                            try { return JSON.parse(raw || '{}'); } catch { return raw || ''; }
                        };
                        let parsedErr = parseRawErr(rawRes.rawErrorText);
                        let errKind = classifyChatError(rawRes.status, parsedErr);
                        if (errKind === 'session_revoked' || errKind === 'auth_unconfirmed') return stopSessionRetry(errKind);
                        if (errKind === 'risk_blocked') return sendChatPause(pod.chatPauseMs(), true);
                        if (errKind === 'token_expired' && (await tryRefreshToken())) {
                            prepared = await buildPrepared(false);
                            currentPrepared = prepared;
                            syncEffectiveProxyInfo(prepared);
                            syncCustomKeySlot(prepared);
                            rawRes = await deps.transport.requestRaw(getEffTransportAccount(prepared), {
                                method: prepared.method,
                                url: prepared.url,
                                headers: prepared.headers,
                                body: prepared.body,
                                headerTimeoutMs: effReqTimeoutMs,
                                timeoutMs: effReqTimeoutMs,
                                signal: abortController.signal,
                            });
                            absorbUpstreamCookies(rawRes?.headers);
                        }
                        if (rawRes.status < 200 || rawRes.status >= 300) {
                            parsedErr = parseRawErr(rawRes.rawErrorText);
                            errKind = classifyChatError(rawRes.status, parsedErr);
                            if (errKind === 'session_revoked' || errKind === 'auth_unconfirmed') return stopSessionRetry(errKind);
                            if (errKind === 'risk_blocked') return sendChatPause(pod.chatPauseMs(), true);
                            const errSnippet = String(rawRes.rawErrorText || '').slice(0, 300);
                            const attemptLatencyMs = Date.now() - startMs;
                            attemptsTrace.push({
                                attempt: attempt + 1,
                                routeModel: lease.routeTargetModel || lease.upstreamModel,
                                outboundModel: lease.outboundModel || lease.upstreamModel,
                                channelId: lease.channelId,
                                accountId: lease.account.id,
                                accountName: lease.account.name,
                                proxyLabel,
                                statusCode: rawRes.status,
                                latencyMs: attemptLatencyMs,
                                error: errSnippet,
                                stickyHit: lease.stickyHit,
                            });
                            const willMarkCustomKeyPool = lease.channelId === 'custom-api' &&
                                Number(prepared.totalKeys || 1) > 1 &&
                                (errKind === 'quota_limited' || errKind === 'concurrency_limited' || errKind === 'token_expired' || errKind === 'transient');
                            if (lease.channelId === 'custom-api' && prepared?.selectedKey && !willMarkCustomKeyPool) {
                                recordCustomApiKeyResult(lease.account.id, prepared.selectedKey, {
                                    ok: false,
                                    latencyMs: attemptLatencyMs,
                                    statusCode: rawRes.status,
                                    errorMsg: errSnippet,
                                    model: lease.upstreamModel,
                                });
                            }
                            pendingFailureRecord = {
                                channelId: lease.channelId,
                                accountId: lease.account.id,
                                proxyId: effectiveProxyId,
                                proxyLabel,
                                model: statModelLabel,
                                upstreamModel: lease.upstreamModel || statModelLabel,
                                routeSource,
                                statusCode: rawRes.status,
                                inputTokens: 0,
                                outputTokens: 0,
                                cachedTokens: 0,
                                latencyMs: attemptLatencyMs,
                                apiKeyId: apiKey?.id ?? null,
                                apiKeyName: auth?.keyLabel ?? null,
                                isTest,
                                stickyHit: lease.stickyHit,
                                attemptsCount: attemptsTrace.length,
                                creditMultiplier: resolveCreditMultiplier(lease),
                                trace: [...attemptsTrace],
                                disguiseReport: prepared.disguiseReport,
                                _customApiKey: prepared?.selectedKey || undefined,
                                _skipKeyRecord: true,
                                errorMsg: errSnippet,
                                outputTps: null,
                                debugReqJson: shouldCaptureDebug(true) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                                debugResJson: shouldCaptureDebug(true) ? buildRedactedDebugRes(rawRes.status, parsedErr) : null,
                            };
                            if (isFatal4xxError(rawRes.status, errKind, errSnippet) &&
                                !(attempt + 1 < maxAttempts && hasRouteFailoverCandidate(lease, rawRes.status, errKind))) {
                                safeRecordRequest(pendingFailureRecord, apiKey);
                                pendingFailureRecord = null;
                                releaseOutcome = { cancelled: true, breakSticky: true };
                                const clientErr = formatGatewayClientError(protocol, rawRes.status, parsedErr, errSnippet, 0);
                                exposeHeaders(reply.code(clientErr.status), attemptsTrace.length).send(clientErr.body);
                                return;
                            }
                            rememberRetry(rawRes.status, rawRes.headers);
                            excludeChannelIfScopedFatal(lease, rawRes.status, errKind, errSnippet);
                            if (shouldRotateCustomKeyInPlace(lease, prepared, rawRes.status, errKind, errSnippet, false, parsedErr, rawRes.headers)) {
                                const normErr = formatGatewayClientError(protocol, rawRes.status || 502, parsedErr, errSnippet, 0);
                                lastErrorStatus = normErr.status;
                                lastErrorBody = normErr.body;
                                releaseOutcome = { cancelled: true, breakSticky: true };
                                if (!shouldRetryError(rawRes.status, errKind, attempt, lease, errSnippet, true))
                                    break;
                                scheduleRetry(errKind);
                                continue;
                            }
                            excludedAccountIds.add(lease.account.id);
                            if (errKind === 'concurrency_limited')
                                concurrencyExcludedIds.add(lease.account.id);
                            maybeCascadeFailingChannel(lease, rawRes.status, errKind);
                            const normLastErr = formatGatewayClientError(protocol, rawRes.status || 502, parsedErr, errSnippet, 0);
                            lastErrorStatus = normLastErr.status;
                            lastErrorBody = normLastErr.body;
                            releaseOutcome = buildFailureReleaseOutcome(pod, rawRes.status, errKind, parsedErr, rawRes.headers, errSnippet);
                            if (!shouldRetryError(rawRes.status, errKind, attempt, lease, errSnippet))
                                break;
                            scheduleRetry(errKind);
                            continue;
                        }
                    }
                    const rawCt = String(rawRes.headers?.['content-type'] || '').toLowerCase();
                    const isJsonResp = (rawCt.includes('application/json') || rawCt.includes('+json')) && !rawCt.includes('text/event-stream');
                    if (isJsonResp) {
                        const rawBuf = await readAllBuffer(rawRes.stream, 64 * 1024 * 1024);
                        const rawText = rawBuf.toString('utf8');
                        let parsedData = null;
                        try { parsedData = JSON.parse(rawText); } catch { parsedData = null; }
                        const latencyMs = Date.now() - startMs;
                        const usage = extractUsageTokens(parsedData);
                        const extractedResId = extractMediaResourceId(parsedData);
                        if ((protocol === 'videos' || protocol === 'videos-generations' || protocol === 'files' || protocol === 'responses-resource') && extractedResId) {
                            const affKind = (protocol === 'videos' || protocol === 'videos-generations')
                                ? 'videos'
                                : (protocol === 'responses-resource' ? 'responses' : protocol);
                            rememberResourceAffinity(affKind, extractedResId, {
                                channelId: lease.channelId,
                                accountId: lease.account.id,
                                keyIndex: prepared.selectedKeyIndex,
                                model: requestedModel || undefined,
                                seconds: rawBody?.seconds ?? rawBody?.duration,
                                size: rawBody?.size,
                            });
                        }
                        attemptsTrace.push({
                            attempt: attempt + 1,
                            routeModel: lease.routeTargetModel || lease.upstreamModel,
                            outboundModel: lease.outboundModel || lease.upstreamModel,
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            accountName: lease.account.name,
                            proxyLabel,
                            statusCode: rawRes.status,
                            latencyMs,
                            stickyHit: lease.stickyHit,
                        });
                        safeRecordRequest({
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            proxyId: effectiveProxyId,
                            proxyLabel,
                            model: statModelLabel,
                            upstreamModel: lease.upstreamModel || statModelLabel,
                            routeSource,
                            statusCode: rawRes.status,
                            inputTokens: usage.input,
                            outputTokens: usage.output,
                            cachedTokens: usage.cached,
                            latencyMs,
                            ttftMs: latencyMs,
                            outputTps: null,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            stickyHit: lease.stickyHit,
                            attemptsCount: attemptsTrace.length,
                            creditMultiplier: resolveCreditMultiplier(lease),
                            trace: [...attemptsTrace],
                            disguiseReport: prepared.disguiseReport,
                            _customApiKey: prepared?.selectedKey || undefined,
                            errorMsg: null,
                            debugReqJson: shouldCaptureDebug(false) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                            debugResJson: shouldCaptureDebug(false) ? buildRedactedDebugRes(rawRes.status, parsedData ?? rawText.slice(0, 4096)) : null,
                        }, apiKey);
                        if (lease.account.lastError) {
                            try { deps.accountRepo.update(lease.channelId, lease.account.id, { lastError: null }); } catch {}
                        }
                        exposeHeaders(reply.code(rawRes.status), attemptsTrace.length).send(parsedData ?? rawText);
                        return;
                    }
                    // Binary audio/video/image or SSE stream (e.g. /v1/audio/speech, /v1/images/generations stream:true, /v1/videos/:id/content)
                    leaseTransferredToStream = true;
                    const ttftMs = Date.now() - startMs;
                    const isSseRaw = rawCt.includes('text/event-stream');
                    const outHeaders = {
                        'Content-Type': String(rawRes.headers?.['content-type'] || 'application/octet-stream'),
                        'X-Content-Type-Options': 'nosniff',
                        'Referrer-Policy': 'strict-origin-when-cross-origin',
                        'Access-Control-Allow-Origin': '*',
                        'Access-Control-Expose-Headers': 'X-CPH-Request-Id,X-CPH-Channel,X-CPH-Account,X-CPH-Proxy,X-CPH-Upstream-Model,X-CPH-Sticky,X-CPH-Attempts',
                        'X-CPH-Request-Id': cphRequestId,
                        'X-CPH-Channel': lease.channelId,
                        'X-CPH-Account': encodeURIComponent(lease.account.name),
                        'X-CPH-Proxy': encodeURIComponent(proxyLabel),
                        'X-CPH-Upstream-Model': encodeURIComponent(lease.outboundModel || lease.upstreamModel || statModelLabel),
                        'X-CPH-Sticky': lease.stickyHit ? 'hit' : 'miss',
                        'X-CPH-Attempts': String(attemptsTrace.length + 1),
                    };
                    if (isSseRaw) {
                        outHeaders['Cache-Control'] = 'no-cache, no-transform';
                        outHeaders['Connection'] = 'keep-alive';
                        outHeaders['X-Accel-Buffering'] = 'no';
                    }
                    if (rawRes.headers?.['content-disposition']) {
                        outHeaders['Content-Disposition'] = String(rawRes.headers['content-disposition']);
                    }
                    if (!rawRes.headers?.['content-encoding'] && rawRes.headers?.['content-length']) {
                        outHeaders['Content-Length'] = String(rawRes.headers['content-length']);
                    }
                    let transferredBytes = 0;
                    let pipeErr = null;
                    const capturedSlot = activeCustomKeySlot;
                    activeCustomKeySlot = null;
                    try {
                        reply.hijack();
                        try { reply.raw.socket?.setNoDelay?.(true); } catch {}
                        reply.raw.writeHead(rawRes.status, outHeaders);
                        try { reply.raw.flushHeaders?.(); } catch {}
                        for await (const chunk of rawRes.stream) {
                            if (reply.raw.destroyed || abortController.signal.aborted)
                                break;
                            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                            transferredBytes += buf.length;
                            if (!reply.raw.write(buf)) {
                                await new Promise((r) => reply.raw.once('drain', r));
                            }
                        }
                    }
                    catch (err) {
                        if (!clientDisconnected && !abortController.signal.aborted) {
                            pipeErr = err?.message || String(err);
                        }
                    }
                    finally {
                        deps.router.unregisterInFlightRequest(inFlightId);
                        detachPreStreamListeners();
                        try {
                            if (!reply.raw.writableEnded)
                                reply.raw.end();
                        } catch {}
                        if (capturedSlot)
                            releaseCustomApiKeySlot(capturedSlot);
                        const totalLatency = Date.now() - startMs;
                        const wasAborted = !pipeErr && Boolean(clientDisconnected || abortController.signal.aborted);
                        const finalCode = pipeErr ? 502 : (wasAborted ? 499 : rawRes.status);
                        deps.router.releaseLease(lease, pipeErr
                            ? { failed: true, cooldownMs: 15_000, reason: pipeErr.slice(0, 120), breakSticky: true }
                            : (wasAborted ? { cancelled: true, clientAborted: true } : { success: true, latencyMs: totalLatency, ttftMs }));
                        safeRecordRequest({
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            proxyId: effectiveProxyId,
                            proxyLabel,
                            model: statModelLabel,
                            upstreamModel: lease.upstreamModel || statModelLabel,
                            routeSource,
                            statusCode: finalCode,
                            inputTokens: 0,
                            outputTokens: 0,
                            cachedTokens: 0,
                            latencyMs: totalLatency,
                            ttftMs,
                            outputTps: null,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            stickyHit: lease.stickyHit,
                            attemptsCount: attemptsTrace.length + 1,
                            creditMultiplier: resolveCreditMultiplier(lease),
                            trace: [...attemptsTrace, { attempt: attemptsTrace.length + 1, routeModel: lease.routeTargetModel || lease.upstreamModel, outboundModel: lease.outboundModel || lease.upstreamModel, channelId: lease.channelId, accountId: lease.account.id, accountName: lease.account.name, proxyLabel, statusCode: finalCode, latencyMs: totalLatency, error: pipeErr, stickyHit: lease.stickyHit }],
                            disguiseReport: prepared.disguiseReport,
                            _customApiKey: prepared?.selectedKey || undefined,
                            errorMsg: pipeErr || (wasAborted ? '客户端中途断开连接' : null),
                            debugReqJson: shouldCaptureDebug(Boolean(pipeErr)) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                            debugResJson: shouldCaptureDebug(Boolean(pipeErr)) ? buildRedactedDebugRes(finalCode, { rawPassthrough: true, contentType: rawCt, bytesTransferred: transferredBytes }) : null,
                        }, apiKey);
                    }
                    return;
                }
                // ── Path B: Unified Streaming / Translated / Stream-Aggregated Pipeline ─
                const isStreamToImageBridge = isImageReq && prepared.responseAdapter === 'stream-to-openai-image';
                const isStreamToVideoBridge = isVideoReq && prepared.responseAdapter === 'stream-to-openai-video';
                const needsCrossProtocolTranslation = !isNonChatReq &&
                    ((protocol === 'anthropic' && upstreamProto !== 'anthropic-messages') ||
                        (protocol === 'openai' && upstreamProto !== 'openai-chat') ||
                        protocol === 'responses');
                const needsAnthropicPostProcess = !isNonChatReq &&
                    protocol === 'anthropic' &&
                    (anthropicCompactionMode || Boolean(prefixCompactionBlock) || appliedAnthropicEdits.length > 0);
                const useStreamPipeline = isStreamToImageBridge || isStreamToVideoBridge || (!isNonChatReq &&
                    (clientWantsStream || Boolean(prepared.forceUpstreamStream) || needsCrossProtocolTranslation || needsAnthropicPostProcess));
                if (useStreamPipeline) {
                    prepared = streamPrepared(prepared);
                    currentPrepared = prepared;
                    syncEffectiveProxyInfo(prepared);
                    syncCustomKeySlot(prepared);
                    let upstreamRes = await execStream(prepared);
                    if (upstreamRes.status < 200 || upstreamRes.status >= 300) {
                        const parseStreamErr = (raw) => {
                            try {
                                return JSON.parse(raw || '{}');
                            }
                            catch {
                                return raw || '';
                            }
                        };
                        let parsedErr = parseStreamErr(upstreamRes.rawErrorText);
                        let errKind = classifyChatError(upstreamRes.status, parsedErr);
                        if (errKind === 'session_revoked' || errKind === 'auth_unconfirmed') return stopSessionRetry(errKind);
                        if (errKind === 'risk_blocked') return sendChatPause(pod.chatPauseMs(), true);
                        if (errKind === 'content_blocked') {
                            degradedAttempted = true;
                            prepared = streamPrepared(await buildPrepared(true));
                            currentPrepared = prepared;
                            syncEffectiveProxyInfo(prepared);
                syncCustomKeySlot(prepared);
                            upstreamRes = await execStream(prepared);
                        }
                        else if (errKind === 'token_expired' && (await tryRefreshToken())) {
                            prepared = streamPrepared(await buildPrepared(false));
                            currentPrepared = prepared;
                            syncEffectiveProxyInfo(prepared);
                syncCustomKeySlot(prepared);
                            upstreamRes = await execStream(prepared);
                        }
                        if (upstreamRes.status < 200 || upstreamRes.status >= 300) {
                            parsedErr = parseStreamErr(upstreamRes.rawErrorText);
                            errKind = classifyChatError(upstreamRes.status, parsedErr);
                            if (errKind === 'session_revoked' || errKind === 'auth_unconfirmed') return stopSessionRetry(errKind);
                            if (errKind === 'risk_blocked') return sendChatPause(pod.chatPauseMs(), true);
                            const errSnippet = String(upstreamRes.rawErrorText || '').slice(0, 300);
                            attemptsTrace.push({
                                attempt: attempt + 1,
                                routeModel: lease.routeTargetModel || lease.upstreamModel,
                                outboundModel: lease.outboundModel || lease.upstreamModel,
                                channelId: lease.channelId,
                                accountId: lease.account.id,
                                accountName: lease.account.name,
                                proxyLabel,
                                statusCode: upstreamRes.status,
                                latencyMs: Date.now() - startMs,
                                error: errSnippet,
                                stickyHit: lease.stickyHit,
                            });
                            const attemptLatencyMs = Date.now() - startMs;
                            const willMarkCustomKeyPool = lease.channelId === 'custom-api' &&
                                Number(prepared.totalKeys || 1) > 1 &&
                                (errKind === 'quota_limited' || errKind === 'concurrency_limited' || errKind === 'token_expired' || errKind === 'transient');
                            if (lease.channelId === 'custom-api' && prepared?.selectedKey && !willMarkCustomKeyPool) {
                                recordCustomApiKeyResult(lease.account.id, prepared.selectedKey, {
                                    ok: false,
                                    latencyMs: attemptLatencyMs,
                                    statusCode: upstreamRes.status,
                                    errorMsg: errSnippet,
                                    model: lease.upstreamModel,
                                });
                            }
                            pendingFailureRecord = {
                                channelId: lease.channelId,
                                accountId: lease.account.id,
                                proxyId: effectiveProxyId,
                                proxyLabel,
                                model: requestedModel,
                                upstreamModel: lease.upstreamModel,
                                routeSource,
                                statusCode: upstreamRes.status,
                                inputTokens: 0,
                                outputTokens: 0,
                                cachedTokens: 0,
                                latencyMs: attemptLatencyMs,
                                apiKeyId: apiKey?.id ?? null,
                                apiKeyName: auth?.keyLabel ?? null,
                                isTest,
                                stickyHit: lease.stickyHit,
                                attemptsCount: attemptsTrace.length,
                                creditMultiplier: resolveCreditMultiplier(lease),
                                trace: [...attemptsTrace],
                                disguiseReport: prepared.disguiseReport,
                                _customApiKey: prepared?.selectedKey || undefined,
                                _skipKeyRecord: true,
                                errorMsg: errSnippet,
                                outputTps: null,
                                debugReqJson: shouldCaptureDebug(true) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                                debugResJson: shouldCaptureDebug(true)
                                    ? buildRedactedDebugRes(upstreamRes.status, parsedErr, {
                                        rawErrorText: String(upstreamRes.rawErrorText || '').slice(0, 16384),
                                    })
                                    : null,
                            };
                            // Fast-fail deterministic client 4xx errors only when no other failover target/endpoint exists
                            if (isFatal4xxError(upstreamRes.status, errKind, errSnippet) &&
                                !(attempt + 1 < maxAttempts && hasRouteFailoverCandidate(lease, upstreamRes.status, errKind))) {
                                safeRecordRequest(pendingFailureRecord, apiKey);
                                pendingFailureRecord = null;
                                releaseOutcome = { cancelled: true, breakSticky: true };
                                const clientErr = formatGatewayClientError(protocol, upstreamRes.status, parsedErr, errSnippet, ctxEst.estInputTokens);
                                exposeHeaders(reply.code(clientErr.status), attemptsTrace.length, prepared.effectiveReasoning || '')
                                    .send(clientErr.body);
                                return;
                            }
                            rememberRetry(upstreamRes.status, upstreamRes.headers);
                            excludeChannelIfScopedFatal(lease, upstreamRes.status, errKind, errSnippet);
                            if (shouldRotateCustomKeyInPlace(lease, prepared, upstreamRes.status, errKind, errSnippet, false, parsedErr, upstreamRes.headers)) {
                                const normErr = formatGatewayClientError(protocol, upstreamRes.status || 502, parsedErr, errSnippet, ctxEst.estInputTokens);
                                lastErrorStatus = normErr.status;
                                lastErrorBody = normErr.body;
                                releaseOutcome = { cancelled: true, breakSticky: true };
                                if (!shouldRetryError(upstreamRes.status, errKind, attempt, lease, errSnippet, true))
                                    break;
                                scheduleRetry(errKind);
                                continue;
                            }
                            excludedAccountIds.add(lease.account.id);
                            if (errKind === 'concurrency_limited')
                                concurrencyExcludedIds.add(lease.account.id);
                            maybeCascadeFailingChannel(lease, upstreamRes.status, errKind);
                            const normLastErr = formatGatewayClientError(protocol, upstreamRes.status || 502, parsedErr, errSnippet, ctxEst.estInputTokens);
                            lastErrorStatus = normLastErr.status;
                            lastErrorBody = normLastErr.body;
                            if (!isTest && errKind === 'token_expired') {
                                try {
                                    deps.accountRepo.update(lease.channelId, lease.account.id, {
                                        lastError: `令牌失效/鉴权拒绝 (HTTP ${upstreamRes.status}): ${errSnippet.slice(0, 160)}`,
                                    });
                                }
                                catch {
                                    // ignore db write error
                                }
                            }
                            releaseOutcome = buildFailureReleaseOutcome(pod, upstreamRes.status, errKind, parsedErr, upstreamRes.headers, errSnippet);
                            if (!shouldRetryError(upstreamRes.status, errKind, attempt, lease, errSnippet))
                                break;
                            scheduleRetry(errKind);
                            continue;
                        }
                    }
                    // Parse upstream wire SSE into canonical events + Idle Stall Guard + First-Chunk Gate!
                    // Also handle HTTP-200 in-stream auth/WAF errors before headers are committed!
                    let gated;
                    for (let streamInnerAttempt = 0; streamInnerAttempt < 2; streamInnerAttempt++) {
                        const guardedChunks = withIdleStallGuard(upstreamRes.stream, idleStallMs, () => {
                            idleStalled = true;
                            abortController.abort();
                        });
                        const stripNewlineHeartbeats = lease.channelId === 'workbuddy-cn' ||
                            lease.channelId === 'workbuddy-intl' ||
                            lease.channelId === 'autoclaw-cn' ||
                            lease.channelId === 'autoclaw-intl';
                        const canonicalEvents = parseUpstreamStreamToCanonical(upstreamProto, guardedChunks, {
                            filterLeadingNewlineHeartbeats: stripNewlineHeartbeats,
                            ...(prepared.streamOptions || {}),
                        });
                        try {
                            gated = await openGatedCanonicalStream(canonicalEvents);
                            break;
                        }
                        catch (gateErr) {
                            if (streamInnerAttempt === 0 && gateErr instanceof UpstreamStreamError) {
                                const gateKind = classifyChatError(gateErr.statusCode, gateErr.rawPayload ?? gateErr.message);
                                if (gateKind === 'session_revoked' || gateKind === 'auth_unconfirmed') return stopSessionRetry(gateKind);
                                if (gateKind === 'risk_blocked') return sendChatPause(pod.chatPauseMs(), true);
                                if (gateKind === 'content_blocked' && !degradedAttempted) {
                                    degradedAttempted = true;
                                    prepared = streamPrepared(await buildPrepared(true));
                                    currentPrepared = prepared;
                                    syncEffectiveProxyInfo(prepared);
                                    syncCustomKeySlot(prepared);
                                    upstreamRes = await execStream(prepared);
                                    if (upstreamRes.status >= 200 && upstreamRes.status < 300)
                                        continue;
                                    let retryPayload = null;
                                    try { retryPayload = JSON.parse(upstreamRes.rawErrorText || ''); } catch { retryPayload = upstreamRes.rawErrorText || null; }
                                    throw new UpstreamStreamError(String(upstreamRes.rawErrorText || `HTTP ${upstreamRes.status}`).slice(0, 300), upstreamRes.status || 502, retryPayload);
                                }
                                if (gateKind === 'token_expired' && (await tryRefreshToken())) {
                                    prepared = streamPrepared(await buildPrepared(degradedAttempted));
                                    currentPrepared = prepared;
                                    syncEffectiveProxyInfo(prepared);
                                    syncCustomKeySlot(prepared);
                                    upstreamRes = await execStream(prepared);
                                    if (upstreamRes.status >= 200 && upstreamRes.status < 300)
                                        continue;
                                    let retryPayload = null;
                                    try { retryPayload = JSON.parse(upstreamRes.rawErrorText || ''); } catch { retryPayload = upstreamRes.rawErrorText || null; }
                                    throw new UpstreamStreamError(String(upstreamRes.rawErrorText || `HTTP ${upstreamRes.status}`).slice(0, 300), upstreamRes.status || 502, retryPayload);
                                }
                            }
                            throw gateErr;
                        }
                    }
                    const ttftMs = Date.now() - startMs;
                    if (isStreamToImageBridge) {
                        const collectedImages = [];
                        const seenImgKeys = new Set();
                        let textBuf = '';
                        const usageState = { input: 0, output: 0, cached: 0 };
                        const pushImg = (item) => {
                            const key = item.b64_json ? `b64:${item.b64_json.slice(0, 64)}` : `url:${item.url || ''}`;
                            if (!key || key === 'url:' || seenImgKeys.has(key))
                                return;
                            seenImgKeys.add(key);
                            collectedImages.push(item);
                        };
                        for await (const ev of gated.stream) {
                            if (!ev)
                                continue;
                            if (ev.type === 'image' && !ev.partial) {
                                if (typeof ev.b64Json === 'string' && ev.b64Json) {
                                    pushImg({ b64_json: ev.b64Json, ...(ev.revisedPrompt ? { revised_prompt: ev.revisedPrompt } : {}) });
                                }
                                else if (typeof ev.url === 'string' && ev.url) {
                                    const parsedDataUrl = parseBase64DataUrl(ev.url);
                                    if (parsedDataUrl) {
                                        pushImg({ b64_json: parsedDataUrl.data, ...(ev.revisedPrompt ? { revised_prompt: ev.revisedPrompt } : {}) });
                                    }
                                    else {
                                        pushImg({ url: ev.url, ...(ev.revisedPrompt ? { revised_prompt: ev.revisedPrompt } : {}) });
                                    }
                                }
                            }
                            else if (ev.type === 'text' && typeof ev.text === 'string') {
                                textBuf += ev.text;
                            }
                            else if (ev.type === 'usage') {
                                usageState.input = Number(ev.inputTokens || ev.input || 0) || usageState.input;
                                usageState.output = Number(ev.outputTokens || ev.output || 0) || usageState.output;
                                usageState.cached = Number(ev.cachedTokens || ev.cached || 0) || usageState.cached;
                            }
                        }
                        // Fallback: extract markdown image links (`![alt](url-or-data)`) if no structured image event arrived
                        const mdImgRe = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
                        let mdMatch;
                        while ((mdMatch = mdImgRe.exec(textBuf)) !== null) {
                            const alt = String(mdMatch[1] || '').trim();
                            const link = String(mdMatch[2] || '').trim();
                            if (!link)
                                continue;
                            const parsedDataUrl = parseBase64DataUrl(link);
                            if (parsedDataUrl) {
                                pushImg({ b64_json: parsedDataUrl.data, ...(alt ? { revised_prompt: alt } : {}) });
                            }
                            else if (/^https?:\/\//i.test(link)) {
                                pushImg({ url: link, ...(alt ? { revised_prompt: alt } : {}) });
                            }
                        }
                        const cleanText = textBuf.replace(/!\[[^\]]*\]\([^)\s]+\)/g, '').trim();
                        const latencyMs = Date.now() - startMs;
                        if (collectedImages.length === 0) {
                            const errMsg = cleanText
                                ? `上游未返回生成图片，文本回复: ${cleanText.slice(0, 260)}`
                                : '上游流式会话未返回任何生成图片';
                            safeRecordRequest({
                                channelId: lease.channelId,
                                accountId: lease.account.id,
                                proxyId: effectiveProxyId,
                                proxyLabel,
                                model: requestedModel,
                                upstreamModel: lease.upstreamModel,
                                routeSource,
                                statusCode: 422,
                                inputTokens: usageState.input,
                                outputTokens: usageState.output,
                                cachedTokens: usageState.cached,
                                latencyMs,
                                ttftMs,
                                outputTps: null,
                                apiKeyId: apiKey?.id ?? null,
                                apiKeyName: auth?.keyLabel ?? null,
                                isTest,
                                stickyHit: lease.stickyHit,
                                attemptsCount: attemptsTrace.length + 1,
                                creditMultiplier: resolveCreditMultiplier(lease),
                                trace: [...attemptsTrace, { attempt: attempt + 1, routeModel: lease.routeTargetModel || lease.upstreamModel, outboundModel: lease.outboundModel || lease.upstreamModel, channelId: lease.channelId, accountId: lease.account.id, accountName: lease.account.name, proxyLabel, statusCode: 422, latencyMs, error: errMsg, stickyHit: lease.stickyHit }],
                                disguiseReport: prepared.disguiseReport,
                                errorMsg: errMsg,
                                debugReqJson: shouldCaptureDebug(true) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                                debugResJson: shouldCaptureDebug(true) ? buildRedactedDebugRes(422, { text: cleanText }) : null,
                            }, apiKey);
                            releaseOutcome = { cancelled: true, breakSticky: true };
                            exposeHeaders(reply.code(422), attemptsTrace.length + 1).send(formatProtocolError(protocol, errMsg, 'invalid_request_error'));
                            return;
                        }
                        if (cleanText) {
                            for (const img of collectedImages) {
                                if (!img.revised_prompt)
                                    img.revised_prompt = cleanText.slice(0, 500);
                            }
                        }
                        const imgPayload = {
                            created: Math.floor(Date.now() / 1000),
                            data: collectedImages,
                            ...(usageState.input + usageState.output > 0
                                ? { usage: { input_tokens: usageState.input, output_tokens: usageState.output, total_tokens: usageState.input + usageState.output } }
                                : {}),
                        };
                        attemptsTrace.push({
                            attempt: attempt + 1,
                            routeModel: lease.routeTargetModel || lease.upstreamModel,
                            outboundModel: lease.outboundModel || lease.upstreamModel,
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            accountName: lease.account.name,
                            proxyLabel,
                            statusCode: 200,
                            latencyMs,
                            stickyHit: lease.stickyHit,
                        });
                        safeRecordRequest({
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            proxyId: effectiveProxyId,
                            proxyLabel,
                            model: requestedModel,
                            upstreamModel: lease.upstreamModel,
                            routeSource,
                            statusCode: 200,
                            inputTokens: usageState.input,
                            outputTokens: usageState.output,
                            cachedTokens: usageState.cached,
                            latencyMs,
                            ttftMs,
                            outputTps: null,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            stickyHit: lease.stickyHit,
                            attemptsCount: attemptsTrace.length,
                            creditMultiplier: resolveCreditMultiplier(lease),
                            trace: [...attemptsTrace],
                            disguiseReport: prepared.disguiseReport,
                            errorMsg: null,
                            debugReqJson: shouldCaptureDebug(false) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                            debugResJson: shouldCaptureDebug(false) ? buildRedactedDebugRes(200, imgPayload) : null,
                        }, apiKey);
                        if (lease.account.lastError) {
                            try { deps.accountRepo.update(lease.channelId, lease.account.id, { lastError: null }); } catch {}
                        }
                        exposeHeaders(reply.code(200), attemptsTrace.length).send(imgPayload);
                        return;
                    }
                    if (isStreamToVideoBridge) {
                        let videoUrl = '';
                        let coverUrl = '';
                        let taskId = '';
                        let textBuf = '';
                        for await (const ev of gated.stream) {
                            if (!ev) continue;
                            if (ev.type === 'video') {
                                if (ev.url && !videoUrl) videoUrl = String(ev.url).trim();
                                if (ev.coverUrl && !coverUrl) coverUrl = String(ev.coverUrl).trim();
                                if (ev.taskId && !taskId) taskId = String(ev.taskId).trim();
                            }
                            else if (ev.type === 'text' && typeof ev.text === 'string') {
                                textBuf += ev.text;
                            }
                        }
                        if (!videoUrl) {
                            const mp4Hit = /https?:\/\/[^\s"'<>)]+\.(?:mp4|mov|webm)(?:\?[^\s"'<>)]*)?/i.exec(textBuf);
                            if (mp4Hit) videoUrl = mp4Hit[0];
                        }
                        const latencyMs = Date.now() - startMs;
                        if (!videoUrl && !taskId) {
                            const errMsg = textBuf.trim()
                                ? `上游未返回视频结果，回复: ${textBuf.trim().slice(0, 260)}`
                                : '上游流式会话未返回视频数据';
                            releaseOutcome = { cancelled: true, breakSticky: true };
                            exposeHeaders(reply.code(422), attemptsTrace.length + 1).send(formatProtocolError(protocol, errMsg, 'invalid_request_error'));
                            return;
                        }
                        const vidPayload = {
                            id: taskId || `vid_${crypto.randomBytes(8).toString('hex')}`,
                            object: 'video',
                            model: requestedModel || lease.upstreamModel,
                            status: videoUrl ? 'completed' : 'in_progress',
                            progress: videoUrl ? 100 : 25,
                            created_at: Math.floor(Date.now() / 1000),
                            ...(videoUrl ? { completed_at: Math.floor(Date.now() / 1000), video_url: videoUrl } : {}),
                            ...(coverUrl ? { cover_url: coverUrl } : {}),
                        };
                        attemptsTrace.push({
                            attempt: attempt + 1,
                            routeModel: lease.routeTargetModel || lease.upstreamModel,
                            outboundModel: lease.outboundModel || lease.upstreamModel,
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            accountName: lease.account.name,
                            proxyLabel,
                            statusCode: 200,
                            latencyMs,
                            stickyHit: lease.stickyHit,
                        });
                        safeRecordRequest({
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            proxyId: effectiveProxyId,
                            proxyLabel,
                            model: requestedModel,
                            upstreamModel: lease.upstreamModel,
                            routeSource,
                            statusCode: 200,
                            inputTokens: 0,
                            outputTokens: 0,
                            cachedTokens: 0,
                            latencyMs,
                            ttftMs,
                            outputTps: null,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            stickyHit: lease.stickyHit,
                            attemptsCount: attemptsTrace.length,
                            creditMultiplier: resolveCreditMultiplier(lease),
                            trace: [...attemptsTrace],
                            disguiseReport: prepared.disguiseReport,
                            errorMsg: null,
                            debugReqJson: shouldCaptureDebug(false) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                            debugResJson: shouldCaptureDebug(false) ? buildRedactedDebugRes(200, vidPayload) : null,
                        }, apiKey);
                        exposeHeaders(reply.code(200), attemptsTrace.length).send(vidPayload);
                        return;
                    }
                    const streamFormatOptions = {
                        compactionMode: isResponsesCompactionV2,
                        ...(compactionEndpointMode ? { compactionObjectType: 'response.compaction' } : {}),
                        ...(customToolNames && customToolNames.size > 0 ? { customToolNames } : {}),
                        fallbackInputTokens: ctxEst.estInputTokens,
                        ...(appliedAnthropicEdits.length > 0 ? { appliedEdits: appliedAnthropicEdits } : {}),
                        ...(anthropicCompactionMode ? { anthropicCompactionMode: true } : {}),
                        ...(prefixCompactionBlock ? { prefixCompactionBlock, compactionIterationUsage } : {}),
                    };
                    if (!clientWantsStream) {
                        // Non-streaming client: aggregate canonical stream cleanly into OpenAI / Anthropic / Responses JSON
                        const { payload, usage, reconstructed } = await aggregateCanonicalStreamToJson(protocol, gated.stream, requestedModel, streamFormatOptions);
                        const latencyMs = Date.now() - startMs;
                        const outputTps = computeOutputTps(usage.output, latencyMs, ttftMs);
                        attemptsTrace.push({
                            attempt: attempt + 1,
                            routeModel: lease.routeTargetModel || lease.upstreamModel,
                            outboundModel: lease.outboundModel || lease.upstreamModel,
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            accountName: lease.account.name,
                            proxyLabel,
                            statusCode: 200,
                            latencyMs,
                            stickyHit: lease.stickyHit,
                        });
                        safeRecordRequest({
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            proxyId: effectiveProxyId,
                            proxyLabel,
                            model: requestedModel,
                            upstreamModel: lease.upstreamModel,
                            routeSource,
                            statusCode: 200,
                            inputTokens: usage.input,
                            outputTokens: usage.output,
                            cachedTokens: usage.cached,
                            latencyMs,
                            ttftMs,
                            outputTps,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            stickyHit: lease.stickyHit,
                            attemptsCount: attemptsTrace.length,
                            creditMultiplier: resolveCreditMultiplier(lease),
                            trace: [...attemptsTrace],
                            disguiseReport: prepared.disguiseReport,
                            _customApiKey: prepared?.selectedKey || undefined,
                            errorMsg: null,
                            debugReqJson: shouldCaptureDebug(false) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                            debugResJson: shouldCaptureDebug(false)
                                ? buildRedactedDebugRes(200, payload, {
                                    streamed: false,
                                    ttftMs,
                                    latencyMs,
                                    outputTps,
                                    reasoningPolicy: prepared.effectiveReasoning || 'upstream-default',
                                    usage,
                                    reconstructed,
                                })
                                : null,
                        }, apiKey);
                        if (lease.account.lastError) {
                            try {
                                deps.accountRepo.update(lease.channelId, lease.account.id, { lastError: null });
                            }
                            catch {
                                // ignore db write error
                            }
                        }
                        if (canStoreResponse(payload)) {
                            deps.responseCache.set(cacheKey, {
                                payload,
                                channelId: lease.channelId,
                                upstreamModel: lease.outboundModel || lease.upstreamModel,
                                usage,
                            }, { ttlSec: globalSettings.responseCacheTtlSec, maxEntries: globalSettings.responseCacheMaxEntries });
                        }
                        exposeHeaders(reply.code(200), attemptsTrace.length, prepared.effectiveReasoning || '').send(payload);
                        return;
                    }
                    // Streaming client: now that First-Chunk Gate passed, commit HTTP 200 SSE headers & stream translated frames
                    leaseTransferredToStream = true;
                    const usageState = { input: 0, output: 0, cached: 0 };
                    const streamCapture = { text: '', reasoning: '', toolCalls: [], finishReason: '' };
                    const formattedOut = formatCanonicalStreamForClient(protocol, gated.stream, requestedModel, (u) => {
                        usageState.input = u.input;
                        usageState.output = u.output;
                        usageState.cached = u.cached;
                    }, streamCapture, streamFormatOptions);
                    await pipeFormattedStreamToReply({
                        stream: formattedOut,
                        req,
                        reply,
                        abortController,
                        detachPreStreamListeners,
                        getAbortState: () => ({ clientDisconnected, adminAborted, idleStalled }),
                        inFlightId,
                        lease,
                        effectiveProxyId,
                        proxyLabel,
                        requestedModel,
                        protocol,
                        routeSource,
                        disguiseReport: prepared.disguiseReport,
                        effectiveReasoning: prepared.effectiveReasoning || '',
                        preparedForDebug: prepared,
                        inboundForDebug: inboundSnapshot,
                        streamCapture,
                        shouldCaptureDebug,
                        startMs,
                        ttftMs,
                        usageState,
                        apiKey,
                        keyLabel: auth?.keyLabel ?? null,
                        isTest: Boolean(isTest),
                        priorAttempts: attemptsTrace,
                        idleStallMs,
                        keepaliveSec: streamKeepaliveSec,
                        creditMultiplier: resolveCreditMultiplier(lease),
                        customKeySlot: activeCustomKeySlot,
                        cphRequestId,
                    });
                    return;
                }
                // ── Path C: Direct Non-Streaming Same-Protocol JSON ──────────────────
                const isPathCError = (r) => {
                    if (r.status < 200 || r.status >= 300)
                        return true;
                    if (!r.data || typeof r.data !== 'object')
                        return true;
                    if (r.data.error)
                        return true;
                    const hasCompletion = Boolean(r.data.choices || r.data.content || r.data.output || r.data.data || r.data.candidates || r.data.predictions || r.data.results || r.data.name || typeof r.data.done === 'boolean' || String(r.data.ret ?? '') === '0');
                    if (!hasCompletion && typeof r.data.error_code === 'string' && r.data.error_code.trim())
                        return true;
                    if (!hasCompletion && r.data.code != null) {
                        const codeStr = String(r.data.code).trim();
                        const codeNum = Number(codeStr);
                        const isOkCode = codeStr === '' || codeStr === '000000' || codeStr.toLowerCase() === 'ok' || codeStr.toLowerCase() === 'success' || (Number.isFinite(codeNum) && (codeNum === 0 || codeNum === 200));
                        if (!isOkCode)
                            return true;
                    }
                    if (!hasCompletion && typeof (r.data.message ?? r.data.msg) === 'string' && String(r.data.message ?? r.data.msg).trim())
                        return true;
                    return false;
                };
                const resolvePathCStatus = (r) => {
                    if (r.status >= 400)
                        return r.status;
                    const payload = r.data && typeof r.data === 'object' ? r.data : null;
                    const msg = payload ? String(payload.error?.message || payload.error_msg || payload.message || payload.msg || '') : String(r.rawText || '');
                    return payload ? inferJsonErrorStatus(payload, msg) : 502;
                };
                if (typeof pod.signPreparedRequest === 'function') {
                    prepared = pod.signPreparedRequest(lease.account, prepared);
                    currentPrepared = prepared;
                }
                syncEffectiveProxyInfo(prepared);
                syncCustomKeySlot(prepared);
                let res = await deps.transport.requestJson(getEffTransportAccount(prepared), {
                    method: prepared.method,
                    url: prepared.url,
                    headers: prepared.headers,
                    body: prepared.body,
                    timeoutMs: effReqTimeoutMs,
                    signal: abortController.signal,
                });
                absorbUpstreamCookies(res?.headers);
                if (isPathCError(res)) {
                    const effectiveStatus = resolvePathCStatus(res);
                    let errKind = classifyChatError(effectiveStatus, res.data ?? res.rawText);
                    if (errKind === 'session_revoked' || errKind === 'auth_unconfirmed') return stopSessionRetry(errKind);
                    if (errKind === 'risk_blocked') return sendChatPause(pod.chatPauseMs(), true);
                    if (errKind === 'content_blocked') {
                        degradedAttempted = true;
                        prepared = await buildPrepared(true);
                        if (typeof pod.signPreparedRequest === 'function') {
                            prepared = pod.signPreparedRequest(lease.account, prepared);
                        }
                        currentPrepared = prepared;
                        syncEffectiveProxyInfo(prepared);
                syncCustomKeySlot(prepared);
                        res = await deps.transport.requestJson(getEffTransportAccount(prepared), {
                            method: prepared.method,
                            url: prepared.url,
                            headers: prepared.headers,
                            body: prepared.body,
                            timeoutMs: effReqTimeoutMs,
                            signal: abortController.signal,
                        });
                        absorbUpstreamCookies(res?.headers);
                    }
                    else if (errKind === 'token_expired' && (await tryRefreshToken())) {
                        prepared = await buildPrepared(degradedAttempted);
                        if (typeof pod.signPreparedRequest === 'function') {
                            prepared = pod.signPreparedRequest(lease.account, prepared);
                        }
                        currentPrepared = prepared;
                        syncEffectiveProxyInfo(prepared);
                syncCustomKeySlot(prepared);
                        res = await deps.transport.requestJson(getEffTransportAccount(prepared), {
                            method: prepared.method,
                            url: prepared.url,
                            headers: prepared.headers,
                            body: prepared.body,
                            timeoutMs: effReqTimeoutMs,
                            signal: abortController.signal,
                        });
                        absorbUpstreamCookies(res?.headers);
                    }
                    if (isPathCError(res)) {
                        const finalErrStatus = resolvePathCStatus(res) || 502;
                        errKind = classifyChatError(finalErrStatus, res.data ?? res.rawText);
                        if (errKind === 'session_revoked' || errKind === 'auth_unconfirmed') return stopSessionRetry(errKind);
                        if (errKind === 'risk_blocked') return sendChatPause(pod.chatPauseMs(), true);
                        const errSnippet = res.rawText.slice(0, 300);
                        attemptsTrace.push({
                            attempt: attempt + 1,
                            routeModel: lease.routeTargetModel || lease.upstreamModel,
                            outboundModel: lease.outboundModel || lease.upstreamModel,
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            accountName: lease.account.name,
                            proxyLabel,
                            statusCode: finalErrStatus,
                            latencyMs: Date.now() - startMs,
                            error: errSnippet,
                            stickyHit: lease.stickyHit,
                        });
                        const attemptLatencyMs = Date.now() - startMs;
                        const willMarkCustomKeyPool = lease.channelId === 'custom-api' &&
                            Number(prepared.totalKeys || 1) > 1 &&
                            (errKind === 'quota_limited' || errKind === 'concurrency_limited' || errKind === 'token_expired' || errKind === 'transient');
                        if (lease.channelId === 'custom-api' && prepared?.selectedKey && !willMarkCustomKeyPool) {
                            recordCustomApiKeyResult(lease.account.id, prepared.selectedKey, {
                                ok: false,
                                latencyMs: attemptLatencyMs,
                                statusCode: finalErrStatus,
                                errorMsg: errSnippet,
                                model: lease.upstreamModel,
                            });
                        }
                        pendingFailureRecord = {
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            proxyId: effectiveProxyId,
                            proxyLabel,
                            model: requestedModel,
                            upstreamModel: lease.upstreamModel,
                            routeSource,
                            statusCode: finalErrStatus,
                            inputTokens: 0,
                            outputTokens: 0,
                            cachedTokens: 0,
                            latencyMs: attemptLatencyMs,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            stickyHit: lease.stickyHit,
                            attemptsCount: attemptsTrace.length,
                            creditMultiplier: resolveCreditMultiplier(lease),
                            trace: [...attemptsTrace],
                            disguiseReport: prepared.disguiseReport,
                            _customApiKey: prepared?.selectedKey || undefined,
                            _skipKeyRecord: true,
                            errorMsg: errSnippet,
                            outputTps: null,
                            debugReqJson: shouldCaptureDebug(true) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                            debugResJson: shouldCaptureDebug(true)
                                ? buildRedactedDebugRes(finalErrStatus, res.data ?? res.rawText)
                                : null,
                        };
                        if (isFatal4xxError(finalErrStatus, errKind, errSnippet) &&
                            !(attempt + 1 < maxAttempts && hasRouteFailoverCandidate(lease, finalErrStatus, errKind))) {
                            safeRecordRequest(pendingFailureRecord, apiKey);
                            pendingFailureRecord = null;
                            releaseOutcome = { cancelled: true, breakSticky: true };
                            const clientErr = formatGatewayClientError(protocol, finalErrStatus, res.data ?? res.rawText, errSnippet, ctxEst.estInputTokens);
                            exposeHeaders(reply.code(clientErr.status), attemptsTrace.length, prepared.effectiveReasoning || '')
                                .send(clientErr.body);
                            return;
                        }
                        rememberRetry(finalErrStatus, res.headers);
                        excludeChannelIfScopedFatal(lease, finalErrStatus, errKind, errSnippet);
                        if (shouldRotateCustomKeyInPlace(lease, prepared, finalErrStatus, errKind, errSnippet, false, res.data ?? res.rawText, res.headers)) {
                            const normErr = formatGatewayClientError(protocol, finalErrStatus, res.data ?? res.rawText, errSnippet, ctxEst.estInputTokens);
                            lastErrorStatus = normErr.status;
                            lastErrorBody = normErr.body;
                            releaseOutcome = { cancelled: true, breakSticky: true };
                            if (!shouldRetryError(finalErrStatus, errKind, attempt, lease, errSnippet, true))
                                break;
                            scheduleRetry(errKind);
                            continue;
                        }
                        excludedAccountIds.add(lease.account.id);
                        if (errKind === 'concurrency_limited')
                            concurrencyExcludedIds.add(lease.account.id);
                        maybeCascadeFailingChannel(lease, finalErrStatus, errKind);
                        const normLastErr = formatGatewayClientError(protocol, finalErrStatus, res.data ?? res.rawText, errSnippet, ctxEst.estInputTokens);
                        lastErrorStatus = normLastErr.status;
                        lastErrorBody = normLastErr.body;
                        if (!isTest && errKind === 'token_expired') {
                            try {
                                deps.accountRepo.update(lease.channelId, lease.account.id, {
                                    lastError: `令牌失效/鉴权拒绝 (HTTP ${finalErrStatus}): ${errSnippet.slice(0, 160)}`,
                                });
                            }
                            catch {
                                // ignore db write error
                            }
                        }
                        releaseOutcome = buildFailureReleaseOutcome(pod, finalErrStatus, errKind, res.data ?? res.rawText, res.headers, errSnippet);
                        if (!shouldRetryError(finalErrStatus, errKind, attempt, lease, errSnippet))
                            break;
                        scheduleRetry(errKind);
                        continue;
                    }
                }
                const latencyMs = Date.now() - startMs;
                if (prepared.responseAdapter === 'jimeng-video-content') {
                    const rec = extractJimengHistoryRecord(res.data, prepared.jimengMeta?.historyId);
                    const stNum = Number(rec?.status ?? 20);
                    if (stNum === 30) {
                        exposeHeaders(reply.code(502), attemptsTrace.length + 1).send(formatProtocolError(protocol, String(rec?.fail_msg || '即梦视频生成失败'), 'server_error'));
                        return;
                    }
                    if (stNum !== 50) {
                        exposeHeaders(reply.code(409), attemptsTrace.length + 1).send(formatProtocolError(protocol, '即梦视频仍在渲染中，请待 status 变为 completed 后再下载', 'invalid_request_error', 'video_not_ready'));
                        return;
                    }
                    const jmVidUrl = extractJimengVideoUrlFromRecord(rec);
                    if (!jmVidUrl) {
                        exposeHeaders(reply.code(404), attemptsTrace.length + 1).send(formatProtocolError(protocol, '即梦任务已完成但未找到可下载的视频地址', 'not_found_error'));
                        return;
                    }
                    const safeFileId = String(prepared.jimengMeta?.videoId || 'jimeng-video').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
                    const downloadRes = await deps.transport.requestRaw(getEffTransportAccount(prepared), {
                        method: 'GET',
                        url: jmVidUrl,
                        headers: { Accept: 'video/mp4,application/octet-stream,*/*' },
                        headerTimeoutMs: effReqTimeoutMs,
                        timeoutMs: effReqTimeoutMs,
                        signal: abortController.signal,
                        skipProtocolOverrides: true,
                    });
                    if (downloadRes.status < 200 || downloadRes.status >= 300 || !downloadRes.stream) {
                        exposeHeaders(reply.code(downloadRes.status || 502), attemptsTrace.length + 1).send(formatProtocolError(protocol, `下载即梦视频失败 (HTTP ${downloadRes.status})`, 'server_error'));
                        return;
                    }
                    leaseTransferredToStream = true;
                    const ttftMs = Date.now() - startMs;
                    const outHeaders = {
                        'Content-Type': String(downloadRes.headers?.['content-type'] || 'video/mp4'),
                        'Content-Disposition': `inline; filename="${safeFileId}.mp4"`,
                        'X-Content-Type-Options': 'nosniff',
                        'Access-Control-Allow-Origin': '*',
                        'X-CPH-Request-Id': cphRequestId,
                        'X-CPH-Channel': lease.channelId,
                        'X-CPH-Account': encodeURIComponent(lease.account.name),
                    };
                    if (!downloadRes.headers?.['content-encoding'] && downloadRes.headers?.['content-length']) {
                        outHeaders['Content-Length'] = String(downloadRes.headers['content-length']);
                    }
                    let pipeErr = null;
                    try {
                        reply.hijack();
                        reply.raw.writeHead(downloadRes.status, outHeaders);
                        for await (const chunk of downloadRes.stream) {
                            if (reply.raw.destroyed || abortController.signal.aborted) break;
                            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                            if (!reply.raw.write(buf)) await new Promise((r) => reply.raw.once('drain', r));
                        }
                    }
                    catch (err) {
                        if (!clientDisconnected && !abortController.signal.aborted) pipeErr = err?.message || String(err);
                    }
                    finally {
                        deps.router.unregisterInFlightRequest(inFlightId);
                        detachPreStreamListeners();
                        try { if (!reply.raw.writableEnded) reply.raw.end(); } catch {}
                        const totalLatency = Date.now() - startMs;
                        const wasAborted = !pipeErr && Boolean(clientDisconnected || abortController.signal.aborted);
                        const finalCode = pipeErr ? 502 : (wasAborted ? 499 : downloadRes.status);
                        deps.router.releaseLease(lease, pipeErr ? { failed: true, cooldownMs: 15_000, reason: pipeErr.slice(0, 120) } : (wasAborted ? { cancelled: true, clientAborted: true } : { success: true, latencyMs: totalLatency, ttftMs }));
                        safeRecordRequest({
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            proxyId: effectiveProxyId,
                            proxyLabel,
                            model: statModelLabel,
                            upstreamModel: lease.upstreamModel || statModelLabel,
                            routeSource,
                            statusCode: finalCode,
                            inputTokens: 0,
                            outputTokens: 0,
                            cachedTokens: 0,
                            latencyMs: totalLatency,
                            ttftMs,
                            outputTps: null,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            stickyHit: lease.stickyHit,
                            attemptsCount: attemptsTrace.length + 1,
                            creditMultiplier: resolveCreditMultiplier(lease),
                            trace: [...attemptsTrace, { attempt: attemptsTrace.length + 1, routeModel: lease.routeTargetModel || lease.upstreamModel, outboundModel: lease.outboundModel || lease.upstreamModel, channelId: lease.channelId, accountId: lease.account.id, accountName: lease.account.name, proxyLabel, statusCode: finalCode, latencyMs: totalLatency, error: pipeErr, stickyHit: lease.stickyHit }],
                            disguiseReport: prepared.disguiseReport,
                            errorMsg: pipeErr || (wasAborted ? '客户端中途断开连接' : null),
                            debugReqJson: null,
                            debugResJson: null,
                        }, apiKey);
                    }
                    return;
                }
                if (prepared.responseAdapter === 'gemini-veo-content') {
                    const opData = res.data && typeof res.data === 'object' ? res.data : {};
                    if (opData.error) {
                        const errMsg = String(opData.error?.message || 'Veo 视频生成失败');
                        exposeHeaders(reply.code(502), attemptsTrace.length + 1).send(formatProtocolError(protocol, errMsg, 'server_error'));
                        return;
                    }
                    if (opData.done !== true) {
                        exposeHeaders(reply.code(409), attemptsTrace.length + 1).send(formatProtocolError(protocol, '视频仍在生成中，请等待任务状态变为 completed 后再下载', 'invalid_request_error', 'video_not_ready'));
                        return;
                    }
                    const asset = extractGeminiVeoVideoAsset(opData);
                    if (!asset) {
                        exposeHeaders(reply.code(404), attemptsTrace.length + 1).send(formatProtocolError(protocol, 'Veo 操作已完成但未找到可下载的视频内容', 'not_found_error'));
                        return;
                    }
                    const safeFileId = String(prepared.veoMeta?.videoId || 'veo-video').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
                    if (asset.b64) {
                        const videoBuf = Buffer.from(asset.b64, 'base64');
                        attemptsTrace.push({
                            attempt: attempt + 1,
                            routeModel: lease.routeTargetModel || lease.upstreamModel,
                            outboundModel: lease.outboundModel || lease.upstreamModel,
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            accountName: lease.account.name,
                            proxyLabel,
                            statusCode: 200,
                            latencyMs,
                            stickyHit: lease.stickyHit,
                        });
                        safeRecordRequest({
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            proxyId: effectiveProxyId,
                            proxyLabel,
                            model: statModelLabel,
                            upstreamModel: lease.upstreamModel || statModelLabel,
                            routeSource,
                            statusCode: 200,
                            inputTokens: 0,
                            outputTokens: 0,
                            cachedTokens: 0,
                            latencyMs,
                            ttftMs: latencyMs,
                            outputTps: null,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            stickyHit: lease.stickyHit,
                            attemptsCount: attemptsTrace.length,
                            creditMultiplier: resolveCreditMultiplier(lease),
                            trace: [...attemptsTrace],
                            disguiseReport: prepared.disguiseReport,
                            _customApiKey: prepared?.selectedKey || undefined,
                            errorMsg: null,
                            debugReqJson: null,
                            debugResJson: null,
                        }, apiKey);
                        exposeHeaders(reply.code(200), attemptsTrace.length)
                            .header('Content-Type', asset.mimeType || 'video/mp4')
                            .header('Content-Disposition', `inline; filename="${safeFileId}.mp4"`)
                            .send(videoBuf);
                        return;
                    }
                    // Stream video binary from Veo file URI (following up to 1 safe redirect)
                    const dlHeaders = {
                        Accept: 'video/mp4,application/octet-stream,*/*',
                        ...(prepared.headers?.['x-goog-api-key'] ? { 'x-goog-api-key': prepared.headers['x-goog-api-key'] } : {}),
                        ...(prepared.headers?.Authorization ? { Authorization: prepared.headers.Authorization } : {}),
                        ...(prepared.headers?.['User-Agent'] ? { 'User-Agent': prepared.headers['User-Agent'] } : {}),
                    };
                    let downloadRes = await deps.transport.requestRaw(getEffTransportAccount(prepared), {
                        method: 'GET',
                        url: asset.uri,
                        headers: dlHeaders,
                        headerTimeoutMs: effReqTimeoutMs,
                        timeoutMs: effReqTimeoutMs,
                        signal: abortController.signal,
                        skipProtocolOverrides: true,
                    });
                    if (downloadRes.status >= 300 && downloadRes.status < 400 && downloadRes.headers?.location) {
                        const redirUrl = new URL(String(downloadRes.headers.location), asset.uri).toString();
                        const sameOrigin = new URL(redirUrl).origin === new URL(asset.uri).origin;
                        const redirHeaders = sameOrigin
                            ? dlHeaders
                            : { Accept: 'video/mp4,application/octet-stream,*/*', ...(dlHeaders['User-Agent'] ? { 'User-Agent': dlHeaders['User-Agent'] } : {}) };
                        downloadRes = await deps.transport.requestRaw(getEffTransportAccount(prepared), {
                            method: 'GET',
                            url: redirUrl,
                            headers: redirHeaders,
                            headerTimeoutMs: effReqTimeoutMs,
                            timeoutMs: effReqTimeoutMs,
                            signal: abortController.signal,
                            skipProtocolOverrides: true,
                        });
                    }
                    if (downloadRes.status < 200 || downloadRes.status >= 300 || !downloadRes.stream) {
                        const dlErr = String(downloadRes.rawErrorText || `HTTP ${downloadRes.status}`).slice(0, 300);
                        exposeHeaders(reply.code(downloadRes.status || 502), attemptsTrace.length + 1).send(formatProtocolError(protocol, `下载 Veo 视频内容失败: ${dlErr}`, 'server_error'));
                        return;
                    }
                    leaseTransferredToStream = true;
                    const ttftMs = Date.now() - startMs;
                    const outHeaders = {
                        'Content-Type': String(downloadRes.headers?.['content-type'] || asset.mimeType || 'video/mp4'),
                        'Content-Disposition': `inline; filename="${safeFileId}.mp4"`,
                        'X-Content-Type-Options': 'nosniff',
                        'Referrer-Policy': 'strict-origin-when-cross-origin',
                        'Access-Control-Allow-Origin': '*',
                        'Access-Control-Expose-Headers': 'X-CPH-Request-Id,X-CPH-Channel,X-CPH-Account,X-CPH-Proxy,X-CPH-Upstream-Model,X-CPH-Sticky,X-CPH-Attempts',
                        'X-CPH-Request-Id': cphRequestId,
                        'X-CPH-Channel': lease.channelId,
                        'X-CPH-Account': encodeURIComponent(lease.account.name),
                        'X-CPH-Proxy': encodeURIComponent(proxyLabel),
                        'X-CPH-Upstream-Model': encodeURIComponent(lease.outboundModel || lease.upstreamModel || statModelLabel),
                        'X-CPH-Sticky': lease.stickyHit ? 'hit' : 'miss',
                        'X-CPH-Attempts': String(attemptsTrace.length + 1),
                    };
                    if (!downloadRes.headers?.['content-encoding'] && downloadRes.headers?.['content-length']) {
                        outHeaders['Content-Length'] = String(downloadRes.headers['content-length']);
                    }
                    let pipeErr = null;
                    const capturedSlot = activeCustomKeySlot;
                    activeCustomKeySlot = null;
                    try {
                        reply.hijack();
                        try { reply.raw.socket?.setNoDelay?.(true); } catch {}
                        reply.raw.writeHead(downloadRes.status, outHeaders);
                        try { reply.raw.flushHeaders?.(); } catch {}
                        for await (const chunk of downloadRes.stream) {
                            if (reply.raw.destroyed || abortController.signal.aborted)
                                break;
                            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                            if (!reply.raw.write(buf)) {
                                await new Promise((r) => reply.raw.once('drain', r));
                            }
                        }
                    }
                    catch (err) {
                        if (!clientDisconnected && !abortController.signal.aborted) {
                            pipeErr = err?.message || String(err);
                        }
                    }
                    finally {
                        deps.router.unregisterInFlightRequest(inFlightId);
                        detachPreStreamListeners();
                        try {
                            if (!reply.raw.writableEnded)
                                reply.raw.end();
                        } catch {}
                        if (capturedSlot)
                            releaseCustomApiKeySlot(capturedSlot);
                        const totalLatency = Date.now() - startMs;
                        const wasAborted = !pipeErr && Boolean(clientDisconnected || abortController.signal.aborted);
                        const finalCode = pipeErr ? 502 : (wasAborted ? 499 : downloadRes.status);
                        deps.router.releaseLease(lease, pipeErr
                            ? { failed: true, cooldownMs: 15_000, reason: pipeErr.slice(0, 120), breakSticky: true }
                            : (wasAborted ? { cancelled: true, clientAborted: true } : { success: true, latencyMs: totalLatency, ttftMs }));
                        safeRecordRequest({
                            channelId: lease.channelId,
                            accountId: lease.account.id,
                            proxyId: effectiveProxyId,
                            proxyLabel,
                            model: statModelLabel,
                            upstreamModel: lease.upstreamModel || statModelLabel,
                            routeSource,
                            statusCode: finalCode,
                            inputTokens: 0,
                            outputTokens: 0,
                            cachedTokens: 0,
                            latencyMs: totalLatency,
                            ttftMs,
                            outputTps: null,
                            apiKeyId: apiKey?.id ?? null,
                            apiKeyName: auth?.keyLabel ?? null,
                            isTest,
                            stickyHit: lease.stickyHit,
                            attemptsCount: attemptsTrace.length + 1,
                            creditMultiplier: resolveCreditMultiplier(lease),
                            trace: [...attemptsTrace, { attempt: attemptsTrace.length + 1, routeModel: lease.routeTargetModel || lease.upstreamModel, outboundModel: lease.outboundModel || lease.upstreamModel, channelId: lease.channelId, accountId: lease.account.id, accountName: lease.account.name, proxyLabel, statusCode: finalCode, latencyMs: totalLatency, error: pipeErr, stickyHit: lease.stickyHit }],
                            disguiseReport: prepared.disguiseReport,
                            _customApiKey: prepared?.selectedKey || undefined,
                            errorMsg: pipeErr || (wasAborted ? '客户端中途断开连接' : null),
                            debugReqJson: null,
                            debugResJson: null,
                        }, apiKey);
                    }
                    return;
                }
                const storedVeoAff = ((prepared.responseAdapter === 'gemini-veo-poll' && prepared.veoMeta?.videoId) || (prepared.responseAdapter === 'jimeng-video-poll' && prepared.jimengMeta?.videoId))
                    ? lookupResourceAffinity('videos', prepared.veoMeta?.videoId || prepared.jimengMeta?.videoId)
                    : null;
                const adaptedResData = (prepared.responseAdapter === 'gemini-imagen' || prepared.responseAdapter === 'gemini-inline-image')
                    ? adaptGeminiImageResponseToOpenAi(prepared.responseAdapter, res.data)
                    : (prepared.responseAdapter === 'gemini-veo-create' || prepared.responseAdapter === 'gemini-veo-poll')
                        ? adaptGeminiVeoOperationToOpenAi(res.data, {
                            ...(storedVeoAff ? { model: storedVeoAff.model, seconds: storedVeoAff.seconds, size: storedVeoAff.size, createdAt: Math.floor(storedVeoAff.createdAt / 1000) } : {}),
                            ...(prepared.veoMeta || {}),
                            isCreate: prepared.responseAdapter === 'gemini-veo-create',
                        })
                        : (prepared.responseAdapter === 'jimeng-video-create' || prepared.responseAdapter === 'jimeng-video-poll')
                            ? adaptJimengHistoryToOpenAiVideo(res.data, {
                                ...(storedVeoAff ? { model: storedVeoAff.model, seconds: storedVeoAff.seconds, size: storedVeoAff.size, createdAt: Math.floor(storedVeoAff.createdAt / 1000) } : {}),
                                ...(prepared.jimengMeta || {}),
                                ...(prepared.responseAdapter === 'jimeng-video-create' ? { historyId: extractJimengHistoryId(res.data), isCreate: true } : {}),
                            })
                            : (prepared.responseAdapter === 'unwrap-data-envelope' && res.data && typeof res.data === 'object' && Array.isArray(res.data.data?.choices))
                                ? res.data.data
                                : res.data;
                if ((prepared.responseAdapter === 'gemini-veo-create' || prepared.responseAdapter === 'gemini-veo-poll' || prepared.responseAdapter === 'jimeng-video-create' || prepared.responseAdapter === 'jimeng-video-poll') && adaptedResData?.id) {
                    rememberResourceAffinity('videos', adaptedResData.id, {
                        channelId: lease.channelId,
                        accountId: lease.account.id,
                        keyIndex: prepared.selectedKeyIndex,
                        model: adaptedResData.model || requestedModel || undefined,
                        seconds: adaptedResData.seconds,
                        size: adaptedResData.size,
                    });
                }
                const usage = extractUsageTokens(adaptedResData);
                const outputTps = computeOutputTps(usage.output, latencyMs, latencyMs);
                const outPayload = adaptedResData && typeof adaptedResData === 'object' && !Array.isArray(adaptedResData) && !isNonChatReq
                    ? { ...adaptedResData, model: requestedModel }
                    : adaptedResData ?? res.rawText;
                const reconstructed = extractReconstructedFromJson(protocol, outPayload);
                attemptsTrace.push({
                    attempt: attempt + 1,
                    routeModel: lease.routeTargetModel || lease.upstreamModel,
                    outboundModel: lease.outboundModel || lease.upstreamModel,
                    channelId: lease.channelId,
                    accountId: lease.account.id,
                    accountName: lease.account.name,
                    proxyLabel,
                    statusCode: res.status,
                    latencyMs,
                    stickyHit: lease.stickyHit,
                });
                safeRecordRequest({
                    channelId: lease.channelId,
                    accountId: lease.account.id,
                    proxyId: effectiveProxyId,
                    proxyLabel,
                    model: requestedModel,
                    upstreamModel: lease.upstreamModel,
                    routeSource,
                    statusCode: res.status,
                    inputTokens: usage.input,
                    outputTokens: usage.output,
                    cachedTokens: usage.cached,
                    latencyMs,
                    ttftMs: latencyMs,
                    outputTps,
                    apiKeyId: apiKey?.id ?? null,
                    apiKeyName: auth?.keyLabel ?? null,
                    isTest,
                    stickyHit: lease.stickyHit,
                    attemptsCount: attemptsTrace.length,
                    creditMultiplier: resolveCreditMultiplier(lease),
                    trace: [...attemptsTrace],
                    disguiseReport: prepared.disguiseReport,
                            _customApiKey: prepared?.selectedKey || undefined,
                    errorMsg: null,
                    debugReqJson: shouldCaptureDebug(false) ? buildRedactedDebugReq(prepared, inboundSnapshot) : null,
                    debugResJson: shouldCaptureDebug(false)
                        ? buildRedactedDebugRes(res.status, outPayload, {
                            streamed: false,
                            ttftMs: latencyMs,
                            latencyMs,
                            outputTps,
                            reasoningPolicy: prepared.effectiveReasoning || 'upstream-default',
                            usage,
                            ...(reconstructed ? { reconstructed } : {}),
                        })
                        : null,
                }, apiKey);
                if (lease.account.lastError) {
                    try {
                        deps.accountRepo.update(lease.channelId, lease.account.id, { lastError: null });
                    }
                    catch {
                        // ignore db write error
                    }
                }
                if (res.status >= 200 && res.status < 300 && canStoreResponse(outPayload)) {
                    deps.responseCache.set(cacheKey, {
                        payload: outPayload,
                        channelId: lease.channelId,
                        upstreamModel: lease.outboundModel || lease.upstreamModel,
                        usage,
                    }, { ttlSec: globalSettings.responseCacheTtlSec, maxEntries: globalSettings.responseCacheMaxEntries });
                }
                exposeHeaders(reply.code(res.status), attemptsTrace.length, prepared.effectiveReasoning || '').send(outPayload);
                return;
            }
            catch (err) {
                if (err?.code === 'WB_SESSION_REVOKED') return stopSessionRetry('session_revoked');
                if (err?.code === 'WB_REFRESH_UNCONFIRMED') return stopSessionRetry('auth_unconfirmed');
                const isIdleStall = idleStalled || err instanceof StreamIdleTimeoutError || err?.name === 'StreamIdleTimeoutError';
                if (!isIdleStall && (clientDisconnected || req.raw.aborted)) {
                    releaseOutcome = { cancelled: true };
                    return;
                }
                if (!isIdleStall && adminAborted) {
                    releaseOutcome = { cancelled: true };
                    if (!reply.sent && !reply.raw.writableEnded) {
                        reply.code(499).send(formatProtocolError(protocol, '请求已被管理员中止', 'request_aborted'));
                    }
                    return;
                }
                const msg = isIdleStall
                    ? (err instanceof StreamIdleTimeoutError
                        ? err.message
                        : `上游流式输出超过 ${Math.round(idleStallMs / 1000)} 秒无新数据（已触发假死熔断）`)
                    : (err?.message || String(err));
                const rawStatusCode = isIdleStall
                    ? 504
                    : err instanceof UpstreamStreamError || err instanceof UncertainImageChargeError
                        ? err.statusCode
                        : 502;
                const attemptLatencyMs = Date.now() - startMs;
                const catchErrKind = isIdleStall
                    ? 'transient'
                    : err instanceof UpstreamStreamError
                        ? classifyChatError(rawStatusCode, err.rawPayload ?? msg)
                        : pod.classifyUpstreamError
                            ? classifyChatError(rawStatusCode, msg)
                            : rawStatusCode === 429
                                ? 'quota_limited'
                                : (rawStatusCode === 401 || rawStatusCode === 403)
                                    ? 'token_expired'
                                    : 'upstream_error';
                if (catchErrKind === 'session_revoked' || catchErrKind === 'auth_unconfirmed') return stopSessionRetry(catchErrKind);
                if (catchErrKind === 'risk_blocked') return sendChatPause(pod.chatPauseMs(), true);
                const statusCode = (!isIdleStall && catchErrKind === 'content_blocked' && rawStatusCode >= 500) ? 400 : rawStatusCode;
                const catchKeyProxyFailed = Boolean(currentPrepared?.selectedKeyHasOwnProxy && (err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError'));
                const willMarkCustomKeyPool = lease.channelId === 'custom-api' &&
                    currentPrepared &&
                    Number(currentPrepared.totalKeys || 1) > 1 &&
                    (catchKeyProxyFailed || statusCode === 401 || statusCode === 402 || statusCode === 403 || statusCode === 429 || statusCode === 529 || catchErrKind === 'quota_limited' || catchErrKind === 'concurrency_limited' || catchErrKind === 'token_expired' || catchErrKind === 'transient');
                if (lease.channelId === 'custom-api' && currentPrepared?.selectedKey && !willMarkCustomKeyPool) {
                    recordCustomApiKeyResult(lease.account.id, currentPrepared.selectedKey, {
                        ok: false,
                        latencyMs: attemptLatencyMs,
                        statusCode,
                        errorMsg: msg,
                        model: lease.upstreamModel,
                    });
                }
                attemptsTrace.push({
                    attempt: attempt + 1,
                    routeModel: lease.routeTargetModel || lease.upstreamModel,
                    outboundModel: lease.outboundModel || lease.upstreamModel,
                    channelId: lease.channelId,
                    accountId: lease.account.id,
                    accountName: lease.account.name,
                    proxyLabel,
                    statusCode,
                    latencyMs: attemptLatencyMs,
                    error: msg,
                    stickyHit: lease.stickyHit,
                });
                pendingFailureRecord = {
                    channelId: lease.channelId,
                    accountId: lease.account.id,
                    proxyId: effectiveProxyId,
                    proxyLabel,
                    model: requestedModel,
                    upstreamModel: lease.upstreamModel,
                    routeSource,
                    statusCode,
                    inputTokens: 0,
                    outputTokens: 0,
                    cachedTokens: 0,
                    latencyMs: attemptLatencyMs,
                    outputTps: null,
                    apiKeyId: apiKey?.id ?? null,
                    apiKeyName: auth?.keyLabel ?? null,
                    isTest,
                    stickyHit: lease.stickyHit,
                    attemptsCount: attemptsTrace.length,
                    creditMultiplier: resolveCreditMultiplier(lease),
                    trace: [...attemptsTrace],
                    disguiseReport: currentPrepared?.disguiseReport ?? null,
                    _customApiKey: currentPrepared?.selectedKey || undefined,
                    _skipKeyRecord: true,
                    errorMsg: msg,
                    debugReqJson: shouldCaptureDebug(true) ? buildRedactedDebugReq(currentPrepared, inboundSnapshot) : null,
                    debugResJson: shouldCaptureDebug(true)
                        ? buildRedactedDebugRes(statusCode, err?.rawPayload ?? null, { error: msg, errorName: err?.name || 'Error' })
                        : null,
                };
                // Anti-double-charge guard: NEVER retry an uncertain image/video creation task after request bytes were sent!
                const isUncertainVideoSubmit = isBillableVideoCreate &&
                    !err?._neverConnected &&
                    !err?._reusedSocket &&
                    err?.name !== 'EgressProxyUnreachableError' &&
                    err?.name !== 'EgressProxyMissingError';
                if (err instanceof UncertainImageChargeError || isUncertainVideoSubmit) {
                    const finalChargeMsg = isUncertainVideoSubmit
                        ? `视频生成任务提交出现不确定网络中断（为防重复提交扣费已停止自动重试）: ${msg}`
                        : msg;
                    pendingFailureRecord.errorMsg = finalChargeMsg;
                    safeRecordRequest(pendingFailureRecord, apiKey);
                    pendingFailureRecord = null;
                    releaseOutcome = { cancelled: true };
                    reply.code(502).send(formatProtocolError(protocol, finalChargeMsg));
                    return;
                }
                // Fast-fail deterministic in-stream client errors only when no other failover candidate exists
                if (err instanceof UpstreamStreamError &&
                    isFatal4xxError(err.statusCode, catchErrKind, msg) &&
                    !(attempt + 1 < maxAttempts && hasRouteFailoverCandidate(lease, err.statusCode, catchErrKind))) {
                    safeRecordRequest(pendingFailureRecord, apiKey);
                    pendingFailureRecord = null;
                    releaseOutcome = { cancelled: true, breakSticky: true };
                    const clientErr = formatGatewayClientError(protocol, err.statusCode, err.rawPayload ?? msg, msg, ctxEst.estInputTokens);
                    exposeHeaders(reply.code(clientErr.status), attemptsTrace.length)
                        .send(clientErr.body);
                    return;
                }
                rememberRetry(statusCode, err?.headers);
                excludeChannelIfScopedFatal(lease, statusCode, catchErrKind, msg);
                if (willMarkCustomKeyPool && shouldRotateCustomKeyInPlace(lease, currentPrepared, statusCode, catchErrKind, msg, catchKeyProxyFailed, err?.rawPayload ?? msg, undefined)) {
                    const normErr = formatGatewayClientError(protocol, statusCode, err?.rawPayload ?? msg, msg || '上游或代理连接失败', ctxEst.estInputTokens);
                    lastErrorStatus = normErr.status;
                    lastErrorBody = normErr.body;
                    releaseOutcome = { cancelled: true, breakSticky: true };
                    if (!shouldRetryError(statusCode, catchErrKind, attempt, lease, msg, true))
                        break;
                    scheduleRetry(catchErrKind);
                    continue;
                }
                excludedAccountIds.add(lease.account.id);
                if (catchErrKind === 'concurrency_limited')
                    concurrencyExcludedIds.add(lease.account.id);
                maybeCascadeFailingChannel(lease, statusCode, catchErrKind);
                const normLastErr = formatGatewayClientError(protocol, statusCode, err?.rawPayload ?? msg, msg || '上游或代理连接失败', ctxEst.estInputTokens);
                lastErrorStatus = normLastErr.status;
                lastErrorBody = normLastErr.body;
                if (!isTest && catchErrKind === 'token_expired') {
                    try {
                        deps.accountRepo.update(lease.channelId, lease.account.id, {
                            lastError: `令牌失效/鉴权拒绝 (HTTP ${statusCode}): ${msg.slice(0, 160)}`,
                        });
                    }
                    catch {
                        // ignore db write error
                    }
                }
                const catchIsProxyErr = err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError';
                releaseOutcome = buildFailureReleaseOutcome(pod, statusCode, catchErrKind, err?.rawPayload ?? msg, undefined, msg, catchIsProxyErr);
                if (!shouldRetryError(statusCode, catchErrKind, attempt, lease, msg))
                    break;
                scheduleRetry(catchErrKind);
            }
            finally {
                if (!leaseTransferredToStream) {
                    if (activeCustomKeySlot) {
                        releaseCustomApiKeySlot(activeCustomKeySlot);
                        activeCustomKeySlot = null;
                    }
                    deps.router.unregisterInFlightRequest(inFlightId);
                    detachPreStreamListeners();
                    deps.router.releaseLease(lease, releaseOutcome);
                }
            }
        }
        if (pendingFailureRecord) {
            safeRecordRequest(pendingFailureRecord, apiKey);
            pendingFailureRecord = null;
        }
        if (lastErrorStatus === 429 && !reply.getHeader('Retry-After')) {
            reply.header('X-CPH-Limit-Source', 'upstream');
            reply.header('Retry-After', String(upstreamRetrySec()));
        }
        reply
            .code(lastErrorStatus)
            .header('X-CPH-Request-Id', cphRequestId)
            .header('X-CPH-Attempts', String(Math.max(1, attemptsTrace.length)))
            .header('Access-Control-Expose-Headers', 'X-CPH-Request-Id,X-CPH-Channel,X-CPH-Account,X-CPH-Proxy,X-CPH-Upstream-Model,X-CPH-Sticky,X-CPH-Attempts,X-CPH-Reasoning,X-CPH-Cache')
            .send(lastErrorBody);
    }
    async function pipeFormattedStreamToReply(ctx) {
        const { stream, req, reply, abortController, detachPreStreamListeners, getAbortState, inFlightId, lease, effectiveProxyId, proxyLabel, requestedModel, protocol, routeSource, disguiseReport, effectiveReasoning, preparedForDebug, inboundForDebug, streamCapture, shouldCaptureDebug, startMs, ttftMs, usageState, apiKey, keyLabel, isTest, priorAttempts, idleStallMs = STREAM_IDLE_STALL_MS, keepaliveSec = 15, creditMultiplier = null, customKeySlot = null, cphRequestId = '', } = ctx;
        const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
        const rawReqPath = String(req.url || '').split('?')[0];
        let normReqPath = rawReqPath;
        try { normReqPath = decodeURIComponent(rawReqPath); } catch {}
        normReqPath = normReqPath.replace(/\/{2,}/g, '/');
        const isApiPath = normReqPath === '/api' || normReqPath.startsWith('/api/');
        let streamStatusCode = 200;
        let streamErr = null;
        let streamAdminAborted = false;
        let streamChunks = 0;
        let streamPreview = '';
        let keepaliveTimer = null;
        try {
            const sseHeaders = {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
                'X-Content-Type-Options': 'nosniff',
                'Referrer-Policy': 'strict-origin-when-cross-origin',
                'Access-Control-Expose-Headers': 'X-CPH-Request-Id,X-CPH-Channel,X-CPH-Account,X-CPH-Proxy,X-CPH-Upstream-Model,X-CPH-Sticky,X-CPH-Attempts,X-CPH-Reasoning,X-CPH-Context-Est,X-CPH-Context-Routed',
                ...(cphRequestId ? { 'X-CPH-Request-Id': cphRequestId } : {}),
                'X-CPH-Channel': lease.channelId,
                'X-CPH-Account': encodeURIComponent(lease.account.name),
                'X-CPH-Proxy': encodeURIComponent(proxyLabel),
                'X-CPH-Upstream-Model': encodeURIComponent(lease.outboundModel || lease.upstreamModel),
                'X-CPH-Sticky': lease.stickyHit ? 'hit' : 'miss',
                'X-CPH-Attempts': String(priorAttempts.length + 1),
                ...(lease.contextRouting ? {
                    'X-CPH-Context-Est': String(lease.contextRouting.estimatedInputTokens),
                    'X-CPH-Context-Routed': lease.contextRouting.skippedCount ? `${lease.contextRouting.mode}:skip-${lease.contextRouting.skippedCount}` : lease.contextRouting.mode,
                } : {}),
                ...(effectiveReasoning ? { 'X-CPH-Reasoning': encodeURIComponent(effectiveReasoning) } : {}),
            };
            if (isApiPath) {
                if (reqOrigin && deps.isAllowedAdminOrigin?.(req, reqOrigin)) {
                    sseHeaders['Access-Control-Allow-Origin'] = reqOrigin;
                    sseHeaders['Access-Control-Allow-Credentials'] = 'true';
                    sseHeaders['Vary'] = 'Origin';
                }
            }
            else {
                sseHeaders['Access-Control-Allow-Origin'] = '*';
            }
            reply.hijack();
            try { reply.raw.socket?.setNoDelay?.(true); } catch {}
            const onRawStreamError = () => {
                abortController.abort();
            };
            reply.raw.once('error', onRawStreamError);
            reply.raw.writeHead(200, sseHeaders);
            try { reply.raw.flushHeaders?.(); } catch {}
            let lastWriteAt = Date.now();
            const keepaliveMs = Math.max(0, Math.min(120, Number(keepaliveSec || 0))) * 1000;
            if (keepaliveMs >= 5000) {
                keepaliveTimer = setInterval(() => {
                    if (reply.raw.destroyed || reply.raw.writableEnded || abortController.signal.aborted)
                        return;
                    if (Date.now() - lastWriteAt >= keepaliveMs - 300) {
                        try {
                            reply.raw.write(': keepalive\n\n');
                            lastWriteAt = Date.now();
                        }
                        catch {
                            // ignore write race
                        }
                    }
                }, Math.min(5000, keepaliveMs));
                keepaliveTimer.unref?.();
            }
            for await (const chunk of stream) {
                if (reply.raw.destroyed || abortController.signal.aborted)
                    break;
                streamChunks++;
                lastWriteAt = Date.now();
                if (streamPreview.length < 24000) {
                    streamPreview += String(chunk).slice(0, 24000 - streamPreview.length);
                }
                reply.raw.write(chunk);
            }
            const postSt = getAbortState?.() || {};
            if (!streamErr && postSt.idleStalled) {
                streamStatusCode = 504;
                streamErr = `上游流式输出超过 ${Math.round(idleStallMs / 1000)} 秒无新数据（已触发假死熔断）`;
            }
            else if (!streamErr && postSt.adminAborted) {
                streamAdminAborted = true;
                streamStatusCode = 499;
                streamErr = '请求已被管理员中止';
            }
        }
        catch (err) {
            const st = getAbortState?.() || {};
            if (st.idleStalled || err instanceof StreamIdleTimeoutError || err?.name === 'StreamIdleTimeoutError') {
                streamStatusCode = 504;
                streamErr = err instanceof StreamIdleTimeoutError
                    ? err.message
                    : `上游流式输出超过 ${Math.round(idleStallMs / 1000)} 秒无新数据（已触发假死熔断）`;
            }
            else if (st.adminAborted) {
                streamAdminAborted = true;
                streamStatusCode = 499;
                streamErr = '请求已被管理员中止';
            }
            else if (!st.clientDisconnected && !abortController.signal.aborted) {
                streamStatusCode = Number(err?.statusCode || 502) || 502;
                streamErr = err?.message || String(err);
            }
        }
        finally {
            if (keepaliveTimer) {
                clearInterval(keepaliveTimer);
                keepaliveTimer = null;
            }
            try { reply.raw.off?.('error', onRawStreamError); } catch {}
            deps.router.unregisterInFlightRequest(inFlightId);
            detachPreStreamListeners?.();
            try {
                const finSt = getAbortState?.() || {};
                if (streamErr && !finSt.clientDisconnected && !reply.raw.destroyed && !reply.raw.writableEnded) {
                    const normSseErr = formatGatewayClientError(protocol, streamStatusCode, streamErr, streamErr);
                    if (protocol === 'anthropic') {
                        reply.raw.write(`event: error\ndata: ${JSON.stringify(normSseErr.body)}\n\n`);
                    }
                    else if (protocol === 'responses') {
                        const errCode = normSseErr.body?.error?.code || 'server_error';
                        const errMsg = normSseErr.body?.error?.message || streamErr;
                        reply.raw.write(`event: error\ndata: ${JSON.stringify({ type: 'error', code: errCode, message: errMsg, param: null })}\n\n`);
                        reply.raw.write(`event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { code: errCode, message: errMsg } } })}\n\n`);
                    }
                    else {
                        reply.raw.write(`data: ${JSON.stringify(normSseErr.body)}\n\n`);
                    }
                }
                if (!reply.raw.writableEnded) {
                    reply.raw.end();
                }
            }
            catch {
                // ignore close race
            }
            const totalLatency = Date.now() - startMs;
            const outputTps = computeOutputTps(usageState.output, totalLatency, ttftMs);
            const finalSt = getAbortState?.() || {};
            const wasClientAborted = !streamErr &&
                !streamAdminAborted &&
                !finalSt.idleStalled &&
                Boolean(finalSt.clientDisconnected || abortController.signal.aborted);
            if ((streamErr || wasClientAborted) && !abortController.signal.aborted) {
                try {
                    abortController.abort();
                }
                catch {
                    // ignore abort race
                }
            }
            const finalStatusCode = streamErr ? streamStatusCode : (wasClientAborted ? 499 : 200);
            const finalErrMsg = streamErr || (wasClientAborted ? '客户端中途断开连接' : null);
            const finalTrace = [
                ...priorAttempts,
                {
                    attempt: priorAttempts.length + 1,
                    routeModel: lease.routeTargetModel || lease.upstreamModel,
                    outboundModel: lease.outboundModel || lease.upstreamModel,
                    channelId: lease.channelId,
                    accountId: lease.account.id,
                    accountName: lease.account.name,
                    proxyLabel,
                    statusCode: finalStatusCode,
                    latencyMs: totalLatency,
                    error: finalErrMsg,
                    stickyHit: lease.stickyHit,
                },
            ];
            if (!streamErr && !wasClientAborted && lease.account.lastError) {
                try {
                    deps.accountRepo.update(lease.channelId, lease.account.id, { lastError: null });
                }
                catch {
                    // ignore db write error
                }
            }
            let streamReleaseOutcome;
            if (streamErr) {
                if (isTest || streamAdminAborted) {
                    streamReleaseOutcome = { cancelled: true };
                }
                else {
                    const streamPod = deps.registry?.[lease.channelId];
                    const streamErrKind = streamPod?.classifyChatError?.(streamStatusCode, streamErr) ?? streamPod?.classifyUpstreamError?.(streamStatusCode, streamErr) ?? '';
                    if (streamErrKind === 'content_blocked' || isContextLengthError(streamStatusCode, streamErr)) {
                        streamReleaseOutcome = { cancelled: true, breakSticky: true };
                    }
                    else {
                        const isConcStream = streamErrKind === 'concurrency_limited';
                        const isQuota = !isConcStream && (streamStatusCode === 429 || streamErrKind === 'quota_limited');
                        const isAuth = streamErrKind === 'token_expired';
                        const effKind = streamErrKind || (isQuota ? 'quota_limited' : isAuth ? 'token_expired' : 'transient');
                        const cooldownMs = resolveUpstreamCooldownMs(streamPod, streamStatusCode, streamErr, undefined, effKind, deps.globalSettingsRepo?.get?.());
                        streamReleaseOutcome = {
                            failed: true,
                            is429: isQuota,
                            rateLimited: isQuota || isAuth,
                            transientConcurrency: isConcStream,
                            accountWide: isAuth,
                            authFailure: isAuth,
                            statusCode: streamStatusCode,
                            errKind: effKind,
                            isProxyErr: false,
                            cooldownMs,
                            breakSticky: true,
                            reason: streamErr.slice(0, 120),
                        };
                    }
                }
            }
            else if (wasClientAborted) {
                streamReleaseOutcome = { cancelled: true, clientAborted: true };
            }
            else {
                streamReleaseOutcome = {
                    success: true,
                    latencyMs: totalLatency,
                    ttftMs,
                };
            }
            if (customKeySlot) {
                releaseCustomApiKeySlot(customKeySlot);
            }
            deps.router.releaseLease(lease, streamReleaseOutcome);
            safeRecordRequest({
                channelId: lease.channelId,
                accountId: lease.account.id,
                proxyId: effectiveProxyId !== undefined ? effectiveProxyId : lease.account.proxyId,
                proxyLabel,
                model: requestedModel,
                upstreamModel: lease.upstreamModel,
                routeSource,
                statusCode: finalStatusCode,
                inputTokens: usageState.input,
                outputTokens: usageState.output,
                cachedTokens: usageState.cached,
                latencyMs: totalLatency,
                ttftMs,
                outputTps,
                apiKeyId: apiKey?.id ?? null,
                apiKeyName: keyLabel,
                isTest,
                stickyHit: lease.stickyHit,
                attemptsCount: finalTrace.length,
                creditMultiplier,
                trace: finalTrace,
                disguiseReport,
                _customApiKey: preparedForDebug?.selectedKey || undefined,
                errorMsg: finalErrMsg,
                debugReqJson: shouldCaptureDebug?.(Boolean(finalErrMsg))
                    ? buildRedactedDebugReq(preparedForDebug, inboundForDebug)
                    : null,
                debugResJson: shouldCaptureDebug?.(Boolean(finalErrMsg))
                    ? buildRedactedDebugRes(finalStatusCode, undefined, {
                        streamed: true,
                        chunks: streamChunks,
                        ttftMs,
                        totalLatency,
                        outputTps,
                        reasoningPolicy: effectiveReasoning || 'upstream-default',
                        finishReason: streamCapture?.finishReason || (finalErrMsg ? 'error' : 'stop'),
                        usage: usageState,
                        reconstructed: {
                            text: streamCapture?.text || '',
                            reasoning: streamCapture?.reasoning || '',
                            toolCalls: streamCapture?.toolCalls || [],
                        },
                        error: finalErrMsg,
                        rawStreamPreview: streamPreview,
                    })
                    : null,
            }, apiKey);
        }
    }
    const exposedModelId = (patterns, id, aliases) => matchesAllowedModelList(patterns, id)
        ? id : (aliases || []).map(String).find(alias => matchesAllowedModelList(patterns, alias));
    const getUsableAccountsForModel = (cid, modelHint, accountId, now) => {
        return deps.router.accountsForTarget({channelId: cid, accountId, upstreamModel: modelHint})
            .filter(a => deps.router.isAvailableForModel(a, modelHint, now));
    };
    const isCatalogModelEnabled = (cid, modelHint) => {
        if (cid === 'custom-api')
            return deps.modelRepo.findAnyByModelOrAlias(cid, modelHint)?.enabled !== false;
        const catalog = deps.modelRepo.listByChannel(cid);
        if (!catalog.length)
            return true;
        const mRec = deps.modelRepo.findAnyByModelOrAlias(cid, modelHint) || deps.modelRepo.findNormalizedMatch?.(cid, modelHint, { includeDisabled: true });
        return Boolean(mRec && mRec.enabled !== false);
    };
    const isRouteTargetUsable = (t, allowedCh, now) => {
        if (!t || t.enabled === false)
            return false;
        if (allowedCh && !allowedCh.has(t.channelId))
            return false;
        if (!isCatalogModelEnabled(t.channelId, t.upstreamModel))
            return false;
        return getUsableAccountsForModel(t.channelId, t.upstreamModel, t.accountId, now).length > 0;
    };
    const isChannelModelUsable = (cid, m, now) => {
        if (!m || m.enabled === false)
            return false;
        return getUsableAccountsForModel(cid, m.upstreamId || m.modelId, undefined, now).length > 0;
    };
    // ── 1. Unified Global Smart Router Gateway (/v1/*) ──────────────────
    app.get('/v1/models', async (req, reply) => {
        const auth = authenticateGlobalGateway(req, reply);
        if (!auth.ok)
            return;
        const q = req.query || {};
        const includeChannels = q.includeChannels === '1' || q.includeChannels === 'true' || q.scope === 'all';
        const includeUnusable = q.includeUnusable === '1' || q.includeUnusable === 'true';
        const now = Date.now();
        const seen = new Set();
        const list = [];
        const allowedCh = auth.apiKey && auth.apiKey.allowedChannels.length > 0 ? new Set(auth.apiKey.allowedChannels) : null;
        const allowedModelPats = auth.apiKey && auth.apiKey.allowedModels.length > 0 ? auth.apiKey.allowedModels : null;
        const allRoutes = deps.routerRepo.listAll();
        for (const r of allRoutes) {
            if (!r.enabled)
                continue;
            const candidateTargets = (r.targets || [])
                .filter((t) => t.enabled && (!allowedCh || allowedCh.has(t.channelId)))
                .sort((a, b) => a.priority - b.priority);
            if (candidateTargets.length === 0)
                continue;
            const usableTargets = includeUnusable
                ? candidateTargets
                : candidateTargets.filter((t) => isRouteTargetUsable(t, allowedCh, now));
            if (usableTargets.length === 0)
                continue;
            const exposeId = exposedModelId(allowedModelPats, r.unifiedModel, r.aliases);
            if (!exposeId)
                continue;
            if (!seen.has(exposeId)) {
                seen.add(exposeId);
                let primaryCaps = {};
                for (const t of usableTargets) {
                    const mRec = deps.modelRepo.findAnyByModelOrAlias(t.channelId, t.upstreamModel) || deps.modelRepo.findNormalizedMatch?.(t.channelId, t.upstreamModel);
                    if (mRec && mRec.capabilities) {
                        primaryCaps = mRec.capabilities;
                        break;
                    }
                }
                const resolvedCredits = primaryCaps.credits ?? primaryCaps.creditRatio;
                list.push({
                    id: exposeId,
                    object: 'model',
                    created: Math.floor(r.createdAt / 1000),
                    owned_by: 'zyapi',
                    ...(r.displayName && r.displayName !== r.unifiedModel ? { name: r.displayName, display_name: r.displayName } : {}),
                    ...(resolvedCredits ? { credits: resolvedCredits } : {}),
                    ...(primaryCaps.maxInputTokens ? { max_input_tokens: primaryCaps.maxInputTokens, context_window: primaryCaps.maxInputTokens } : {}),
                    ...(primaryCaps.maxOutputTokens ? { max_output_tokens: primaryCaps.maxOutputTokens } : {}),
                    ...(typeof primaryCaps.vision === 'boolean' ? { supports_images: primaryCaps.vision } : {}),
                    ...(primaryCaps.imageGeneration || primaryCaps.image ? { supports_image_generation: true } : {}),
                    ...(primaryCaps.imageEditing ? { supports_image_editing: true } : {}),
                    ...(primaryCaps.videoGeneration || primaryCaps.video ? { supports_video_generation: true } : {}),
                    ...(typeof primaryCaps.reasoning === 'boolean' ? { supports_reasoning: primaryCaps.reasoning } : {}),
                    ...(typeof primaryCaps.tools === 'boolean' ? { supports_tool_call: primaryCaps.tools } : {}),
                });
            }
        }
        const reservedRouteKeys = new Set();
        for (const r of allRoutes) {
            for (const name of [r.unifiedModel, ...(r.aliases || [])])
                reservedRouteKeys.add(name.trim().toLowerCase());
        }
        // Fall back to scanning channel catalogs with usable accounts when no global routes exist (or caller explicitly asks ?includeChannels=1).
        // Even when global chat routes exist, also surface usable dedicated image/video models (chat === false) from enabled channels so OpenAI clients calling /v1/models discover them automatically.
        const includeAllChannelModels = includeChannels || allRoutes.length === 0 || (list.length === 0 && allRoutes.some((r) => r.enabled));
        for (const cid of CHANNEL_IDS) {
            if (allowedCh && !allowedCh.has(cid))
                continue;
            if (!includeUnusable && !deps.accountRepo.listByChannel(cid).some((a) => a.enabled))
                continue;
            for (const m of deps.modelRepo.listByChannel(cid)) {
                if (!m.enabled)
                    continue;
                const caps = m.capabilities || {};
                const isDedicatedMedia = caps.chat === false && Boolean(caps.imageGeneration || caps.imageEditing || caps.videoGeneration);
                if (!includeAllChannelModels && !isDedicatedMedia)
                    continue;
                if (!includeChannels && reservedRouteKeys.has(String(m.modelId || '').trim().toLowerCase()))
                    continue;
                if (!includeUnusable && !isChannelModelUsable(cid, m, now))
                    continue;
                const aliasMatch = exposedModelId(allowedModelPats, m.modelId, m.aliases);
                if (!aliasMatch || (!includeChannels && reservedRouteKeys.has(aliasMatch.toLowerCase())))
                    continue;
                if (!seen.has(aliasMatch)) {
                    seen.add(aliasMatch);
                    list.push({
                        id: aliasMatch,
                        object: 'model',
                        created: Math.floor(Date.now() / 1000),
                        owned_by: cid,
                        ...(m.displayName && m.displayName !== m.modelId ? { name: m.displayName, display_name: m.displayName } : {}),
                        ...(caps.credits ? { credits: caps.credits } : {}),
                        ...(caps.maxInputTokens ? { max_input_tokens: caps.maxInputTokens, context_window: caps.maxInputTokens } : {}),
                        ...(caps.maxOutputTokens ? { max_output_tokens: caps.maxOutputTokens } : {}),
                        ...(typeof caps.vision === 'boolean' ? { supports_images: caps.vision } : {}),
                        ...(caps.imageGeneration || caps.image ? { supports_image_generation: true } : {}),
                        ...(caps.imageEditing ? { supports_image_editing: true } : {}),
                        ...(caps.videoGeneration || caps.video ? { supports_video_generation: true } : {}),
                        ...(typeof caps.reasoning === 'boolean' ? { supports_reasoning: caps.reasoning } : {}),
                        ...(typeof caps.tools === 'boolean' ? { supports_tool_call: caps.tools } : {}),
                    });
                }
            }
        }
        return { object: 'list', data: list };
    });
    app.get('/v1/models/*', async (req, reply) => {
        const auth = authenticateGlobalGateway(req, reply);
        if (!auth.ok)
            return;
        let targetId = '';
        try {
            targetId = decodeURIComponent(String(req.params['*'] || '')).trim();
        }
        catch {
            return reply.code(400).send(formatProtocolError('openai', 'Invalid URL encoding in model id', 'invalid_request_error'));
        }
        if (!targetId) {
            return reply.code(404).send(formatProtocolError('openai', 'Model not found', 'not_found_error'));
        }
        const allowedCh = auth.apiKey && auth.apiKey.allowedChannels.length > 0 ? new Set(auth.apiKey.allowedChannels) : null;
        const allowedModelPats = auth.apiKey && auth.apiKey.allowedModels.length > 0 ? auth.apiKey.allowedModels : null;
        const { lookupModel: lookupId, suffixReasoningEffort: suffixEffort, clientContextTag } = resolveVirtualModelSuffixes(targetId, () => Boolean(deps.routerRepo.findByModelOrAlias(targetId)) ||
            CHANNEL_IDS.some((cid) => Boolean(deps.modelRepo.findAnyByModelOrAlias(cid, targetId))), (base) => Boolean(deps.routerRepo.findByModelOrAlias(base)) ||
            CHANNEL_IDS.some((cid) => Boolean(deps.modelRepo.findAnyByModelOrAlias(cid, base))) ||
            hasEnabledCustomApiMatch(base));
        if (allowedModelPats && !matchesAllowedModelList(allowedModelPats, targetId, (suffixEffort || clientContextTag) ? lookupId : undefined)) {
            return reply.code(403).send(formatProtocolError('openai', `当前 API Key 未授权查看模型 "${targetId}"`, 'permission_error'));
        }
        const q = req.query || {};
        const includeUnusable = q.includeUnusable === '1' || q.includeUnusable === 'true';
        const now = Date.now();
        const anyRoute = deps.routerRepo.findAnyByModelOrAlias?.(lookupId);
        const includeChannels = q.includeChannels === '1' || q.includeChannels === 'true' || q.scope === 'all';
        if (anyRoute && !anyRoute.enabled && !includeChannels) {
            return reply.code(404).send(formatProtocolError('openai', `模型 "${targetId}" 全局路由已停用`, 'not_found_error'));
        }
        const route = deps.routerRepo.findByModelOrAlias(lookupId);
        if (route && route.enabled) {
            const candidateTargets = [...(route.targets || [])]
                .filter((x) => x.enabled && (!allowedCh || allowedCh.has(x.channelId)))
                .sort((a, b) => a.priority - b.priority);
            const usableTargets = includeUnusable
                ? candidateTargets
                : candidateTargets.filter((t) => isRouteTargetUsable(t, allowedCh, now));
            if (usableTargets.length > 0) {
                let primaryCaps = {};
                for (const t of usableTargets) {
                    const mRec = deps.modelRepo.findAnyByModelOrAlias(t.channelId, t.upstreamModel) || deps.modelRepo.findNormalizedMatch?.(t.channelId, t.upstreamModel);
                    if (mRec?.capabilities) {
                        primaryCaps = mRec.capabilities;
                        break;
                    }
                }
                const resolvedCredits = primaryCaps.credits ?? primaryCaps.creditRatio;
                return {
                    id: exposedModelId(allowedModelPats, route.unifiedModel, [targetId]),
                    object: 'model',
                    created: Math.floor(route.createdAt / 1000),
                    owned_by: 'zyapi',
                    ...(route.displayName && route.displayName !== route.unifiedModel ? { name: route.displayName, display_name: route.displayName } : {}),
                    ...(resolvedCredits ? { credits: resolvedCredits } : {}),
                    ...(primaryCaps.maxInputTokens ? { max_input_tokens: primaryCaps.maxInputTokens, context_window: primaryCaps.maxInputTokens } : {}),
                    ...(primaryCaps.maxOutputTokens ? { max_output_tokens: primaryCaps.maxOutputTokens } : {}),
                    ...(typeof primaryCaps.vision === 'boolean' ? { supports_images: primaryCaps.vision } : {}),
                    ...(primaryCaps.imageGeneration || primaryCaps.image ? { supports_image_generation: true } : {}),
                    ...(primaryCaps.imageEditing ? { supports_image_editing: true } : {}),
                    ...(primaryCaps.videoGeneration || primaryCaps.video ? { supports_video_generation: true } : {}),
                    ...(typeof primaryCaps.reasoning === 'boolean' ? { supports_reasoning: primaryCaps.reasoning } : {}),
                    ...(typeof primaryCaps.tools === 'boolean' ? { supports_tool_call: primaryCaps.tools } : {}),
                };
            }
            if (!includeUnusable) {
                return reply.code(404).send(formatProtocolError('openai', `模型 "${targetId}" 当前无可用账号或处于限速冷却中`, 'not_found_error'));
            }
        }
        for (const cid of CHANNEL_IDS) {
            if (allowedCh && !allowedCh.has(cid))
                continue;
            const m = deps.modelRepo.findAnyByModelOrAlias(cid, lookupId);
            if (m && m.enabled && (includeUnusable || isChannelModelUsable(cid, m, now))) {
                const caps = m.capabilities || {};
                return {
                    id: exposedModelId(allowedModelPats, m.modelId, [targetId]),
                    object: 'model',
                    created: Math.floor(Date.now() / 1000),
                    owned_by: cid,
                    ...(m.displayName && m.displayName !== m.modelId ? { name: m.displayName, display_name: m.displayName } : {}),
                    ...(caps.credits ? { credits: caps.credits } : {}),
                    ...(caps.maxInputTokens ? { max_input_tokens: caps.maxInputTokens, context_window: caps.maxInputTokens } : {}),
                    ...(caps.maxOutputTokens ? { max_output_tokens: caps.maxOutputTokens } : {}),
                    ...(typeof caps.vision === 'boolean' ? { supports_images: caps.vision } : {}),
                    ...(caps.imageGeneration || caps.image ? { supports_image_generation: true } : {}),
                    ...(caps.imageEditing ? { supports_image_editing: true } : {}),
                    ...(caps.videoGeneration || caps.video ? { supports_video_generation: true } : {}),
                    ...(typeof caps.reasoning === 'boolean' ? { supports_reasoning: caps.reasoning } : {}),
                    ...(typeof caps.tools === 'boolean' ? { supports_tool_call: caps.tools } : {}),
                };
            }
        }
        if ((!allowedCh || allowedCh.has('custom-api')) && (includeUnusable ? hasEnabledCustomApiMatch(lookupId, true) : getUsableAccountsForModel('custom-api', lookupId, undefined, now).some(hasCustomApiModelRules))) {
            return {
                id: targetId,
                object: 'model',
                created: Math.floor(Date.now() / 1000),
                owned_by: 'custom-api',
            };
        }
        return reply.code(404).send(formatProtocolError('openai', `模型 "${targetId}" 不存在或已禁用`, 'not_found_error'));
    });
    app.post('/v1/chat/completions', async (req, reply) => {
        const auth = authenticateGlobalGateway(req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'openai', auth });
    });
    app.post('/v1/messages', async (req, reply) => {
        const auth = authenticateGlobalGateway(req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'anthropic', auth });
    });
    app.post('/v1/messages/count_tokens', async (req, reply) => {
        const auth = authenticateGlobalGateway(req, reply);
        if (!auth.ok)
            return;
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        return { input_tokens: estimateAnthropicInputTokens(body) };
    });
    app.post('/v1/messages/cache_touch', async (req, reply) => {
        const auth = authenticateGlobalGateway(req, reply);
        if (!auth.ok)
            return;
        return { type: 'cache_touch', ok: true, touched: true };
    });
    app.post('/v1/responses', async (req, reply) => {
        const auth = authenticateGlobalGateway(req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'responses', auth });
    });
    app.post('/v1/responses/compact', async (req, reply) => {
        const auth = authenticateGlobalGateway(req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'responses', auth, compactionEndpointMode: true });
    });
    app.post('/v1/images/generations', async (req, reply) => {
        const auth = authenticateGlobalGateway(req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'images', auth });
    });
    app.post('/v1/images/edits', async (req, reply) => {
        const auth = authenticateGlobalGateway(req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'images-edits', auth });
    });
    const rawQuerySuffix = (req) => {
        const rawUrl = String(req.url || '');
        const qi = rawUrl.indexOf('?');
        return qi >= 0 ? rawUrl.slice(qi) : '';
    };
    const registerOpenAiExtendedRoutes = (prefix, isChannelScoped) => {
        const handleExtended = async (req, reply, opts) => {
            let forcedChannelId;
            let auth;
            if (isChannelScoped) {
                const cid = String(req.params.channelId || '');
                if (!isChannelId(cid))
                    return reply.code(404).send({ error: `未知专区: ${cid}` });
                auth = enforceChannelKey(cid, req, reply);
                if (!auth.ok)
                    return;
                forcedChannelId = cid;
            }
            else {
                auth = authenticateGlobalGateway(req, reply);
                if (!auth.ok)
                    return;
            }
            await dispatchRequest({
                req,
                reply,
                routeSource: isChannelScoped ? 'channel' : 'global',
                forcedChannelId,
                protocol: opts.protocol,
                upstreamSubpath: opts.upstreamSubpath || '',
                resourceKind: opts.resourceKind || '',
                resourceId: opts.resourceId || '',
                httpMethod: req.method,
                auth,
            });
        };
        app.post(`${prefix}/images/variations`, (req, reply) => handleExtended(req, reply, { protocol: 'images-variations' }));
        app.post(`${prefix}/audio/speech`, (req, reply) => handleExtended(req, reply, { protocol: 'audio-speech' }));
        app.post(`${prefix}/audio/transcriptions`, (req, reply) => handleExtended(req, reply, { protocol: 'audio-transcriptions' }));
        app.post(`${prefix}/audio/translations`, (req, reply) => handleExtended(req, reply, { protocol: 'audio-translations' }));
        app.post(`${prefix}/embeddings`, (req, reply) => handleExtended(req, reply, { protocol: 'embeddings' }));
        app.post(`${prefix}/moderations`, (req, reply) => handleExtended(req, reply, { protocol: 'moderations' }));
        app.post(`${prefix}/rerank`, (req, reply) => handleExtended(req, reply, { protocol: 'rerank' }));
        // Alternate OpenAI-compatible Video Generations API (NewAPI / OneAPI / Kling / Seedance / CogVideoX / Wan)
        app.post(`${prefix}/videos/generations`, (req, reply) => handleExtended(req, reply, { protocol: 'videos-generations', resourceKind: 'videos', upstreamSubpath: rawQuerySuffix(req) }));
        app.get(`${prefix}/videos/generations/:videoId`, (req, reply) => {
            const vid = encodeURIComponent(String(req.params.videoId || ''));
            return handleExtended(req, reply, { protocol: 'videos-generations', resourceKind: 'videos', resourceId: String(req.params.videoId || ''), upstreamSubpath: `/${vid}${rawQuerySuffix(req)}` });
        });
        app.get(`${prefix}/videos/generations/:videoId/content`, (req, reply) => {
            const vid = encodeURIComponent(String(req.params.videoId || ''));
            return handleExtended(req, reply, { protocol: 'videos-generations', resourceKind: 'videos', resourceId: String(req.params.videoId || ''), upstreamSubpath: `/${vid}/content${rawQuerySuffix(req)}` });
        });
        // OpenAI Sora Videos API
        app.post(`${prefix}/videos`, (req, reply) => handleExtended(req, reply, { protocol: 'videos', resourceKind: 'videos', upstreamSubpath: rawQuerySuffix(req) }));
        app.get(`${prefix}/videos`, (req, reply) => handleExtended(req, reply, { protocol: 'videos', resourceKind: 'videos', upstreamSubpath: rawQuerySuffix(req) }));
        app.get(`${prefix}/videos/:videoId`, (req, reply) => {
            const vid = encodeURIComponent(String(req.params.videoId || ''));
            return handleExtended(req, reply, { protocol: 'videos', resourceKind: 'videos', resourceId: String(req.params.videoId || ''), upstreamSubpath: `/${vid}${rawQuerySuffix(req)}` });
        });
        app.delete(`${prefix}/videos/:videoId`, (req, reply) => {
            const vid = encodeURIComponent(String(req.params.videoId || ''));
            return handleExtended(req, reply, { protocol: 'videos', resourceKind: 'videos', resourceId: String(req.params.videoId || ''), upstreamSubpath: `/${vid}${rawQuerySuffix(req)}` });
        });
        app.get(`${prefix}/videos/:videoId/content`, (req, reply) => {
            const vid = encodeURIComponent(String(req.params.videoId || ''));
            return handleExtended(req, reply, { protocol: 'videos', resourceKind: 'videos', resourceId: String(req.params.videoId || ''), upstreamSubpath: `/${vid}/content${rawQuerySuffix(req)}` });
        });
        app.post(`${prefix}/videos/:videoId/remix`, (req, reply) => {
            const vid = encodeURIComponent(String(req.params.videoId || ''));
            return handleExtended(req, reply, { protocol: 'videos', resourceKind: 'videos', resourceId: String(req.params.videoId || ''), upstreamSubpath: `/${vid}/remix${rawQuerySuffix(req)}` });
        });
        // OpenAI Files API
        app.post(`${prefix}/files`, (req, reply) => handleExtended(req, reply, { protocol: 'files', resourceKind: 'files', upstreamSubpath: rawQuerySuffix(req) }));
        app.get(`${prefix}/files`, (req, reply) => handleExtended(req, reply, { protocol: 'files', resourceKind: 'files', upstreamSubpath: rawQuerySuffix(req) }));
        app.get(`${prefix}/files/:fileId`, (req, reply) => {
            const fid = encodeURIComponent(String(req.params.fileId || ''));
            return handleExtended(req, reply, { protocol: 'files', resourceKind: 'files', resourceId: String(req.params.fileId || ''), upstreamSubpath: `/${fid}${rawQuerySuffix(req)}` });
        });
        app.delete(`${prefix}/files/:fileId`, (req, reply) => {
            const fid = encodeURIComponent(String(req.params.fileId || ''));
            return handleExtended(req, reply, { protocol: 'files', resourceKind: 'files', resourceId: String(req.params.fileId || ''), upstreamSubpath: `/${fid}${rawQuerySuffix(req)}` });
        });
        app.get(`${prefix}/files/:fileId/content`, (req, reply) => {
            const fid = encodeURIComponent(String(req.params.fileId || ''));
            return handleExtended(req, reply, { protocol: 'files', resourceKind: 'files', resourceId: String(req.params.fileId || ''), upstreamSubpath: `/${fid}/content${rawQuerySuffix(req)}` });
        });
        // OpenAI Responses resource endpoints (retrieve / delete / cancel / input_items)
        app.get(`${prefix}/responses/:responseId`, (req, reply) => {
            const rid = encodeURIComponent(String(req.params.responseId || ''));
            return handleExtended(req, reply, { protocol: 'responses-resource', resourceKind: 'responses', resourceId: String(req.params.responseId || ''), upstreamSubpath: `/${rid}${rawQuerySuffix(req)}` });
        });
        app.delete(`${prefix}/responses/:responseId`, (req, reply) => {
            const rid = encodeURIComponent(String(req.params.responseId || ''));
            return handleExtended(req, reply, { protocol: 'responses-resource', resourceKind: 'responses', resourceId: String(req.params.responseId || ''), upstreamSubpath: `/${rid}${rawQuerySuffix(req)}` });
        });
        app.post(`${prefix}/responses/:responseId/cancel`, (req, reply) => {
            const rid = encodeURIComponent(String(req.params.responseId || ''));
            return handleExtended(req, reply, { protocol: 'responses-resource', resourceKind: 'responses', resourceId: String(req.params.responseId || ''), upstreamSubpath: `/${rid}/cancel${rawQuerySuffix(req)}` });
        });
        app.get(`${prefix}/responses/:responseId/input_items`, (req, reply) => {
            const rid = encodeURIComponent(String(req.params.responseId || ''));
            return handleExtended(req, reply, { protocol: 'responses-resource', resourceKind: 'responses', resourceId: String(req.params.responseId || ''), upstreamSubpath: `/${rid}/input_items${rawQuerySuffix(req)}` });
        });
    };
    registerOpenAiExtendedRoutes('/v1', false);
    // ── 2. Real-Pipeline Interactive Model Tester (Admin Console API) ───
    const ALLOWED_TEST_PROTOCOLS = new Set([
        'openai',
        'anthropic',
        'responses',
        'images',
        'images-edits',
        'images-variations',
        'videos',
        'videos-generations',
    ]);
    const testModel = async (req, reply, analysisOnly = false) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const rawChannel = body.channelId ? String(body.channelId).trim() : '';
        const forcedChannelId = rawChannel && isChannelId(rawChannel) ? rawChannel : undefined;
        const pinnedAccountId = body.accountId ? String(body.accountId).trim() : undefined;
        if (pinnedAccountId && !forcedChannelId) {
            return reply.code(400).send({ error: '指定测试账号 accountId 时必须同时提供有效的 channelId' });
        }
        const rawProto = String(body.protocol || 'openai').trim();
        const protocol = ALLOWED_TEST_PROTOCOLS.has(rawProto) ? rawProto : 'openai';
        // Strip admin control fields from multipart & non-chat payloads so strict upstream APIs (OpenAI Images/Videos) never reject them
        if (NON_CHAT_PROTOCOLS.has(protocol)) {
            if (Array.isArray(req._multipartParts)) {
                req._multipartParts = req._multipartParts.filter((p) => p && p.name !== 'channelId' && p.name !== 'accountId' && p.name !== 'protocol');
            }
            if (req.body && typeof req.body === 'object') {
                const cleanBody = { ...req.body };
                delete cleanBody.channelId;
                delete cleanBody.accountId;
                delete cleanBody.protocol;
                req.body = cleanBody;
            }
        }
        const isVideoProto = protocol === 'videos' || protocol === 'videos-generations';
        await dispatchRequest({
            req,
            reply,
            routeSource: 'test',
            analysisOnly,
            forcedChannelId,
            pinnedAccountId,
            ignoreModelGate: true,
            isTest: true,
            protocol,
            ...(isVideoProto ? { resourceKind: 'videos', httpMethod: 'POST' } : {}),
            auth: { ok: true, apiKey: null, keyLabel: '控制台实测' },
        });
    };
    app.post('/api/test-model', testModel);
    app.get('/api/test-video/:videoId', async (req, reply) => {
        const videoId = String(req.params.videoId || '').trim();
        if (!videoId)
            return reply.code(400).send({ error: '缺少 videoId' });
        const q = req.query || {};
        const rawChannel = q.channelId ? String(q.channelId).trim() : '';
        const forcedChannelId = rawChannel && isChannelId(rawChannel) ? rawChannel : undefined;
        const pinnedAccountId = q.accountId ? String(q.accountId).trim() : undefined;
        const protocol = q.endpoint === 'videos-generations' ? 'videos-generations' : 'videos';
        await dispatchRequest({
            req,
            reply,
            routeSource: 'test',
            forcedChannelId,
            pinnedAccountId,
            ignoreModelGate: true,
            isTest: true,
            protocol,
            resourceKind: 'videos',
            resourceId: videoId,
            upstreamSubpath: `/${encodeURIComponent(videoId)}`,
            httpMethod: 'GET',
            auth: { ok: true, apiKey: null, keyLabel: '控制台实测' },
        });
    });
    app.get('/api/test-video/:videoId/content', async (req, reply) => {
        const videoId = String(req.params.videoId || '').trim();
        if (!videoId)
            return reply.code(400).send({ error: '缺少 videoId' });
        const q = req.query || {};
        const rawChannel = q.channelId ? String(q.channelId).trim() : '';
        const forcedChannelId = rawChannel && isChannelId(rawChannel) ? rawChannel : undefined;
        const pinnedAccountId = q.accountId ? String(q.accountId).trim() : undefined;
        const protocol = q.endpoint === 'videos-generations' ? 'videos-generations' : 'videos';
        await dispatchRequest({
            req,
            reply,
            routeSource: 'test',
            forcedChannelId,
            pinnedAccountId,
            ignoreModelGate: true,
            isTest: true,
            protocol,
            resourceKind: 'videos',
            resourceId: videoId,
            upstreamSubpath: `/${encodeURIComponent(videoId)}/content`,
            httpMethod: 'GET',
            auth: { ok: true, apiKey: null, keyLabel: '控制台实测' },
        });
    });
    // ── 3. Backward-Compatible Channel Routes (/:channelId/v1/*) ────────
    app.get('/:channelId/v1/models', async (req, reply) => {
        const cid = String(req.params.channelId || '');
        if (!isChannelId(cid))
            return reply.code(404).send({ error: `未知专区: ${cid}` });
        const auth = enforceChannelKey(cid, req, reply);
        if (!auth.ok)
            return;
        if (auth.apiKey &&
            auth.apiKey.allowedChannels.length > 0 &&
            !auth.apiKey.allowedChannels.includes(cid)) {
            return reply
                .code(403)
                .send(formatProtocolError('openai', `当前 API Key (${auth.apiKey.name}) 未授权访问专区 "${cid}"`, 'permission_error'));
        }
        const allowedModelPats = auth.apiKey && auth.apiKey.allowedModels.length > 0 ? auth.apiKey.allowedModels : null;
        const q = req.query || {};
        const includeUnusable = q.includeUnusable === '1' || q.includeUnusable === 'true';
        const now = Date.now();
        const models = deps.modelRepo
            .listByChannel(cid)
            .filter(m => m.enabled && (includeUnusable || isChannelModelUsable(cid, m, now)))
            .map(m => ({ m, id: exposedModelId(allowedModelPats, m.modelId, m.aliases) }))
            .filter(item => item.id);
        return {
            object: 'list',
            data: models.map(({ m, id }) => {
                const caps = m.capabilities || {};
                return {
                    id,
                    object: 'model',
                    owned_by: cid,
                    ...(m.displayName && m.displayName !== m.modelId ? { name: m.displayName, display_name: m.displayName } : {}),
                    ...(caps.credits ? { credits: caps.credits } : {}),
                    ...(caps.maxInputTokens ? { max_input_tokens: caps.maxInputTokens, context_window: caps.maxInputTokens } : {}),
                    ...(caps.maxOutputTokens ? { max_output_tokens: caps.maxOutputTokens } : {}),
                    ...(typeof caps.vision === 'boolean' ? { supports_images: caps.vision } : {}),
                    ...(caps.imageGeneration || caps.image ? { supports_image_generation: true } : {}),
                    ...(caps.imageEditing ? { supports_image_editing: true } : {}),
                    ...(caps.videoGeneration || caps.video ? { supports_video_generation: true } : {}),
                    ...(typeof caps.reasoning === 'boolean' ? { supports_reasoning: caps.reasoning } : {}),
                    ...(typeof caps.tools === 'boolean' ? { supports_tool_call: caps.tools } : {}),
                };
            }),
        };
    });
    app.get('/:channelId/v1/models/*', async (req, reply) => {
        const cid = String(req.params.channelId || '');
        if (!isChannelId(cid))
            return reply.code(404).send({ error: `未知专区: ${cid}` });
        const auth = enforceChannelKey(cid, req, reply);
        if (!auth.ok)
            return;
        if (auth.apiKey && auth.apiKey.allowedChannels.length > 0 && !auth.apiKey.allowedChannels.includes(cid)) {
            return reply.code(403).send(formatProtocolError('openai', `当前 API Key (${auth.apiKey.name}) 未授权访问专区 "${cid}"`, 'permission_error'));
        }
        let targetId = '';
        try {
            targetId = decodeURIComponent(String(req.params['*'] || '')).trim();
        }
        catch {
            return reply.code(400).send(formatProtocolError('openai', 'Invalid URL encoding in model id', 'invalid_request_error'));
        }
        const allowedModelPats = auth.apiKey && auth.apiKey.allowedModels.length > 0 ? auth.apiKey.allowedModels : null;
        const { lookupModel: lookupId, suffixReasoningEffort: suffixEffort, clientContextTag } = resolveVirtualModelSuffixes(targetId, () => Boolean(deps.modelRepo.findAnyByModelOrAlias(cid, targetId)), (base) => Boolean(deps.modelRepo.findAnyByModelOrAlias(cid, base)) ||
            (cid === 'custom-api' && hasEnabledCustomApiMatch(base)));
        if (allowedModelPats && !matchesAllowedModelList(allowedModelPats, targetId, (suffixEffort || clientContextTag) ? lookupId : undefined)) {
            return reply.code(403).send(formatProtocolError('openai', `当前 API Key 未授权查看模型 "${targetId}"`, 'permission_error'));
        }
        const q = req.query || {};
        const includeUnusable = q.includeUnusable === '1' || q.includeUnusable === 'true';
        const now = Date.now();
        const m = deps.modelRepo.findAnyByModelOrAlias(cid, lookupId);
        if (!m || !m.enabled || (!includeUnusable && !isChannelModelUsable(cid, m, now))) {
            if (!m && cid === 'custom-api' && (includeUnusable ? hasEnabledCustomApiMatch(lookupId) : getUsableAccountsForModel('custom-api', lookupId, undefined, now).length > 0)) {
                return {
                    id: targetId,
                    object: 'model',
                    created: Math.floor(Date.now() / 1000),
                    owned_by: 'custom-api',
                };
            }
            return reply.code(404).send(formatProtocolError('openai', `模型 "${targetId}" 在专区 [${cid}] 中不存在、已禁用或无可用账号`, 'not_found_error'));
        }
        const caps = m.capabilities || {};
        return {
            id: exposedModelId(allowedModelPats, m.modelId, [targetId]),
            object: 'model',
            owned_by: cid,
            ...(m.displayName && m.displayName !== m.modelId ? { name: m.displayName, display_name: m.displayName } : {}),
            ...(caps.credits ? { credits: caps.credits } : {}),
            ...(caps.maxInputTokens ? { max_input_tokens: caps.maxInputTokens, context_window: caps.maxInputTokens } : {}),
            ...(caps.maxOutputTokens ? { max_output_tokens: caps.maxOutputTokens } : {}),
            ...(typeof caps.vision === 'boolean' ? { supports_images: caps.vision } : {}),
            ...(caps.imageGeneration || caps.image ? { supports_image_generation: true } : {}),
            ...(caps.imageEditing ? { supports_image_editing: true } : {}),
            ...(caps.videoGeneration || caps.video ? { supports_video_generation: true } : {}),
            ...(typeof caps.reasoning === 'boolean' ? { supports_reasoning: caps.reasoning } : {}),
            ...(typeof caps.tools === 'boolean' ? { supports_tool_call: caps.tools } : {}),
        };
    });
    app.post('/:channelId/v1/chat/completions', async (req, reply) => {
        const cid = String(req.params.channelId || '');
        if (!isChannelId(cid))
            return reply.code(404).send({ error: `未知专区: ${cid}` });
        const auth = enforceChannelKey(cid, req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'openai', auth });
    });
    app.post('/:channelId/v1/messages', async (req, reply) => {
        const cid = String(req.params.channelId || '');
        if (!isChannelId(cid))
            return reply.code(404).send({ error: `未知专区: ${cid}` });
        const auth = enforceChannelKey(cid, req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'anthropic', auth });
    });
    app.post('/:channelId/v1/messages/count_tokens', async (req, reply) => {
        const cid = String(req.params.channelId || '');
        if (!isChannelId(cid))
            return reply.code(404).send({ error: `未知专区: ${cid}` });
        const auth = enforceChannelKey(cid, req, reply);
        if (!auth.ok)
            return;
        if (auth.apiKey && auth.apiKey.allowedChannels.length > 0 && !auth.apiKey.allowedChannels.includes(cid)) {
            return reply.code(403).send(formatProtocolError('anthropic', `当前 API Key (${auth.apiKey.name}) 未授权访问专区 "${cid}"`, 'permission_error'));
        }
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        return { input_tokens: estimateAnthropicInputTokens(body) };
    });
    app.post('/:channelId/v1/messages/cache_touch', async (req, reply) => {
        const cid = String(req.params.channelId || '');
        if (!isChannelId(cid))
            return reply.code(404).send({ error: `未知专区: ${cid}` });
        const auth = enforceChannelKey(cid, req, reply);
        if (!auth.ok)
            return;
        if (auth.apiKey && auth.apiKey.allowedChannels.length > 0 && !auth.apiKey.allowedChannels.includes(cid)) {
            return reply.code(403).send(formatProtocolError('anthropic', `当前 API Key (${auth.apiKey.name}) 未授权访问专区 "${cid}"`, 'permission_error'));
        }
        return { type: 'cache_touch', ok: true, touched: true };
    });
    app.post('/:channelId/v1/responses', async (req, reply) => {
        const cid = String(req.params.channelId || '');
        if (!isChannelId(cid))
            return reply.code(404).send({ error: `未知专区: ${cid}` });
        const auth = enforceChannelKey(cid, req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'responses', auth });
    });
    app.post('/:channelId/v1/responses/compact', async (req, reply) => {
        const cid = String(req.params.channelId || '');
        if (!isChannelId(cid))
            return reply.code(404).send({ error: `未知专区: ${cid}` });
        const auth = enforceChannelKey(cid, req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'responses', auth, compactionEndpointMode: true });
    });
    app.post('/:channelId/v1/images/generations', async (req, reply) => {
        const cid = String(req.params.channelId || '');
        if (!isChannelId(cid))
            return reply.code(404).send({ error: `未知专区: ${cid}` });
        const auth = enforceChannelKey(cid, req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'images', auth });
    });
    app.post('/:channelId/v1/images/edits', async (req, reply) => {
        const cid = String(req.params.channelId || '');
        if (!isChannelId(cid))
            return reply.code(404).send({ error: `未知专区: ${cid}` });
        const auth = enforceChannelKey(cid, req, reply);
        if (!auth.ok)
            return;
        await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'images-edits', auth });
    });
    registerOpenAiExtendedRoutes('/:channelId/v1', true);
    return (req, reply) => testModel(req, reply, true);
}
