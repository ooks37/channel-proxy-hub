import crypto from 'node:crypto';
import { isOfficialAnthropicEndpoint, openAiChatToAnthropicBody, sanitizeNativeResponsesBody, sanitizeThirdPartyAnthropicBeta, sanitizeThirdPartyAnthropicBody } from '../../core/protocol/canonical.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';

export const OPENCODE_DEFAULT_BASE_URL = 'https://opencode.ai/zen/v1';

// ── Local opencode2api engine (Go binary) ───────────────────────────────────
// Requests in engine mode are sent to a loopback opencode2api instance, which
// owns the official-client camouflage: Bun/TLS ClientHello, OpenCode 1.x/2.x
// User-Agent, x-opencode-* session headers, official system prompt/toolset
// injection, client-tool renaming and stream restoration. The hub keeps its
// routing, key pool, logging and admin UI; only the final egress hop moves.
export const OPENCODE_ENGINE_DEFAULT_BASE_URL = 'http://127.0.0.1:18080/v1';
const ENGINE_KEY_PLACEHOLDER = 'opencode-engine-no-key';
const ENGINE_REJECTED = new Set(['', 'public', 'anonymous', 'anon', 'free']);

export function isOpenCodeEngineAccount(account) {
    const c = account?.credentials || {};
    return c.engineMode === 'opencode2api' || c.transport === 'opencode2api' || c.useLocalEngine === true;
}

export function assertValidOpenCodeEngineKey(rawKey) {
    const clean = String(rawKey || '').trim().replace(/^Bearer\s+/i, '').trim();
    if (!clean || ENGINE_REJECTED.has(clean.toLowerCase()) || clean.length < 8) {
        throw new Error('本地引擎模式需要填写 opencode2api server_key（在引擎 config.json 的 server_keys 中配置）');
    }
    return clean;
}

