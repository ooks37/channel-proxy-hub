import crypto from 'node:crypto';
import { openAiChatToAnthropicBody } from '../../core/protocol/canonical.js';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';

export const OPENCODE_DEFAULT_BASE_URL = 'https://opencode.ai/zen/v1';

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
    return s.replace(/\/(chat\/completions|messages|responses|models)$/i, '');
}

export function resolveOpenCodeProtocol(modelId, explicitProtocol) {
    const ov = String(explicitProtocol || 'auto').trim().toLowerCase();
    if (ov === 'openai-chat' || ov === 'anthropic-messages' || ov === 'openai-responses') {
        return ov;
    }
    const low = String(modelId || '').trim().toLowerCase();
    if (/^(?:anthropic\/)?claude[-_.]/.test(low)) {
        return 'anthropic-messages';
    }
    if (/^(?:openai\/)?(gpt-5|codex)/.test(low)) {
        return 'openai-responses';
    }
    return 'openai-chat';
}

export function buildOpenCodeEndpointUrl(baseUrl, kind) {
    const root = normalizeOpenCodeBaseUrl(baseUrl);
    if (kind === 'models')
        return `${root}/models`;
    if (kind === 'anthropic-messages')
        return `${root}/messages`;
    if (kind === 'openai-responses')
        return `${root}/responses`;
    return `${root}/chat/completions`;
}