export function normalizeOpenCodeEngineBaseUrl(rawBaseUrl) {
    let s = String(rawBaseUrl || OPENCODE_ENGINE_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    if (!s)
        return OPENCODE_ENGINE_DEFAULT_BASE_URL;
    // Allow either the API root (…/v1) or the bare engine origin (127.0.0.1:18080)
    if (!/\/v1$/i.test(s))
        s = `${s}/v1`;
    return s;
}

export function openCodeEngineProtocol(protocol) {
    // The engine speaks the same four protocols the upstream does; the hub's
    // canonical request is mapped to the engine's OpenAI-compatible surface.
    if (protocol === 'anthropic-messages')
        return 'anthropic-messages';
    if (protocol === 'openai-responses')
        return 'openai-responses';
    if (protocol === 'google-gemini')
        return 'google-gemini';
    return 'openai-chat';
}

export function buildOpenCodeEngineUrl(baseUrl, protocol, model = '', stream = true) {
    const root = normalizeOpenCodeEngineBaseUrl(baseUrl);
    if (protocol === 'anthropic-messages')
        return `${root}/messages`;
    if (protocol === 'openai-responses')
        return `${root}/responses`;
    if (protocol === 'google-gemini') {
        const cleanModel = encodeURIComponent(String(model || '').trim().replace(/^opencode\//i, ''));
        return stream
            ? `${root}/models/${cleanModel}:streamGenerateContent?alt=sse`
            : `${root}/models/${cleanModel}:generateContent`;
    }
    return `${root}/chat/completions`;
}

// ── Official OpenCode 1.x client identity (direct mode) ────────────────────
// Constants captured from the official opencode 1.19.3 release by opencode2api
// (internal/httpx/client.go): the AI-SDK User-Agent per wire protocol, the Bun
// runtime version, and the canonical session/msg-id encodings the Zen free-tier
// gate fingerprints (ses_ + descending timestamp + base62).
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';
import { getDynamicRuntimeVersion } from '../../core/disguise/protocol-sync-manager.js';
export const OPENCODE_V1_CLIENT_VERSION = '2.6.7';
export const OPENCODE_V1_BUN_VERSION = '1.4.4';
export const OPENCODE_AI_SDK_UTILS_VERSION = '5.0.99';
export const OPENCODE_V1_SDK_BY_PROTOCOL = {
    'openai-chat': OPENCODE_AI_SDK_UTILS_VERSION,
    'google-gemini': OPENCODE_AI_SDK_UTILS_VERSION,
    'openai-responses': OPENCODE_AI_SDK_UTILS_VERSION,
    'anthropic-messages': OPENCODE_AI_SDK_UTILS_VERSION,
};
// Input limits measured against the live upstream (2026-11-28, token-boundary
// probes through the engine): the catalog metadata for these models is stale.
const OPENCODE_EMPIRICAL_INPUT_LIMITS = {
    'deepseek-v4.1-flash-free': 316160, // accepts 316,159 / rejects 316,955 (= 348,160 ctx - 32,000 output)
};

const OPENCODE_BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const OPENCODE_SESSION_SHAPE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const OPENCODE_DESCENDING_SHAPE = /^[0-9a-f]{9}f[c-f][0-9a-f]$/;
const openCodeBootNonce = crypto.randomBytes(16);

function openCodeBase62Random(length) {
    const buf = crypto.randomBytes(length);
    let out = '';
    for (const b of buf) out += OPENCODE_BASE62[b % 62];
    return out;
}

function openCodeBase62Fixed(bytes, width) {
    let n = 0n;
    for (const b of bytes) n = (n << 8n) | BigInt(b);
    let out = '';
    for (let i = 0; i < width; i++) {
        out = OPENCODE_BASE62[Number(n % 62n)] + out;
        n /= 62n;
    }
    return out;
}

function openCodeDescendingTimePart(nowMs, hash6) {
    // Official Identifier.descending(): 48-bit ~(ts_ms<<12|counter); the free
    // tier accepts counters 1-63, so counter 1 (low 12 hex digits ffe).
    const windowMs = 30 * 24 * 3600 * 1000;
    const offset = (((hash6[0] << 24) | (hash6[1] << 16) | (hash6[2] << 8) | hash6[3]) >>> 0) % windowMs;
    const base = Math.floor(nowMs / 86400000) * 86400000 - offset;
    const current = (BigInt(base) << 12n) | 1n;
    return (~current & 0xFFFFFFFFFFFFn).toString(16).padStart(12, '0');
}

export function isOpenCodeOfficialSessionId(signal) {
    return OPENCODE_SESSION_SHAPE.test(signal) && OPENCODE_DESCENDING_SHAPE.test(signal.slice(4, 16));
}

export function openCodeCanonicalSessionId(signal, scope = '') {
    if (typeof signal === 'string' && isOpenCodeOfficialSessionId(signal)) return signal;
    const h = crypto.createHash('sha256');
    h.update('ses\x00');
    h.update(openCodeBootNonce);
    h.update('\x00');
    h.update(scope ? `${scope}\x00${String(signal)}` : String(signal));
    const sum = h.digest();
    return 'ses_' + openCodeDescendingTimePart(Date.now(), sum.subarray(0, 6)) + openCodeBase62Fixed(sum.subarray(6, 16), 14);
}

let openCodeMsgClock = { last: 0, counter: 0 };
export function openCodeAscendingMsgId(nowMs = Date.now()) {
    if (nowMs !== openCodeMsgClock.last) {
        openCodeMsgClock = { last: nowMs, counter: 0 };
    }
    openCodeMsgClock.counter += 1;
    const value = (BigInt(nowMs) << 12n) | BigInt(openCodeMsgClock.counter);
    const hex = value.toString(16).padStart(12, '0').slice(-12);
    return 'msg_' + hex + openCodeBase62Random(14);
}

export function openCodeV1ModelUserAgent(protocol) {
    const fallbackSdk = OPENCODE_V1_SDK_BY_PROTOCOL[protocol] || OPENCODE_AI_SDK_UTILS_VERSION;
    const sdk = getDynamicClientVersion('aiSdkUtils', fallbackSdk);
    const bun = getDynamicRuntimeVersion('opencode', 'bun', OPENCODE_V1_BUN_VERSION);
    return `opencode/${getDynamicClientVersion('opencode', OPENCODE_V1_CLIENT_VERSION)} ai-sdk/provider-utils/${sdk} runtime/bun/${bun}`;
}

function openCodeConversationSeed(body) {
    try {
        const parts = [];
        const msgs = Array.isArray(body?.messages) ? body.messages : [];
        for (const m of msgs) {
            if (!m || typeof m !== 'object') continue;
            const role = String(m.role || '');
            if (role === 'system' || role === 'developer') { parts.push(m.content); continue; }
            if (role === 'user') { parts.push(m.content); break; }
        }
        return parts.length > 0 ? JSON.stringify(parts) : '';
    }
    catch { return ''; }
}

function openCodeV1IdentityHeaders(accountId, upstreamProto, body, clientHeaders) {
    const clientSession = String(clientHeaders?.['x-opencode-session'] || clientHeaders?.['x-opencode-session-id'] || clientHeaders?.['x-session-id'] || clientHeaders?.['x-session-affinity'] || '').trim();
    const metaSession = typeof body?.metadata?.session_id === 'string' ? body.metadata.session_id.trim() : '';
    const seed = clientSession || metaSession || openCodeConversationSeed(body);
    const session = openCodeCanonicalSessionId(seed || crypto.randomUUID(), String(accountId || ''));
    const clientProject = String(clientHeaders?.['x-opencode-project'] || '').trim();
    const project = /^[0-9a-f]{40}$/.test(clientProject) ? clientProject : crypto.randomBytes(20).toString('hex');
    const headers = {
        Accept: '*/*',
        'User-Agent': openCodeV1ModelUserAgent(upstreamProto),
        'x-opencode-client': 'cli',
        'x-opencode-session': session,
        'x-opencode-session-id': session,
        'x-opencode-request': openCodeAscendingMsgId(),
        'x-opencode-project': project,
    };
    const parent = String(clientHeaders?.['x-parent-session-id'] || '').trim();
    if (isOpenCodeOfficialSessionId(parent)) {
        headers['x-opencode-parent-session-id'] = parent;
        headers['x-parent-session-id'] = parent;
    }
    return headers;
}

export function buildOpenCodeEngineHeaders(apiKey, protocol) {
    const cleanKey = assertValidOpenCodeEngineKey(apiKey);
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': openCodeV1ModelUserAgent(protocol),
    };
    if (protocol === 'anthropic-messages') {
        headers['x-api-key'] = cleanKey;
        headers['anthropic-version'] = '2023-06-01';
    }
    else if (protocol === 'google-gemini') {
        headers['x-goog-api-key'] = cleanKey;
    }
    else {
        headers.Authorization = `Bearer ${cleanKey}`;
    }
    return headers;
}


const REJECTED_PLACEHOLDER_KEYS = new Set([
    'public',
    'free',
    'anonymous',
    'anon',
    'none',
    'null',
    'undefined',
    'demo',
]);

// Runtime map populated from official GET /zen/v1/models recommended_api metadata
const MODEL_PROTOCOL_CACHE = new Map();

export function assertValidOpenCodeApiKey(rawKey) {
    const clean = String(rawKey || '').trim().replace(/^Bearer\s+/i, '').trim();
    if (!clean) {
        throw new Error('OpenCode Zen 渠道必须填写从 https://opencode.ai/console 获取的官方 API Key');
    }
    if (clean.length < 8 || REJECTED_PLACEHOLDER_KEYS.has(clean.toLowerCase())) {
        throw new Error('不支持空白或占位 Key，请填写您在 OpenCode Console 创建的有效官方 API Key');
    }
    return clean;
}

export function normalizeOpenCodeBaseUrl(rawBaseUrl) {
    const s = String(rawBaseUrl || OPENCODE_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    if (!s)
        return OPENCODE_DEFAULT_BASE_URL;
    return s
        .replace(/\/models\/[^/]+:(?:streamGenerateContent|generateContent)(?:\?.*)?$/i, '')
        .replace(/\/(chat\/completions|messages|responses|models)$/i, '');
}

function normalizeOpenAiReasoningEffort(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || s === 'auto' || s === 'default')
        return '';
    if (s === 'none' || s === 'off' || s === 'disabled')
        return 'none';
    if (s === 'max')
        return 'high';
    if (s === 'minimal' || s === 'low' || s === 'medium' || s === 'high' || s === 'xhigh')
        return s;
    return s;
}

export function mapRecommendedApiToProtocol(recommendedApi, apiObj) {
    const rec = String(recommendedApi || '').trim().toLowerCase();
    if (rec === 'messages')
        return 'anthropic-messages';
    if (rec === 'responses')
        return 'openai-responses';
    if (rec === 'interactions' || rec === 'generate-content')
        return 'google-gemini';
    if (rec === 'chat-completions')
        return 'openai-chat';
    if (apiObj && typeof apiObj === 'object') {
        if (apiObj.messages)
            return 'anthropic-messages';
        if (apiObj.responses)
            return 'openai-responses';
        if (apiObj['generate-content'] || apiObj.interactions)
            return 'google-gemini';
        if (apiObj['chat-completions'])
            return 'openai-chat';
    }
    return '';
}

export function resolveOpenCodeProtocol(modelId, explicitProtocol) {
    const ov = String(explicitProtocol || 'auto').trim().toLowerCase();
    if (ov === 'openai-chat' || ov === 'anthropic-messages' || ov === 'openai-responses' || ov === 'google-gemini') {
        return ov;
    }
    const low = String(modelId || '').trim().toLowerCase().replace(/^opencode\//i, '');
    if (low && MODEL_PROTOCOL_CACHE.has(low)) {
        return MODEL_PROTOCOL_CACHE.get(low);
    }
    if (/^(?:anthropic\/)?claude[-_.]/.test(low)) {
        return 'anthropic-messages';
    }
    if (/^(?:qwen\/)?qwen3\.(?:5|6)-plus\b/.test(low) || /^(?:qwen\/)?qwen3\.8-flash\b/.test(low)) {
        return 'anthropic-messages';
    }
    if (/^(?:openai\/)?(?:gpt-[5-9]|codex)/.test(low) || /^(?:x-ai\/)?grok[-_.]/.test(low) || /^(?:muse\/)?muse[-_.]/.test(low)) {
        return 'openai-responses';
    }
    if (/^(?:google\/)?gemini[-_.]/.test(low)) {
        return 'google-gemini';
    }
    return 'openai-chat';
}

export function buildOpenCodeEndpointUrl(baseUrl, kind, model = '', stream = true) {
    let root = normalizeOpenCodeBaseUrl(baseUrl);
    // If user explicitly configured /inference/<provider>/v1, transparently switch provider segment for cross-protocol models
    if (/\/inference\/(?:openai|anthropic|google)\/v1(?:beta)?$/i.test(root)) {
        const origin = root.replace(/\/inference\/(?:openai|anthropic|google)\/v1(?:beta)?$/i, '');
        if (kind === 'anthropic-messages')
            root = `${origin}/inference/anthropic/v1`;
        else if (kind === 'google-gemini')
            root = `${origin}/inference/google/v1beta`;
        else if (kind === 'openai-chat' || kind === 'openai-responses')
            root = `${origin}/inference/openai/v1`;
        else if (kind === 'models')
            root = `${origin}/zen/v1`;
    }
    if (kind === 'models')
        return `${root}/models`;
    if (kind === 'anthropic-messages')
        return `${root}/messages`;
    if (kind === 'openai-responses')
        return `${root}/responses`;
    if (kind === 'google-gemini') {
        const cleanModel = encodeURIComponent(String(model || '').trim().replace(/^opencode\//i, ''));
        return stream
            ? `${root}/models/${cleanModel}:streamGenerateContent?alt=sse`
            : `${root}/models/${cleanModel}:generateContent`;
    }
    return `${root}/chat/completions`;
}

export function buildOpenCodeHeaders(apiKey, protocol, clientHeaders, orgId) {
    const cleanKey = assertValidOpenCodeApiKey(apiKey);
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': openCodeV1ModelUserAgent(protocol),
    };
    if (protocol === 'anthropic-messages') {
        headers['x-api-key'] = cleanKey;
        headers['anthropic-version'] = '2023-06-01';
        const cleanBeta = sanitizeThirdPartyAnthropicBeta(clientHeaders?.['anthropic-beta']);
        if (cleanBeta) {
            headers['anthropic-beta'] = cleanBeta;
        }
    }
    else if (protocol === 'google-gemini') {
        headers['x-goog-api-key'] = cleanKey;
    }
    else {
        headers.Authorization = `Bearer ${cleanKey}`;
    }
    const cleanOrg = String(orgId || '').trim();
    if (cleanOrg) {
        headers['x-opencode-org-id'] = cleanOrg;
    }
    return headers;
}

function openAiChatToResponsesBody(chatBody, model, stream) {
    const messages = Array.isArray(chatBody?.messages) ? sanitizeToolHistory(chatBody.messages).messages : [];
    const sysParts = [];
    const input = [];
    for (const m of messages) {
        if (!m || typeof m !== 'object')
            continue;
        const role = String(m.role || 'user');
        if (role === 'system' || role === 'developer') {
            if (typeof m.content === 'string' && m.content.trim()) {
                sysParts.push(m.content);
            }
            else if (Array.isArray(m.content)) {
                const txt = m.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
                if (txt.trim())
                    sysParts.push(txt);
            }
            continue;
        }
        if (role === 'tool') {
            input.push({
                type: 'function_call_output',
                call_id: String(m.tool_call_id || `call_${crypto.randomBytes(4).toString('hex')}`),
                output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
            });
            continue;
        }
        if (role === 'assistant') {
            const parts = [];
            if (typeof m.content === 'string' && m.content) {
                parts.push({ type: 'output_text', text: m.content });
            }
            else if (Array.isArray(m.content)) {
                for (const p of m.content) {
                    if (p?.type === 'text' && typeof p.text === 'string' && p.text) {
                        parts.push({ type: 'output_text', text: p.text });
                    }
                }
            }
            if (parts.length > 0) {
                input.push({ type: 'message', role: 'assistant', content: parts });
            }
            if (Array.isArray(m.tool_calls)) {
                for (const tc of m.tool_calls) {
                    input.push({
                        type: 'function_call',
                        call_id: String(tc.id || `call_${crypto.randomBytes(4).toString('hex')}`),
                        name: String(tc.function?.name || 'tool'),
                        arguments: typeof tc.function?.arguments === 'string'
                            ? tc.function.arguments
                            : JSON.stringify(tc.function?.arguments ?? {}),
                    });
                }
            }
            continue;
        }
        const content = [];
        if (typeof m.content === 'string') {
            content.push({ type: 'input_text', text: m.content });
        }
        else if (Array.isArray(m.content)) {
            for (const p of m.content) {
                if (p?.type === 'text' && typeof p.text === 'string') {
                    content.push({ type: 'input_text', text: p.text });
                }
                else if (p?.type === 'image_url') {
                    const imgUrl = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
                    if (imgUrl)
                        content.push({ type: 'input_image', image_url: String(imgUrl) });
                }
            }
        }
        if (content.length > 0) {
            input.push({ type: 'message', role: 'user', content });
        }
    }
    if (input.length === 0) {
        input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: ' ' }] });
    }
    const out = { model, input, stream: Boolean(stream) };
    if (sysParts.length > 0)
        out.instructions = sysParts.join('\n\n');
    if (chatBody.max_tokens != null || chatBody.max_completion_tokens != null) {
        const maxOut = Number(chatBody.max_completion_tokens ?? chatBody.max_tokens);
        if (Number.isFinite(maxOut) && maxOut > 0)
            out.max_output_tokens = Math.trunc(maxOut);
    }
    if (chatBody.temperature != null)
        out.temperature = chatBody.temperature;
    if (chatBody.top_p != null)
        out.top_p = chatBody.top_p;
    const eff = normalizeOpenAiReasoningEffort(chatBody.reasoning_effort ?? chatBody.reasoning?.effort);
    if (eff && eff !== 'none') {
        out.reasoning = { effort: eff, summary: 'auto' };
    }
    if (Array.isArray(chatBody.tools) && chatBody.tools.length > 0) {
        out.tools = chatBody.tools.map((t) => {
            if (t?.type === 'function' && t.function) {
                return {
                    type: 'function',
                    name: t.function.name,
                    description: t.function.description || '',
                    parameters: t.function.parameters || { type: 'object', properties: {} },
                    ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
                };
            }
            return t;
        });
    }
    if (chatBody.tool_choice !== undefined) {
        if (chatBody.tool_choice &&
            typeof chatBody.tool_choice === 'object' &&
            chatBody.tool_choice.type === 'function' &&
            chatBody.tool_choice.function?.name) {
            out.tool_choice = { type: 'function', name: String(chatBody.tool_choice.function.name) };
        }
        else {
            out.tool_choice = chatBody.tool_choice;
        }
    }
    return out;
}

function sanitizeSchemaForGemini(schema) {
    if (!schema || typeof schema !== 'object')
        return schema;
    if (Array.isArray(schema))
        return schema.map(sanitizeSchemaForGemini);
    const out = {};
    for (const [k, v] of Object.entries(schema)) {
        if (k === '$schema' || k === 'additionalProperties' || k === 'strict' || k === 'examples' || k === 'default' || k === '$id' || k === '$defs' || k === 'definitions') {
            continue;
        }
        if (k === 'type' && Array.isArray(v)) {
            const nonNull = v.filter((x) => x !== 'null');
            out.type = nonNull[0] || 'string';
            if (v.includes('null'))
                out.nullable = true;
            continue;
        }
        out[k] = sanitizeSchemaForGemini(v);
    }
    return out;
}

export function openAiChatToGeminiBody(chatBody, model = '') {
    const messages = Array.isArray(chatBody?.messages) ? sanitizeToolHistory(chatBody.messages).messages : [];
    const sysParts = [];
    const contents = [];
    const callIdToName = new Map();

    const pushContent = (role, parts) => {
        if (!parts.length)
            return;
        const prev = contents[contents.length - 1];
        if (prev && prev.role === role) {
            prev.parts.push(...parts);
        }
        else {
            contents.push({ role, parts: [...parts] });
        }
    };

    for (const m of messages) {
        if (!m || typeof m !== 'object')
            continue;
        const role = String(m.role || 'user');
        if (role === 'system' || role === 'developer') {
            if (typeof m.content === 'string' && m.content.trim()) {
                sysParts.push(m.content);
            }
            else if (Array.isArray(m.content)) {
                const txt = m.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
                if (txt.trim())
                    sysParts.push(txt);
            }
            continue;
        }
        if (role === 'assistant') {
            const parts = [];
            if (typeof m.content === 'string' && m.content) {
                parts.push({ text: m.content });
            }
            else if (Array.isArray(m.content)) {
                for (const p of m.content) {
                    if (p?.type === 'text' && typeof p.text === 'string' && p.text) {
                        parts.push({ text: p.text });
                    }
                }
            }
            if (Array.isArray(m.tool_calls)) {
                for (const tc of m.tool_calls) {
                    const name = String(tc.function?.name || tc.name || 'tool');
                    if (tc.id)
                        callIdToName.set(String(tc.id), name);
                    let argsObj = {};
                    const rawArgs = tc.function?.arguments ?? tc.arguments;
                    if (typeof rawArgs === 'string' && rawArgs.trim()) {
                        try {
                            const parsed = JSON.parse(rawArgs);
                            argsObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
                        }
                        catch {
                            argsObj = { raw: rawArgs };
                        }
                    }
                    else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
                        argsObj = rawArgs;
                    }
                    parts.push({ functionCall: { name, args: argsObj } });
                }
            }
            pushContent('model', parts.length ? parts : [{ text: ' ' }]);
            continue;
        }
        if (role === 'tool') {
            const fnName = String(m.name || callIdToName.get(String(m.tool_call_id || '')) || 'tool');
            let respObj;
            if (typeof m.content === 'string') {
                try {
                    const parsed = JSON.parse(m.content);
                    respObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { result: m.content };
                }
                catch {
                    respObj = { result: m.content };
                }
            }
            else if (m.content && typeof m.content === 'object' && !Array.isArray(m.content)) {
                respObj = m.content;
            }
            else {
                respObj = { result: m.content ?? '' };
            }
            pushContent('user', [{ functionResponse: { name: fnName, response: respObj } }]);
            continue;
        }
        const parts = [];
        if (typeof m.content === 'string') {
            parts.push({ text: m.content });
        }
        else if (Array.isArray(m.content)) {
            for (const p of m.content) {
                if (typeof p === 'string' && p) {
                    parts.push({ text: p });
                }
                else if (p?.type === 'text' && typeof p.text === 'string') {
                    parts.push({ text: p.text });
                }
                else if (p?.type === 'image_url') {
                    const imgUrl = typeof p.image_url === 'string' ? p.image_url : String(p.image_url?.url || '');
                    const dm = imgUrl.match(/^data:([^;,]+)(?:;[^,]*?)?;base64,(.+)$/s);
                    if (dm) {
                        parts.push({ inlineData: { mimeType: dm[1], data: dm[2] } });
                    }
                    else if (imgUrl) {
                        parts.push({ fileData: { fileUri: imgUrl, mimeType: 'image/jpeg' } });
                    }
                }
            }
        }
        pushContent('user', parts.length ? parts : [{ text: ' ' }]);
    }

    if (contents.length === 0) {
        contents.push({ role: 'user', parts: [{ text: ' ' }] });
    }

    const out = { contents };
    if (sysParts.length > 0) {
        out.systemInstruction = { parts: [{ text: sysParts.join('\n\n') }] };
    }
    const genCfg = {};
    if (chatBody.max_tokens != null || chatBody.max_completion_tokens != null) {
        const maxOut = Number(chatBody.max_completion_tokens ?? chatBody.max_tokens);
        if (Number.isFinite(maxOut) && maxOut > 0)
            genCfg.maxOutputTokens = Math.trunc(maxOut);
    }
    if (chatBody.temperature != null)
        genCfg.temperature = chatBody.temperature;
    if (chatBody.top_p != null)
        genCfg.topP = chatBody.top_p;
    if (chatBody.stop != null) {
        genCfg.stopSequences = Array.isArray(chatBody.stop) ? chatBody.stop.map(String) : [String(chatBody.stop)];
    }
    const eff = normalizeOpenAiReasoningEffort(chatBody.reasoning_effort ?? chatBody.reasoning?.effort);
    const modelStr = String(model || chatBody.model || '').toLowerCase();
    const isGeminiProOr3 = /gemini-(?:2\.5-pro|3)/.test(modelStr);
    if (eff === 'none') {
        if (!isGeminiProOr3) {
            genCfg.thinkingConfig = { thinkingBudget: 0 };
        }
    }
    else if (eff) {
        const budgetMap = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 24576 };
        genCfg.thinkingConfig = { includeThoughts: true, thinkingBudget: budgetMap[eff] ?? 8192 };
    }
    // Forward multimodal output modalities (e.g. modalities: ['text', 'image'] for Gemini image generation)
    const rawMods = Array.isArray(chatBody.modalities) ? chatBody.modalities : Array.isArray(chatBody.response_modalities) ? chatBody.response_modalities : null;
    if (rawMods && rawMods.length > 0) {
        const mappedMods = Array.from(new Set(rawMods
            .map((x) => String(x || '').trim().toUpperCase())
            .filter((x) => x === 'TEXT' || x === 'IMAGE' || x === 'AUDIO')));
        if (mappedMods.length > 0) {
            genCfg.responseModalities = mappedMods;
        }
    }
    else if (/(?:gemini.*image|nano-banana)/i.test(modelStr)) {
        genCfg.responseModalities = ['TEXT', 'IMAGE'];
    }
    const rawImgCfg = chatBody.image_config || chatBody.imageConfig;
    if (rawImgCfg && typeof rawImgCfg === 'object' && !Array.isArray(rawImgCfg)) {
        const imgCfg = {};
        if (rawImgCfg.aspectRatio || rawImgCfg.aspect_ratio)
            imgCfg.aspectRatio = String(rawImgCfg.aspectRatio || rawImgCfg.aspect_ratio);
        if (rawImgCfg.imageSize || rawImgCfg.image_size)
            imgCfg.imageSize = String(rawImgCfg.imageSize || rawImgCfg.image_size);
        if (Object.keys(imgCfg).length > 0)
            genCfg.imageConfig = imgCfg;
    }
    if (Object.keys(genCfg).length > 0) {
        out.generationConfig = genCfg;
    }
    if (Array.isArray(chatBody.tools) && chatBody.tools.length > 0) {
        const decls = [];
        let wantsGoogleSearch = false;
        for (const t of chatBody.tools) {
            const rawType = String(t?.type || '').trim().toLowerCase();
            if (rawType === 'web_search' || rawType === 'web_search_preview' || rawType === 'google_search') {
                wantsGoogleSearch = true;
                continue;
            }
            if (t?.type === 'function' && t.function?.name) {
                decls.push({
                    name: String(t.function.name),
                    description: String(t.function.description || ''),
                    parameters: sanitizeSchemaForGemini(t.function.parameters || { type: 'object', properties: {} }),
                });
            }
        }
        const gemTools = [];
        if (decls.length > 0)
            gemTools.push({ functionDeclarations: decls });
        if (wantsGoogleSearch)
            gemTools.push({ googleSearch: {} });
        if (gemTools.length > 0) {
            out.tools = gemTools;
        }
    }
    else if (chatBody.web_search_options && typeof chatBody.web_search_options === 'object') {
        out.tools = [{ googleSearch: {} }];
    }
    if (chatBody.tool_choice !== undefined && out.tools) {
        const tc = chatBody.tool_choice;
        if (tc === 'none') {
            out.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
        }
        else if (tc === 'required' || (tc && typeof tc === 'object' && tc.type === 'any')) {
            out.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
        }
        else if (tc === 'auto') {
            out.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
        }
        else if (tc && typeof tc === 'object' && tc.type === 'function' && tc.function?.name) {
            out.toolConfig = {
                functionCallingConfig: {
                    mode: 'ANY',
                    allowedFunctionNames: [String(tc.function.name)],
                },
            };
        }
    }
    return out;
}