export function buildOpenCodeHeaders(apiKey, protocol, clientHeaders) {
    const cleanKey = assertValidOpenCodeApiKey(apiKey);
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'ZYAPI/2.0',
    };
    if (protocol === 'anthropic-messages') {
        headers['x-api-key'] = cleanKey;
        headers['anthropic-version'] = '2023-06-01';
        if (clientHeaders?.['anthropic-beta']) {
            headers['anthropic-beta'] = clientHeaders['anthropic-beta'];
        }
    }
    else {
        headers.Authorization = `Bearer ${cleanKey}`;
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

function inferOpenCodeCapabilities(m) {
    const id = String(m?.id || m?.model || '').trim();
    const low = id.toLowerCase();
    const maxInput = Number(m?.context_length ?? m?.max_input_tokens ?? m?.context_window ?? 0) || undefined;
    const maxOutput = Number(m?.max_output_tokens ?? m?.max_completion_tokens ?? 0) || undefined;
    const isReasoning = /o1|o3|o4|reasoner|r1|thinking|claude-3-7|claude-sonnet-4|claude-opus-4|gpt-5|glm-5|kimi-k2/i.test(low);
    const isVision = /vision|4o|4\.1|gpt-5|claude-3|claude-sonnet-4|claude-opus-4|gemini|vl/i.test(low);
    return {
        chat: true,
        tools: true,
        vision: isVision,
        reasoning: isReasoning,
        ...(maxInput ? { maxInputTokens: maxInput } : {}),
        ...(maxOutput ? { maxOutputTokens: maxOutput } : {}),
        syncedAt: Date.now(),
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
            description: 'OpenCode Zen 官方 API 反代分舱：使用官方 Console API Key 直连 https://opencode.ai/zen/v1，按模型自动适配 OpenAI Chat / Anthropic Messages / OpenAI Responses 官方协议并支持实时模型目录同步。',
            defaultEndpoint: OPENCODE_DEFAULT_BASE_URL,
            defaultMaxConcurrency: 5,
            defaultCheckinCron: '0 9 * * *',
            defaultClaimCron: '0 9 * * *',
            loginModes: [
                {
                    id: 'token',
                    label: '官方 API Key 接入（OpenCode Console）',
                    description: '在 https://opencode.ai/console 创建个人 API Key 后填入即可接入标准官方 Zen 端点，自动同步可用模型。',
                },
            ],
            authFields: [
                { key: 'apiKey', label: 'OpenCode Zen API Key（官方 Console 获取）', type: 'password', required: true, placeholder: '粘贴您在 opencode.ai/console 创建的官方 API Key' },
                { key: 'baseUrl', label: 'Zen Base URL（默认官方地址）', type: 'text', default: OPENCODE_DEFAULT_BASE_URL, required: false, placeholder: OPENCODE_DEFAULT_BASE_URL },
                {
                    key: 'upstreamProtocol',
                    label: '上游协议适配',
                    type: 'select',
                    default: 'auto',
                    options: [
                        { label: '自动按模型适配（Claude→Messages / GPT-5→Responses / 其余→Chat）', value: 'auto' },
                        { label: '固定 OpenAI Chat (/chat/completions)', value: 'openai-chat' },
                        { label: '固定 Anthropic Messages (/messages)', value: 'anthropic-messages' },
                        { label: '固定 OpenAI Responses (/responses)', value: 'openai-responses' },
                    ],
                },
            ],
            activities: [
                {
                    id: 'probe_balance',
                    name: '校验官方 API Key 与模型目录',
                    description: '调用官方 GET /zen/v1/models 验证 API Key 有效性、接口延迟与当前可用模型数量',
                    category: 'quota',
                    supportsBatch: true,
                },
            ],
            defaultModels: [
                {
                    modelId: 'big-pickle',
                    upstreamId: 'big-pickle',
                    displayName: 'Big Pickle (OpenCode Zen)',
                    aliases: ['opencode/big-pickle'],
                    capabilities: { chat: true, tools: true, reasoning: true },
                },
            ],
        },
        prepareChatRequest(account, req) {
            const apiKey = assertValidOpenCodeApiKey(account.credentials?.apiKey || account.credentials?.accessToken);
            const baseUrl = normalizeOpenCodeBaseUrl(account.credentials?.baseUrl || account.credentials?.endpoint);
            const model = String(req.upstreamModel || req.model || '').trim().replace(/^opencode\//i, '');
            const upstreamProto = resolveOpenCodeProtocol(model, account.credentials?.upstreamProtocol);
            const url = buildOpenCodeEndpointUrl(baseUrl, upstreamProto);
            const headers = buildOpenCodeHeaders(apiKey, upstreamProto, req.clientHeaders);

            if (upstreamProto === 'anthropic-messages') {
                const useNative = req.rawProtocol === 'anthropic' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
                const anthBody = useNative
                    ? { ...req.rawBody, model, stream: Boolean(req.stream) }
                    : { ...openAiChatToAnthropicBody({ ...req.body, model }, model), stream: Boolean(req.stream) };
                return {
                    url,
                    method: 'POST',
                    headers,
                    body: anthBody,
                    disguiseReport: `OpenCode Zen 官方 API [Anthropic Messages → ${model}]`,
                    upstreamProtocol: 'anthropic-messages',
                };
            }

            if (upstreamProto === 'openai-responses') {
                const useNative = req.rawProtocol === 'responses' && req.rawBody && typeof req.rawBody === 'object' && !Array.isArray(req.rawBody);
                const respBody = useNative
                    ? { ...req.rawBody, model, stream: Boolean(req.stream) }
                    : openAiChatToResponsesBody(req.body, model, req.stream);
                return {
                    url,
                    method: 'POST',
                    headers,
                    body: respBody,
                    disguiseReport: `OpenCode Zen 官方 API [OpenAI Responses → ${model}]`,
                    upstreamProtocol: 'openai-responses',
                };
            }

            const body = { ...req.body, model, stream: Boolean(req.stream) };
            if (Array.isArray(body.messages)) {
                body.messages = sanitizeToolHistory(body.messages).messages;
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
            if (status === 429 || status === 402)
                return 'quota_limited';
            const txt = JSON.stringify(body || '').toLowerCase();
            if (status === 403) {
                if (txt.includes('quota') || txt.includes('limit') || txt.includes('balance') || txt.includes('credit')) {
                    return 'quota_limited';
                }
                return 'token_expired';
            }
            if (status >= 500 || status === 408)
                return 'transient';
            return 'fatal';
        },
        getUpstreamCooldownMs: parseUpstreamQuotaCooldownMs,
        async syncModels(account) {
            const apiKey = assertValidOpenCodeApiKey(account.credentials?.apiKey || account.credentials?.accessToken);
            const baseUrl = normalizeOpenCodeBaseUrl(account.credentials?.baseUrl || account.credentials?.endpoint);
            const url = buildOpenCodeEndpointUrl(baseUrl, 'models');
            const res = await transport.requestJson(account, {
                method: 'GET',
                url,
                headers: buildOpenCodeHeaders(apiKey, 'openai-chat'),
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
                const id = String(m?.id || m?.model || '').trim();
                if (!id || seen.has(id.toLowerCase()))
                    continue;
                seen.add(id.toLowerCase());
                out.push({
                    modelId: id,
                    upstreamId: id,
                    displayName: String(m?.display_name || m?.name || id),
                    aliases: id.startsWith('opencode/') ? [] : [`opencode/${id}`],
                    capabilities: inferOpenCodeCapabilities(m),
                });
            }
            return out;
        },
        async executeActivity(activityId, account) {
            if (activityId !== 'probe_balance') {
                return { success: false, message: `OpenCode Zen 不支持动作: ${activityId}` };
            }
            let apiKey;
            try {
                apiKey = assertValidOpenCodeApiKey(account.credentials?.apiKey || account.credentials?.accessToken);
            }
            catch (err) {
                return { success: false, message: err?.message || '缺少官方 API Key' };
            }
            const baseUrl = normalizeOpenCodeBaseUrl(account.credentials?.baseUrl || account.credentials?.endpoint);
            const url = buildOpenCodeEndpointUrl(baseUrl, 'models');
            const t0 = Date.now();
            try {
                const res = await transport.requestJson(account, {
                    method: 'GET',
                    url,
                    headers: buildOpenCodeHeaders(apiKey, 'openai-chat'),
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
                return {
                    success: true,
                    message: `OpenCode Zen 官方接口连通正常 (${latencyMs}ms · 可用模型 ${list.length} 个)`,
                    rewardSummary: `${list.length} 模型 · ${latencyMs}ms`,
                    data: { latencyMs, modelsCount: list.length },
                };
            }
            catch (err) {
                return { success: false, message: `连接 OpenCode Zen 失败: ${err?.message || String(err)}` };
            }
        },
    };
}