function inferOpenCodeCapabilities(m) {
    const id = String(m?.id || m?.model || '').trim();
    const low = id.toLowerCase();
    const maxInput = Number(m?.limit?.context ?? m?.limit?.input ?? m?.context_length ?? m?.max_input_tokens ?? m?.context_window ?? 0) || undefined;
    const maxOutput = Number(m?.limit?.output ?? m?.max_output_tokens ?? m?.max_completion_tokens ?? 0) || undefined;
    const toolsSupported = m?.capabilities?.tools?.supported !== undefined
        ? Boolean(m.capabilities.tools.supported)
        : true;
    const isReasoning = m?.capabilities?.reasoning?.supported !== undefined
        ? Boolean(m.capabilities.reasoning.supported)
        : /o1|o3|o4|reasoner|r1|thinking|claude-|gpt-[5-9]|glm-5|kimi-k|deepseek-v4|gemini-|grok-|big-pickle|beam-free|seaglass/i.test(low);
    const inputModalities = Array.isArray(m?.modalities?.input) ? m.modalities.input : [];
    const isVision = inputModalities.length > 0
        ? inputModalities.some((x) => String(x).toLowerCase().startsWith('image/'))
        : /vision|4o|4\.1|gpt-[5-9]|claude-|gemini-|vl/i.test(low);
    const mappedProto = mapRecommendedApiToProtocol(m?.recommended_api, m?.api);
    const inPrice = m?.cost?.text?.input?.price;
    const outPrice = m?.cost?.text?.output?.price;
    const isFree = (inPrice === 0 && outPrice === 0) || /-free$/i.test(id);
    const credits = isFree
        ? 'Free'
        : (Number.isFinite(Number(inPrice)) && Number.isFinite(Number(outPrice)) && (Number(inPrice) > 0 || Number(outPrice) > 0))
            ? `$${inPrice}/$${outPrice}`
            : undefined;
    return {
        chat: true,
        tools: toolsSupported,
        vision: isVision,
        reasoning: isReasoning,
        ...(mappedProto ? { upstreamProtocol: mappedProto } : {}),
        ...(isFree ? { free: true } : {}),
        ...(credits ? { credits } : {}),
        ...(maxInput ? { maxInputTokens: maxInput } : {}),
        ...(maxOutput ? { maxOutputTokens: maxOutput } : {}),
        syncedAt: Date.now(),
    };
}


/** Engine-mode request: the hub keeps protocol conversion, the engine does the camouflage. */
export function prepareOpenCodeEngineRequest(account, req) {
    const apiKey = assertValidOpenCodeEngineKey(account.credentials?.apiKey || account.credentials?.accessToken);
    const baseUrl = normalizeOpenCodeEngineBaseUrl(account.credentials?.baseUrl || account.credentials?.endpoint || OPENCODE_ENGINE_DEFAULT_BASE_URL);
    const model = String(req.upstreamModel || req.model || '').trim().replace(/^opencode\//i, '');
    // Engine mode always speaks OpenAI Chat on the hub side: opencode2api
    // exposes /v1/chat/completions, /v1/responses and /v1/messages, and its
    // official-prompt/tool shaping lives on the chat path. Using chat for all
    // client protocols keeps one code path and lets the engine transcode.
    const upstreamProto = 'openai-chat';
    const url = buildOpenCodeEngineUrl(baseUrl, upstreamProto, model, Boolean(req.stream));
    const headers = buildOpenCodeEngineHeaders(apiKey, upstreamProto);
    // Preserve an official OpenCode client's own session/project headers: the
    // engine keeps official session IDs verbatim (upstream prompt-cache affinity)
    // and only mints scoped ids when the client sends none.
    for (const hk of ['x-session-id', 'x-session-affinity', 'x-opencode-session', 'x-opencode-session-id', 'x-opencode-project', 'x-opencode-request']) {
        const val = req.clientHeaders?.[hk];
        if (typeof val === 'string' && val.trim())
            headers[hk] = val.trim();
    }
    const body = { ...req.body, model, stream: Boolean(req.stream) };
    if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
        body.max_tokens = body.max_completion_tokens;
    }
    for (const drop of ['max_completion_tokens', 'text', 'prompt_cache_key', 'output_config', 'context_management', 'metadata', 'thinking']) {
        delete body[drop];
    }
    if (Array.isArray(body.messages)) {
        const roleFixed = body.messages.map((m) => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m));
        body.messages = sanitizeToolHistory(roleFixed).messages.map((m) => {
            if (m && typeof m === 'object' && ('thinking_signature' in m || '_redacted_thinking' in m || '_thinking_blocks' in m)) {
                const copy = { ...m };
                delete copy.thinking_signature;
                delete copy._redacted_thinking;
                delete copy._thinking_blocks;
                return copy;
            }
            return m;
        });
    }
    if (/\bkimi\b/i.test(model)) {
        body.temperature = 1;
        delete body.top_p;
    }
    if (body.reasoning && typeof body.reasoning === 'object') {
        const eff = body.reasoning.effort;
        if (body.reasoning_effort === undefined && typeof eff === 'string' && eff.trim()) {
            body.reasoning_effort = eff.trim();
        }
        delete body.reasoning;
    }
    if (body.reasoning_effort !== undefined) {
        const normEff = normalizeOpenAiReasoningEffort(body.reasoning_effort);
        if (normEff)
            body.reasoning_effort = normEff;
        else
            delete body.reasoning_effort;
    }
    if (req.stream && !body.stream_options) {
        body.stream_options = { include_usage: true };
    }
    return {
        url,
        method: 'POST',
        headers,
        body,
        disguiseReport: `opencode2api Engine → ${model} (Bun TLS + official prompt/toolset)`,
        upstreamProtocol: upstreamProto,
    };
}

export function createOpenCodeChannel(transport) {
    return {
        meta: {
            id: 'opencode',
            name: 'OpenCode Zen',
            shortName: 'OpenCode',
            region: 'intl',
            badge: 'opencode.ai/zen',
            description: 'OpenCode Zen 分舱：支持「官方 Console API Key 直连」与「本地 opencode2api 引擎」两种接入。引擎模式由本机 opencode2api 承担官方客户端伪装（Bun/TLS 指纹、OpenCode 1.x/2.x UA、x-opencode-* 会话头、官方系统提示词与工具集注入、客户端工具改名与响应还原），适用于匿名免费模型与需要 1:1 伪装的场景。',
            defaultEndpoint: OPENCODE_DEFAULT_BASE_URL,
            defaultMaxConcurrency: 5,
            defaultCheckinCron: '0 9 * * *',
            defaultClaimCron: '0 9 * * *',
            loginModes: [
                {
                    id: 'token',
                    label: '官方 API Key 接入（OpenCode Console）',
                    description: '在 https://opencode.ai/console 创建个人 API Key 后填入即可接入标准官方 Zen 端点，自动校验并同步可用对话模型。',
                },
                {
                    id: 'engine',
                    label: '本地 opencode2api 引擎（匿名免费模型 / 1:1 伪装）',
                    description: '引擎跑在 127.0.0.1:18080，由其完成 OpenAI Chat ↔ Anthropic Responses 协议转换与官方客户端伪装；本舱只需填写引擎 server_key。不填 apiKey 时使用引擎的匿名免费通道。',
                },
            ],
            authFields: [
                { key: 'apiKey', label: 'API Key（官方 Console Key，或本地引擎 server_key）', type: 'password', required: false, placeholder: '官方 Key 或 opencode2api config.json 里的 server_key' },
                { key: 'engineMode', label: '接入模式', type: 'select', default: 'direct', options: [
                    { label: '官方 API Key 直连', value: 'direct' },
                    { label: '本地 opencode2api 引擎（伪装）', value: 'opencode2api' },
                ] },
                { key: 'engineBaseUrl', label: '引擎地址（引擎模式）', type: 'text', required: false, placeholder: OPENCODE_ENGINE_DEFAULT_BASE_URL },
                { key: 'baseUrl', label: 'Zen Base URL（默认官方地址）', type: 'text', default: OPENCODE_DEFAULT_BASE_URL, required: false, placeholder: OPENCODE_DEFAULT_BASE_URL },
                {
                    key: 'upstreamProtocol',
                    label: '上游协议适配',
                    type: 'select',
                    default: 'auto',
                    options: [
                        { label: '自动按模型适配（Claude/QwenPlus→Messages / GPT/Grok/Muse→Responses / Gemini→GenerateContent / 其余→Chat）', value: 'auto' },
                        { label: '固定 OpenAI Chat (/chat/completions)', value: 'openai-chat' },
                        { label: '固定 Anthropic Messages (/messages)', value: 'anthropic-messages' },
                        { label: '固定 OpenAI Responses (/responses)', value: 'openai-responses' },
                        { label: '固定 Google Gemini (/models/:generateContent)', value: 'google-gemini' },
                    ],
                },
                { key: 'orgId', label: 'Workspace / Org ID（可选，x-opencode-org-id）', type: 'text', required: false, placeholder: '可选，多工作区账号可填写' },
            ],
            activities: [
                {
                    id: 'probe_balance',
                    name: '校验官方 API Key 与模型目录',
                    description: '调用官方 GET /zen/v1/models 验证 API Key 有效性、接口延迟与当前可用对话模型数量',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            defaultModels: [
                {
                    modelId: 'big-pickle',
                    upstreamId: 'big-pickle',
                    displayName: 'Big Pickle (Free)',
                    aliases: ['opencode/big-pickle'],
                    capabilities: { chat: true, tools: true, reasoning: true, free: true, upstreamProtocol: 'openai-chat', maxInputTokens: 200000, maxOutputTokens: 32000 },
                },
                {
                    modelId: 'deepseek-v4.1-flash-free',
                    upstreamId: 'deepseek-v4.1-flash-free',
                    displayName: 'DeepSeek V4.1 Flash (Free)',
                    aliases: ['opencode/deepseek-v4.1-flash-free'],
                    capabilities: { chat: true, tools: true, vision: true, reasoning: true, free: true, upstreamProtocol: 'openai-chat', maxInputTokens: 316160, maxOutputTokens: 32000 },
                },
                {
                    modelId: 'mimo-v2.6-flash-free',
                    upstreamId: 'mimo-v2.6-flash-free',
                    displayName: 'MiMo-V2.6-Flash (Free)',
                    aliases: ['opencode/mimo-v2.6-flash-free'],
                    capabilities: { chat: true, tools: true, vision: true, reasoning: true, free: true, upstreamProtocol: 'openai-chat', maxInputTokens: 200000, maxOutputTokens: 32000 },
                },
                {
                    modelId: 'hy4-flash-free',
                    upstreamId: 'hy4-flash-free',
                    displayName: 'Hy4 Flash (Free)',
                    aliases: ['opencode/hy4-flash-free'],
                    capabilities: { chat: true, tools: true, vision: true, reasoning: true, free: true, upstreamProtocol: 'openai-chat', maxInputTokens: 1048576, maxOutputTokens: 65536 },
                },
                {
                    modelId: 'beam-free',
                    upstreamId: 'beam-free',
                    displayName: 'Beam (Free)',
                    aliases: ['opencode/beam-free'],
                    capabilities: { chat: true, tools: true, reasoning: true, free: true, upstreamProtocol: 'openai-chat', maxInputTokens: 1048576, maxOutputTokens: 131072 },
                },
                {
                    modelId: 'claude-sonnet-4-6',
                    upstreamId: 'claude-sonnet-4-6',
                    displayName: 'Claude Sonnet 4.6',
                    aliases: ['opencode/claude-sonnet-4-6'],
                    capabilities: { chat: true, tools: true, vision: true, reasoning: true, upstreamProtocol: 'anthropic-messages', maxInputTokens: 1000000, maxOutputTokens: 128000 },
                },
                {
                    modelId: 'claude-opus-4-6',
                    upstreamId: 'claude-opus-4-6',
                    displayName: 'Claude Opus 4.6',
                    aliases: ['opencode/claude-opus-4-6'],
                    capabilities: { chat: true, tools: true, vision: true, reasoning: true, upstreamProtocol: 'anthropic-messages', maxInputTokens: 1000000, maxOutputTokens: 128000 },
                },
                {
                    modelId: 'gpt-5.4',
                    upstreamId: 'gpt-5.4',
                    displayName: 'GPT-5.4',
                    aliases: ['opencode/gpt-5.4'],
                    capabilities: { chat: true, tools: true, vision: true, reasoning: true, upstreamProtocol: 'openai-responses', maxInputTokens: 1050000, maxOutputTokens: 128000 },
                },
                {
                    modelId: 'gemini-3.8-flash',
                    upstreamId: 'gemini-3.8-flash',
                    displayName: 'Gemini 3.8 Flash',
                    aliases: ['opencode/gemini-3.8-flash'],
                    capabilities: { chat: true, tools: true, vision: true, reasoning: true, upstreamProtocol: 'google-gemini', maxInputTokens: 1048576, maxOutputTokens: 65536 },
                },
            ],
        },
        prepareChatRequest(account, req) {
            if (isOpenCodeEngineAccount(account)) {
                return prepareOpenCodeEngineRequest(account, req);
            }
            const apiKey = assertValidOpenCodeApiKey(account.credentials?.apiKey || account.credentials?.accessToken);
            const baseUrl = normalizeOpenCodeBaseUrl(account.credentials?.baseUrl || account.credentials?.endpoint);
            const orgId = account.credentials?.orgId;
            const model = String(req.upstreamModel || req.model || '').trim().replace(/^opencode\//i, '');
            const upstreamProto = resolveOpenCodeProtocol(model, account.credentials?.upstreamProtocol);
            const url = buildOpenCodeEndpointUrl(baseUrl, upstreamProto, model, upstreamProto === 'google-gemini' ? true : Boolean(req.stream));
            const headers = buildOpenCodeHeaders(apiKey, upstreamProto, req.clientHeaders, orgId);
            // Direct mode speaks the official OpenCode 1.x client shape to the
            // Zen lane: AI-SDK User-Agent, canonical session/request/project
            // headers (official client sessions pass through verbatim).
            Object.assign(headers, openCodeV1IdentityHeaders(account.id, upstreamProto, req.body, req.clientHeaders));

            if (upstreamProto === 'anthropic-messages') {
                const useNative = req.rawProtocol === 'anthropic' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
                let anthBody = useNative
                    ? { ...req.rawBody, model, stream: Boolean(req.stream) }
                    : { ...openAiChatToAnthropicBody({ ...req.body, model }, model), stream: Boolean(req.stream) };
                if (useNative && req.applyReasoningOverrideToRaw) {
                    const effRaw = req.body?.reasoning_effort;
                    const sEff = typeof effRaw === 'string' ? effRaw.trim().toLowerCase() : '';
                    if (sEff === 'none' || sEff === 'off' || sEff === 'disabled') {
                        anthBody.thinking = { type: 'disabled' };
                    }
                    else if (sEff) {
                        const budgetMap = { minimal: 1024, low: 4096, medium: 10240, high: 20480, xhigh: 32768, max: 32768 };
                        const budget = budgetMap[sEff] ?? 10240;
                        anthBody.thinking = { type: 'enabled', budget_tokens: budget };
                        delete anthBody.temperature;
                        delete anthBody.top_p;
                        delete anthBody.top_k;
                        if (anthBody.tool_choice && typeof anthBody.tool_choice === 'object' && (anthBody.tool_choice.type === 'any' || anthBody.tool_choice.type === 'tool')) {
                            anthBody.tool_choice = { type: 'auto' };
                        }
                        const curMax = Number(anthBody.max_tokens ?? 0);
                        if (!Number.isFinite(curMax) || curMax <= budget) {
                            anthBody.max_tokens = budget + 4096;
                        }
                    }
                }
                if (!isOfficialAnthropicEndpoint(url)) {
                    anthBody = sanitizeThirdPartyAnthropicBody(anthBody, { model, clientBeta: req.clientHeaders?.['anthropic-beta'] });
                }
                return {
                    url,
                    method: 'POST',
                    headers,
                    body: anthBody,
                    disguiseReport: `OpenCode Zen 官方 API [Anthropic Messages${useNative ? ' 原生透传' : ''} → ${model}]`,
                    upstreamProtocol: 'anthropic-messages',
                };
            }

            if (upstreamProto === 'openai-responses') {
                const useNative = req.rawProtocol === 'responses' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
                let respBody;
                if (useNative) {
                    respBody = sanitizeNativeResponsesBody(req.rawBody, {
                        allowNativeCompactionTrigger: false,
                        stripPreviousResponseId: Boolean(req.isFailoverAttempt || !req.stickyHit),
                    });
                    respBody.model = model;
                    respBody.stream = Boolean(req.stream);
                    if (req.applyReasoningOverrideToRaw) {
                        const normEff = normalizeOpenAiReasoningEffort(req.body?.reasoning_effort);
                        if (normEff === 'none') {
                            delete respBody.reasoning;
                        }
                        else if (normEff) {
                            respBody.reasoning = { ...(typeof respBody.reasoning === 'object' && respBody.reasoning ? respBody.reasoning : {}), effort: normEff };
                        }
                    }
                }
                else {
                    respBody = openAiChatToResponsesBody(req.body, model, req.stream);
                }
                return {
                    url,
                    method: 'POST',
                    headers,
                    body: respBody,
                    disguiseReport: `OpenCode Zen 官方 API [OpenAI Responses${useNative ? ' 原生透传' : ''} → ${model}]`,
                    upstreamProtocol: 'openai-responses',
                };
            }

            if (upstreamProto === 'google-gemini') {
                const gemBody = openAiChatToGeminiBody(req.body, model);
                return {
                    url,
                    method: 'POST',
                    headers,
                    body: gemBody,
                    disguiseReport: `OpenCode Zen 官方 API [Google Gemini → ${model}]`,
                    upstreamProtocol: 'google-gemini',
                    forceUpstreamStream: true,
                };
            }

            const body = { ...req.body, model, stream: Boolean(req.stream) };
            if (body.max_tokens === undefined && body.max_completion_tokens !== undefined) {
                body.max_tokens = body.max_completion_tokens;
            }
            for (const drop of ['max_completion_tokens', 'text', 'prompt_cache_key', 'output_config', 'context_management', 'thinking']) {
                delete body[drop];
            }
            if (req.rawProtocol && req.rawProtocol !== 'openai') {
                if (req.rawProtocol === 'anthropic' || req.rawProtocol === 'responses') {
                    delete body.metadata;
                }
            }
            if (Array.isArray(body.messages)) {
                const roleFixed = body.messages.map((m) => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m));
                body.messages = sanitizeToolHistory(roleFixed).messages.map((m) => {
                    if (m && typeof m === 'object' && ('thinking_signature' in m || '_redacted_thinking' in m || '_thinking_blocks' in m)) {
                        const copy = { ...m };
                        delete copy.thinking_signature;
                        delete copy._redacted_thinking;
                        delete copy._thinking_blocks;
                        return copy;
                    }
                    return m;
                });
            }
            if (/\bkimi\b/i.test(model)) {
                body.temperature = 1;
                delete body.top_p;
            }
            if (body.reasoning && typeof body.reasoning === 'object') {
                const eff = body.reasoning.effort;
                if (body.reasoning_effort === undefined && typeof eff === 'string' && eff.trim()) {
                    body.reasoning_effort = eff.trim();
                }
                delete body.reasoning;
            }
            if (body.reasoning_effort !== undefined) {
                const normEff = normalizeOpenAiReasoningEffort(body.reasoning_effort);
                if (normEff)
                    body.reasoning_effort = normEff;
                else
                    delete body.reasoning_effort;
            }
            if (req.stream && !body.stream_options) {
                body.stream_options = { include_usage: true };
            }
            return {
                url,
                method: 'POST',
                headers,
                body,
                disguiseReport: `OpenCode Zen 官方 API [OpenAI Chat → ${model}]`,
                upstreamProtocol: 'openai-chat',
            };
        },
        classifyUpstreamError(status, body) {
            if (status === 401)
                return 'token_expired';
            if (status === 529)
                return 'concurrency_limited';
            if (status === 429 || status === 402)
                return 'quota_limited';
            const txt = JSON.stringify(body || '').toLowerCase();
            if (status === 400 && /content.?filter|content.?policy|safety|guardrail|sensitive|blocked/i.test(txt)) {
                return 'content_blocked';
            }
            if (status === 403) {
                if (!isContextLengthError(status, txt) && (txt.includes('quota') || txt.includes('limit') || txt.includes('balance') || txt.includes('credit') || txt.includes('insufficient'))) {
                    return 'quota_limited';
                }
                return 'token_expired';
            }
            if (status === 400 || status === 404 || status === 422) {
                if (!isContextLengthError(status, txt) && (txt.includes('insufficient') || txt.includes('quota') || txt.includes('balance') || txt.includes('credit'))) {
                    return 'quota_limited';
                }
                return 'fatal';
            }
            if (status >= 500 || status === 408)
                return 'transient';
            return 'fatal';
        },
        getUpstreamCooldownMs: parseUpstreamQuotaCooldownMs,
        async syncModels(account) {
            if (isOpenCodeEngineAccount(account)) {
                const apiKey = assertValidOpenCodeEngineKey(account.credentials?.apiKey || account.credentials?.accessToken);
                const baseUrl = normalizeOpenCodeEngineBaseUrl(account.credentials?.baseUrl || account.credentials?.endpoint || OPENCODE_ENGINE_DEFAULT_BASE_URL);
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url: `${baseUrl}/models`,
                    headers: buildOpenCodeEngineHeaders(apiKey, 'openai-chat'),
                    timeoutMs: 20_000,
                });
                if (res.status === 401 || res.status === 403) {
                    throw new Error(`opencode2api 引擎鉴权失败 (HTTP ${res.status}): 请检查 server_key`);
                }
                if (res.status < 200 || res.status >= 300) {
                    throw new Error(`opencode2api 引擎 /models 返回 HTTP ${res.status}`);
                }
                const list = Array.isArray(res.data?.data) ? res.data.data : [];
                const seen = new Set();
                const out = [];
                for (const m of list) {
                    const id = String(m?.id || '').trim();
                    if (!id || seen.has(id.toLowerCase()))
                        continue;
                    seen.add(id.toLowerCase());
                    // Carry the engine's upstream metadata into capabilities so the
                    // UI shows real context/output limits (upstream free-tier variants
                    // are often smaller than their paid counterparts, e.g.
                    // deepseek-v4.1-flash-free is 200k while the paid 1M variant).
                    const meta = m?.metadata && typeof m.metadata === 'object' ? m.metadata : {};
                    const modalities = Array.isArray(meta.input_modalities) ? meta.input_modalities : [];
                    const ctxWindow = Number(m.context_window ?? m.context_length ?? meta.context_window ?? 0);
                    // Upstream catalog can under-report (deepseek-v4.1-flash-free is
                    // pinned at 316,160 input tokens by probing on 2026-11-28 while
                    // the catalog says 200k); take the larger of the two.
                    const empiricalInput = OPENCODE_EMPIRICAL_INPUT_LIMITS[id.toLowerCase()] || 0;
                    const ctxFinal = Math.max(ctxWindow, empiricalInput);
                    const maxOut = Number(m.max_output ?? meta.max_output ?? 0);
                    const maxIn = Number(m.metadata?.max_input ?? 0);
                    const cost = m.cost && typeof m.cost === 'object' ? m.cost : {};
                    const isFree = (Number(cost.input ?? 0) === 0 && Number(cost.output ?? 0) === 0) || /-free$/i.test(id);
                    const engineCredits = isFree
                        ? 'Free'
                        : (Number(cost.input || 0) > 0 || Number(cost.output || 0) > 0)
                            ? `$${cost.input ?? 0}/$${cost.output ?? 0}`
                            : undefined;
                    out.push({
                        modelId: id,
                        upstreamId: id,
                        displayName: String(m?.name || id),
                        aliases: id.startsWith('opencode/') ? [] : [`opencode/${id}`],
                        capabilities: {
                            chat: true,
                            tools: meta.tool_call !== false,
                            reasoning: meta.reasoning !== false,
                            vision: modalities.some((x) => { const s = String(x).toLowerCase(); return s === 'image' || s.startsWith('image/'); }),
                            free: isFree,
                            ...(engineCredits ? { credits: engineCredits } : {}),
                            upstreamProtocol: 'openai-chat',
                            ...(ctxFinal > 0 ? { maxInputTokens: Math.trunc(ctxFinal) } : {}),
                            ...(maxIn > 0 ? { maxPromptTokens: Math.trunc(maxIn) } : {}),
                            ...(maxOut > 0 ? { maxOutputTokens: Math.trunc(maxOut) } : {}),
                        },
                    });
                }
                return out;
            }
            const apiKey = assertValidOpenCodeApiKey(account.credentials?.apiKey || account.credentials?.accessToken);
            const baseUrl = normalizeOpenCodeBaseUrl(account.credentials?.baseUrl || account.credentials?.endpoint);
            const orgId = account.credentials?.orgId;
            const url = buildOpenCodeEndpointUrl(baseUrl, 'models');
            const res = await transport.requestJson(account, {
                method: 'GET',
                url,
                headers: buildOpenCodeHeaders(apiKey, 'openai-chat', undefined, orgId),
                timeoutMs: 20_000,
            });
            if (res.status === 401 || res.status === 403) {
                throw new Error(`OpenCode Zen 鉴权失败 (HTTP ${res.status}): 请检查官方 API Key 是否有效`);
            }
            if (res.status < 200 || res.status >= 300) {
                throw new Error(`OpenCode Zen /models 返回 HTTP ${res.status}: ${res.data?.error?.message || res.rawText.slice(0, 120)}`);
            }
            const list = Array.isArray(res.data?.data) ? res.data.data : Array.isArray(res.data?.models) ? res.data.models : [];
            const seen = new Set();
            const out = [];
            for (const m of list) {
                // Skip non-chat modalities (embedding / image / video / audio / realtime / decision)
                if (m?.type && String(m.type).toLowerCase() !== 'chat')
                    continue;
                const id = String(m?.id || m?.model || '').trim();
                if (!id || seen.has(id.toLowerCase()))
                    continue;
                seen.add(id.toLowerCase());
                const caps = inferOpenCodeCapabilities(m);
                if (caps.upstreamProtocol) {
                    MODEL_PROTOCOL_CACHE.set(id.toLowerCase().replace(/^opencode\//i, ''), caps.upstreamProtocol);
                }
                out.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: String(m?.display_name || m?.name || id),
                    aliases: id.startsWith('opencode/') ? [] : [`opencode/${id}`],
                    capabilities: caps,
                });
            }
            return out;
        },
        async executeActivity(activityId, account) {
            if (activityId !== 'probe_balance') {
                return { success: false, message: `OpenCode Zen 不支持动作: ${activityId}` };
            }
            if (isOpenCodeEngineAccount(account)) {
                try {
                    const apiKey = assertValidOpenCodeEngineKey(account.credentials?.apiKey || account.credentials?.accessToken);
                    const baseUrl = normalizeOpenCodeEngineBaseUrl(account.credentials?.baseUrl || account.credentials?.endpoint || OPENCODE_ENGINE_DEFAULT_BASE_URL);
                    const t0 = Date.now();
                    const health = await transport.requestJson(account, { method: 'GET', url: baseUrl.replace(/\/v1$/, '') + '/healthz', timeoutMs: 10_000 });
                    const latencyMs = Math.max(1, Date.now() - t0);
                    const modelsRes = await transport.requestJson(account, { method: 'GET', url: `${baseUrl}/models`, headers: buildOpenCodeEngineHeaders(apiKey, 'openai-chat'), timeoutMs: 10_000 });
                    const list = Array.isArray(modelsRes.data?.data) ? modelsRes.data.data : [];
                    return {
                        success: modelsRes.status >= 200 && modelsRes.status < 300,
                        message: `opencode2api 引擎连通 (${latencyMs}ms · 状态 ${health.data?.status || 'unknown'} · 模型 ${list.length} 个 · 版本 ${health.data?.version || '?'})`,
                        rewardSummary: `${list.length} 模型 · ${latencyMs}ms`,
                        data: { latencyMs, modelsCount: list.length, health: health.data },
                    };
                }
                catch (err) {
                    return { success: false, message: `连接 opencode2api 引擎失败: ${err?.message || String(err)}` };
                }
            }
            let apiKey;
            try {
                apiKey = assertValidOpenCodeApiKey(account.credentials?.apiKey || account.credentials?.accessToken);
            }
            catch (err) {
                return { success: false, message: err?.message || '缺少官方 API Key' };
            }
            const baseUrl = normalizeOpenCodeBaseUrl(account.credentials?.baseUrl || account.credentials?.endpoint);
            const orgId = account.credentials?.orgId;
            const url = buildOpenCodeEndpointUrl(baseUrl, 'models');
            const t0 = Date.now();
            try {
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url,
                    headers: buildOpenCodeHeaders(apiKey, 'openai-chat', undefined, orgId),
                    timeoutMs: 15_000,
                });
                const latencyMs = Math.max(1, Date.now() - t0);
                if (res.status === 401 || res.status === 403) {
                    return { success: false, message: `官方 API Key 无效或已失效 (HTTP ${res.status})` };
                }
                if (res.status < 200 || res.status >= 300) {
                    return { success: false, message: `OpenCode Zen 探活异常 (HTTP ${res.status})，耗时 ${latencyMs}ms` };
                }
                const list = Array.isArray(res.data?.data) ? res.data.data : Array.isArray(res.data?.models) ? res.data.models : [];
                const chatCount = list.filter((m) => !m?.type || String(m.type).toLowerCase() === 'chat').length;
                return {
                    success: true,
                    message: `OpenCode Zen 官方接口连通正常 (${latencyMs}ms · 对话模型 ${chatCount} 个 / 总目录 ${list.length} 个)`,
                    rewardSummary: `${chatCount} 对话模型 · ${latencyMs}ms`,
                    data: { latencyMs, chatModelsCount: chatCount, modelsCount: list.length },
                };
            }
            catch (err) {
                return { success: false, message: `连接 OpenCode Zen 失败: ${err?.message || String(err)}` };
            }
        },
    };
}
