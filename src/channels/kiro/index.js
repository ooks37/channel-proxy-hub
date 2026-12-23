import crypto from 'node:crypto';
import { sanitizeToolHistory } from '../../core/disguise/history-sanitizer.js';
import { parseUpstreamQuotaCooldownMs } from '../../core/router/quota-cooldown.js';
import { isContextLengthError } from '../../core/router/context-window.js';
import { getDynamicClientVersion } from '../../core/disguise/version-sync.js';

// AWS Kiro (Amazon Q Developer / CodeWhisperer) channel.
// Protocol modeled after github.com/jwadow/kiro-gateway (AGPL-3.0), reimplemented
// for zyapi's canonical OpenAI-chat ingress and streaming parser.

export const KIRO_DEFAULT_REGION = (process.env.KIRO_REGION || 'us-east-1').trim() || 'us-east-1';
export const KIRO_API_HOST_TEMPLATE = (process.env.KIRO_API_HOST_TEMPLATE || 'https://runtime.{region}.kiro.dev').trim();
export const KIRO_DESKTOP_REFRESH_TEMPLATE = (process.env.KIRO_DESKTOP_REFRESH_TEMPLATE || 'https://prod.{region}.auth.desktop.kiro.dev/refreshToken').trim();
export const KIRO_SSO_OIDC_TEMPLATE = (process.env.KIRO_SSO_OIDC_TEMPLATE || 'https://oidc.{region}.amazonaws.com/token').trim();
export const KIRO_IDE_VERSION = (process.env.KIRO_IDE_VERSION || '1.7.76').trim() || '1.7.76';
export function getKiroIdeVersion() {
    return getDynamicClientVersion('kiro', KIRO_IDE_VERSION);
}
export const KIRO_MAX_PAYLOAD_BYTES = Number(process.env.KIRO_MAX_PAYLOAD_BYTES || 600_000) || 600_000;
export const KIRO_TOOL_DESCRIPTION_MAX = Number(process.env.KIRO_TOOL_DESCRIPTION_MAX || 10_000) || 10_000;

export const KIRO_FALLBACK_MODELS = [
    { modelId: 'auto', displayName: 'Kiro Auto', aliases: ['auto-kiro', 'kiro-auto'], capabilities: { chat: true, tools: true, vision: true } },
    { modelId: 'claude-sonnet-4', displayName: 'Claude Sonnet 4 (Kiro)', aliases: ['claude-sonnet-4-20250514'], capabilities: { chat: true, tools: true, vision: true } },
    { modelId: 'claude-sonnet-4.5', displayName: 'Claude Sonnet 4.5 (Kiro)', aliases: ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'], capabilities: { chat: true, tools: true, vision: true } },
    { modelId: 'claude-sonnet-4.6', displayName: 'Claude Sonnet 4.6 (Kiro)', aliases: ['claude-sonnet-4-6'], capabilities: { chat: true, tools: true, vision: true } },
    { modelId: 'claude-haiku-4.5', displayName: 'Claude Haiku 4.5 (Kiro)', aliases: ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'], capabilities: { chat: true, tools: true, vision: true } },
    { modelId: 'claude-opus-4.5', displayName: 'Claude Opus 4.5 (Kiro)', aliases: ['claude-opus-4-5'], capabilities: { chat: true, tools: true, vision: true } },
    { modelId: 'claude-opus-4.6', displayName: 'Claude Opus 4.6 (Kiro)', aliases: ['claude-opus-4-6'], capabilities: { chat: true, tools: true, vision: true } },
    { modelId: 'claude-opus-4.7', displayName: 'Claude Opus 4.7 (Kiro)', aliases: ['claude-opus-4-7'], capabilities: { chat: true, tools: true, vision: true } },
    { modelId: 'deepseek-3.2', displayName: 'DeepSeek 3.2 (Kiro)', aliases: ['deepseek-v3.2', 'deepseek-3-2'], capabilities: { chat: true, tools: true } },
    { modelId: 'glm-5', displayName: 'GLM-5 (Kiro)', aliases: [], capabilities: { chat: true, tools: true } },
    { modelId: 'minimax-m2.1', displayName: 'MiniMax M2.1 (Kiro)', aliases: [], capabilities: { chat: true, tools: true } },
    { modelId: 'minimax-m2.5', displayName: 'MiniMax M2.5 (Kiro)', aliases: [], capabilities: { chat: true, tools: true } },
    { modelId: 'qwen3-coder-next', displayName: 'Qwen3 Coder Next (Kiro)', aliases: [], capabilities: { chat: true, tools: true } },
];

function strVal(...candidates) {
    for (const v of candidates) {
        if (typeof v === 'string' && v.trim())
            return v.trim();
    }
    return '';
}

function stripKiroModelSuffix(name) {
    return String(name || '').trim().replace(/\[\d+[mk]\]$/i, '');
}

export function normalizeKiroModel(name) {
    const raw = stripKiroModelSuffix(name);
    if (!raw)
        return raw;
    const lower = raw.toLowerCase();
    const standard = lower.match(/^(claude-(?:haiku|sonnet|opus)-\d+)-(\d{1,2})(?:-(?:\d{8}|latest|\d+))?$/);
    if (standard)
        return `${standard[1]}.${standard[2]}`;
    const noMinor = lower.match(/^(claude-(?:haiku|sonnet|opus)-\d+)(?:-\d{8})?$/);
    if (noMinor)
        return noMinor[1];
    const legacy = lower.match(/^(claude)-(\d+)-(\d+)-(haiku|sonnet|opus)(?:-(?:\d{8}|latest|\d+))?$/);
    if (legacy)
        return `${legacy[1]}-${legacy[2]}.${legacy[3]}-${legacy[4]}`;
    const dotDate = lower.match(/^(claude-(?:\d+\.\d+-)?(?:haiku|sonnet|opus)(?:-\d+\.\d+)?)-\d{8}$/);
    if (dotDate)
        return dotDate[1];
    const inverted = lower.match(/^claude-(\d+)\.(\d+)-(haiku|sonnet|opus)-(.+)$/);
    if (inverted)
        return `claude-${inverted[3]}-${inverted[1]}.${inverted[2]}`;
    return raw;
}

export function resolveKiroEndpoints(account) {
    const creds = account?.credentials || {};
    const region = strVal(creds.region, creds.apiRegion, creds.api_region, process.env.KIRO_REGION, KIRO_DEFAULT_REGION);
    const configuredApi = strVal(creds.apiHost, creds.endpoint, creds.baseUrl, creds.base_url, process.env.KIRO_API_HOST);
    const apiHost = (configuredApi || KIRO_API_HOST_TEMPLATE.replace('{region}', region))
        .replace(/\/+$/, '')
        .replace(/\/generateAssistantResponse$/i, '');
    const refreshUrl = strVal(creds.refreshUrl, process.env.KIRO_REFRESH_URL) ||
        KIRO_DESKTOP_REFRESH_TEMPLATE.replace('{region}', strVal(creds.ssoRegion, region));
    const oidcUrl = strVal(creds.oidcUrl, process.env.KIRO_OIDC_URL) ||
        KIRO_SSO_OIDC_TEMPLATE.replace('{region}', strVal(creds.ssoRegion, region));
    const fingerprint = crypto
        .createHash('sha256')
        .update(`${account?.id || account?.name || 'kiro'}-${account?.fingerprint?.deviceId || 'device'}-kiro-zyapi`)
        .digest('hex');
    return {
        region,
        apiHost,
        refreshUrl,
        oidcUrl,
        profileArn: strVal(creds.profileArn, process.env.KIRO_PROFILE_ARN),
        fingerprint,
        clientId: strVal(creds.clientId, creds.client_id),
        clientSecret: strVal(creds.clientSecret, creds.client_secret),
        refreshToken: strVal(creds.refreshToken, creds.refresh_token),
        accessToken: strVal(creds.accessToken, creds.access_token),
    };
}

export function parseKiroCredentialsInput(raw) {
    let obj = {};
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed)
            throw new Error('Kiro 凭据不能为空');
        if (trimmed.startsWith('{')) {
            try {
                obj = JSON.parse(trimmed);
            }
            catch {
                throw new Error('Kiro 凭据 JSON 格式无效');
            }
            if (!obj || typeof obj !== 'object' || Array.isArray(obj))
                throw new Error('Kiro 凭据 JSON 必须是对象');
        }
        else {
            obj = { refreshToken: trimmed.replace(/^Bearer\s+/i, '').trim() };
        }
    }
    else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        obj = { ...raw };
        const jsonCandidate = strVal(raw.credentialsJson, raw.credentials_json, raw.sessionJson, raw.session_json);
        if (jsonCandidate) {
            try {
                const parsed = JSON.parse(jsonCandidate);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
                    throw new Error('not an object');
                obj = { ...parsed, ...obj };
                delete obj.credentialsJson;
                delete obj.credentials_json;
                delete obj.sessionJson;
                delete obj.session_json;
            }
            catch {
                throw new Error('Kiro 凭据 JSON 格式无效，请粘贴完整 credentials.json 或 refreshToken');
            }
        }
    }
    else {
        throw new Error('Kiro 凭据必须为 JSON 或 refreshToken 字符串');
    }
    const refreshToken = strVal(obj.refreshToken, obj.refresh_token).replace(/^Bearer\s+/i, '').trim();
    const accessToken = strVal(obj.accessToken, obj.access_token).replace(/^Bearer\s+/i, '').trim();
    if (!refreshToken && !accessToken)
        throw new Error('Kiro 账号必须提供 refreshToken 或 accessToken');
    const credentials = {};
    if (refreshToken)
        credentials.refreshToken = refreshToken;
    if (accessToken)
        credentials.accessToken = accessToken;
    for (const [key, aliases] of Object.entries({
        profileArn: ['profileArn', 'profile_arn'],
        region: ['region'],
        clientId: ['clientId', 'client_id'],
        clientSecret: ['clientSecret', 'client_secret'],
        clientIdHash: ['clientIdHash', 'client_id_hash'],
        ssoRegion: ['ssoRegion', 'sso_region'],
        apiRegion: ['apiRegion', 'api_region'],
        endpoint: ['endpoint', 'baseUrl', 'base_url'],
        refreshUrl: ['refreshUrl', 'refresh_url'],
    })) {
        for (const alias of aliases) {
            const val = strVal(obj[alias]);
            if (val) {
                credentials[key] = val;
                break;
            }
        }
    }
    const expiresAt = obj.expiresAt ?? obj.expires_at;
    if (expiresAt != null && expiresAt !== '') {
        const n = Number(expiresAt);
        if (Number.isFinite(n) && n > 0)
            credentials.expiresAt = n < 1e11 ? Math.trunc(n * 1000) : Math.trunc(n);
        else {
            const parsed = Date.parse(String(expiresAt));
            if (Number.isFinite(parsed) && parsed > 0)
                credentials.expiresAt = parsed;
        }
    }
    return { credentials };
}

// Token-mode ingest used by the login manager (manual credentials paste).
export function buildKiroTokenCredentials(input = {}) {
    const raw = input.credentialsJson || input.sessionJson || input.credentials || input.accessToken || input.refreshToken || '';
    const parsed = parseKiroCredentialsInput(raw);
    const credentials = { ...parsed.credentials };
    const overrides = {
        profileArn: input.profileArn,
        region: input.region,
        clientId: input.clientId,
        clientSecret: input.clientSecret,
        endpoint: input.endpoint || input.baseUrl,
    };
    for (const [key, val] of Object.entries(overrides)) {
        const s = strVal(val);
        if (s)
            credentials[key] = s;
    }
    return { credentials, email: strVal(input.email) || null };
}

export function buildKiroHeaders(account, accessToken) {
    const { fingerprint } = resolveKiroEndpoints(account);
    return {
        Authorization: `Bearer ${accessToken || ''}`,
        'Content-Type': 'application/x-amz-json-1.0',
        'x-amz-target': 'AmazonCodeWhispererStreamingService.GenerateAssistantResponse',
        'User-Agent': `aws-sdk-js/1.0.27 ua/2.1 os/win32#10.0.19044 lang/js md/nodejs#22.21.1 api/codewhispererstreaming#1.0.27 m/E KiroIDE-${getKiroIdeVersion()}-${fingerprint}`,
        'x-amz-user-agent': `aws-sdk-js/1.0.27 KiroIDE-${getKiroIdeVersion()}-${fingerprint}`,
        'x-amzn-codewhisperer-optout': 'true',
        'x-amzn-kiro-agent-mode': 'vibe',
        'amz-sdk-invocation-id': crypto.randomUUID(),
        'amz-sdk-request': 'attempt=1; max=3',
        Accept: 'text/event-stream',
    };
}

function extractTextContent(content) {
    if (content == null)
        return '';
    if (typeof content === 'string')
        return content;
    if (Array.isArray(content)) {
        return content
            .map((item) => {
                if (typeof item === 'string')
                    return item;
                if (!item || typeof item !== 'object')
                    return '';
                if (item.type === 'text' && typeof item.text === 'string')
                    return item.text;
                if (typeof item.text === 'string')
                    return item.text;
                return '';
            })
            .join('');
    }
    return String(content);
}

function extractImages(content) {
    const out = [];
    if (!Array.isArray(content))
        return out;
    for (const item of content) {
        if (!item || typeof item !== 'object')
            continue;
        if (item.type === 'image_url') {
            const u = typeof item.image_url === 'string' ? item.image_url : item.image_url?.url;
            if (u)
                out.push(String(u));
        }
        else if (item.type === 'input_image') {
            const u = typeof item.image_url === 'string' ? item.image_url : (item.image_url?.url || item.url);
            if (u)
                out.push(String(u));
        }
        else if (item.type === 'image' && item.source?.data) {
            const mt = item.source.media_type || 'image/png';
            out.push(`data:${mt};base64,${item.source.data}`);
        }
    }
    return out;
}

function toKiroImages(urls) {
    const out = [];
    for (const url of urls) {
        let mediaType = 'image/jpeg';
        let data = String(url);
        if (data.startsWith('data:')) {
            const comma = data.indexOf(',');
            if (comma !== -1) {
                const header = data.slice(5, comma);
                mediaType = header.split(';')[0] || mediaType;
                data = data.slice(comma + 1);
            }
        }
        else if (/^https?:\/\//i.test(data)) {
            // Kiro accepts base64 image bytes only; remote URLs are skipped.
            continue;
        }
        if (!data)
            continue;
        out.push({ format: mediaType.split('/').pop() || 'png', source: { bytes: data } });
    }
    return out;
}

function sanitizeJsonSchema(schema) {
    if (schema == null)
        return {};
    if (typeof schema !== 'object')
        return schema;
    if (Array.isArray(schema))
        return schema.map((item) => (item && typeof item === 'object' ? sanitizeJsonSchema(item) : item));
    const result = {};
    for (const [key, value] of Object.entries(schema)) {
        if (key === 'required' && Array.isArray(value) && value.length === 0)
            continue;
        if (key === 'additionalProperties')
            continue;
        if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
            const props = {};
            for (const [propName, propValue] of Object.entries(value))
                props[propName] = propValue && typeof propValue === 'object' ? sanitizeJsonSchema(propValue) : propValue;
            result[key] = props;
        }
        else if (value && typeof value === 'object') {
            result[key] = sanitizeJsonSchema(value);
        }
        else {
            result[key] = value;
        }
    }
    return result;
}

function shortenKiroToolName(name) {
    const raw = String(name || '').trim();
    if (raw.length <= 64)
        return raw;
    const h = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
    return `${raw.slice(0, 55)}_${h}`;
}

function convertTools(tools) {
    if (!Array.isArray(tools) || tools.length === 0)
        return { tools: [], documentation: '', toolNameMap: {} };
    const converted = [];
    const docs = [];
    const toolNameMap = {};
    for (const tool of tools) {
        const fn = tool?.function && typeof tool.function === 'object' ? tool.function : tool;
        const origName = String(fn?.name || '').trim();
        if (!origName)
            continue;
        const name = shortenKiroToolName(origName);
        if (name !== origName) {
            toolNameMap[name] = origName;
        }
        let description = String(fn?.description || '').trim() || `Tool: ${name}`;
        if (KIRO_TOOL_DESCRIPTION_MAX > 0 && description.length > KIRO_TOOL_DESCRIPTION_MAX) {
            docs.push(`## Tool: ${name}\n\n${description}`);
            description = `[Full documentation in system prompt under '## Tool: ${name}']`;
        }
        const schema = fn?.parameters ?? fn?.input_schema ?? fn?.inputSchema ?? { type: 'object', properties: {} };
        converted.push({
            toolSpecification: {
                name,
                description,
                inputSchema: { json: sanitizeJsonSchema(schema) },
            },
        });
    }
    const documentation = docs.length > 0
        ? `\n\n---\n# Tool Documentation\nThe following tools have detailed documentation that couldn't fit in the tool definition.\n\n${docs.join('\n\n---\n\n')}`
        : '';
    return { tools: converted, documentation, toolNameMap };
}

function messageToUnified(msg) {
    const role = String(msg?.role || 'user');
    const content = msg?.content;
    if (role === 'tool') {
        return {
            role: 'user',
            content: '',
            toolResults: [{
                type: 'tool_result',
                tool_use_id: String(msg.tool_call_id || ''),
                content: extractTextContent(content) || '(empty result)',
            }],
            images: [],
        };
    }
    const text = extractTextContent(content);
    const images = extractImages(content);
    const toolResults = [];
    const toolCalls = [];
    if (Array.isArray(content)) {
        for (const item of content) {
            if (item?.type === 'tool_result') {
                toolResults.push({
                    type: 'tool_result',
                    tool_use_id: String(item.tool_use_id || ''),
                    content: extractTextContent(item.content) || '(empty result)',
                });
            }
        }
    }
    if (Array.isArray(msg?.tool_calls)) {
        for (const tc of msg.tool_calls) {
            const fn = tc?.function ?? {};
            let args = fn.arguments;
            if (typeof args === 'string') {
                try {
                    args = args.trim() ? JSON.parse(args) : {};
                }
                catch {
                    args = {};
                }
            }
            toolCalls.push({
                name: shortenKiroToolName(fn.name || ''),
                input: args && typeof args === 'object' ? args : {},
                toolUseId: String(tc.id || ''),
            });
        }
    }
    return {
        role: role === 'assistant' ? 'assistant' : 'user',
        content: text,
        toolCalls,
        toolResults,
        images,
    };
}

function mergeAdjacent(messages) {
    const out = [];
    for (const msg of messages) {
        const prev = out[out.length - 1];
        if (prev && prev.role === msg.role) {
            prev.content = [prev.content, msg.content].filter(Boolean).join('\n\n');
            if (msg.images?.length)
                prev.images = [...(prev.images || []), ...msg.images];
            if (msg.toolCalls?.length)
                prev.toolCalls = [...(prev.toolCalls || []), ...msg.toolCalls];
            if (msg.toolResults?.length)
                prev.toolResults = [...(prev.toolResults || []), ...msg.toolResults];
            continue;
        }
        out.push({
            ...msg,
            content: msg.content || '',
            images: [...(msg.images || [])],
            toolCalls: [...(msg.toolCalls || [])],
            toolResults: [...(msg.toolResults || [])],
        });
    }
    return out;
}

function ensureAlternating(messages) {
    const out = [];
    for (const msg of messages) {
        const prev = out[out.length - 1];
        if (prev && prev.role === msg.role) {
            out.push({ role: msg.role === 'user' ? 'assistant' : 'user', content: '(empty placeholder)', toolCalls: [], toolResults: [], images: [] });
        }
        out.push(msg);
    }
    return out;
}

function stableConversationId(messages) {
    try {
        const key = messages.slice(0, 3).concat(messages.slice(-1)).map((m) => `${m.role}:${String(m.content || '').slice(0, 120)}`).join('|');
        return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
    }
    catch {
        return crypto.randomUUID();
    }
}

export function buildKiroPayload(body, opts = {}) {
    const rawMessages = Array.isArray(body?.messages) ? body.messages : [];
    const roleFixed = rawMessages.map((m) => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m));
    const messages = sanitizeToolHistory(roleFixed).messages;
    const modelId = normalizeKiroModel(opts.modelId || body?.model || 'auto');
    const profileArn = strVal(opts.profileArn);
    let systemPrompt = '';
    const unified = [];
    for (const msg of messages) {
        if (!msg || typeof msg !== 'object')
            continue;
        if (msg.role === 'system' || msg.role === 'developer') {
            systemPrompt += `${extractTextContent(msg.content)}\n`;
            continue;
        }
        unified.push(messageToUnified(msg));
    }
    systemPrompt = systemPrompt.trim();
    const { tools, documentation, toolNameMap } = convertTools(body?.tools);
    if (opts.toolNameMapOut && typeof opts.toolNameMapOut === 'object') {
        Object.assign(opts.toolNameMapOut, toolNameMap);
    }
    if (documentation)
        systemPrompt = systemPrompt ? `${systemPrompt}${documentation}` : documentation.trim();
    let list = mergeAdjacent(unified);
    if (list.length > 0 && list[0].role !== 'user')
        list.unshift({ role: 'user', content: '(empty placeholder)', toolCalls: [], toolResults: [], images: [] });
    list = ensureAlternating(list);
    if (list.length === 0)
        throw new Error('Kiro 请求没有可用消息');
    const historyMessages = list.length > 1 ? list.slice(0, -1) : [];
    let current = list[list.length - 1];
    if (systemPrompt && historyMessages.length > 0) {
        const first = historyMessages[0];
        if (first.role === 'user')
            first.content = `${systemPrompt}\n\n${first.content}`.trim();
    }
    const history = [];
    for (const msg of historyMessages) {
        if (msg.role === 'user') {
            const input = {
                content: msg.content || '(empty placeholder)',
                modelId,
                origin: 'AI_EDITOR',
            };
            const images = toKiroImages(msg.images || []);
            if (images.length > 0)
                input.images = images;
            const context = {};
            if (msg.toolResults?.length) {
                context.toolResults = msg.toolResults.map((tr) => ({
                    content: [{ text: tr.content || '(empty result)' }],
                    status: 'success',
                    toolUseId: tr.tool_use_id || '',
                }));
            }
            if (Object.keys(context).length > 0)
                input.userInputMessageContext = context;
            history.push({ userInputMessage: input });
        }
        else if (msg.role === 'assistant') {
            const assistant = { content: msg.content || '(empty placeholder)' };
            if (msg.toolCalls?.length)
                assistant.toolUses = msg.toolCalls;
            history.push({ assistantResponseMessage: assistant });
        }
    }
    if (systemPrompt && history.length === 0)
        current = { ...current, content: `${systemPrompt}\n\n${current.content}`.trim() };
    if (current.role === 'assistant') {
        const assistant = { content: current.content || '(empty placeholder)' };
        if (current.toolCalls?.length)
            assistant.toolUses = current.toolCalls;
        history.push({ assistantResponseMessage: assistant });
        current = { role: 'user', content: '(empty placeholder)', toolCalls: [], toolResults: [], images: [] };
    }
    const userInput = {
        content: current.content || '(empty placeholder)',
        modelId,
        origin: 'AI_EDITOR',
    };
    const images = toKiroImages(current.images || []);
    if (images.length > 0)
        userInput.images = images;
    const context = {};
    if (tools.length > 0)
        context.tools = tools;
    if (current.toolResults?.length) {
        context.toolResults = current.toolResults.map((tr) => ({
            content: [{ text: tr.content || '(empty result)' }],
            status: 'success',
            toolUseId: tr.tool_use_id || '',
        }));
    }
    if (Object.keys(context).length > 0)
        userInput.userInputMessageContext = context;
    const payload = {
        conversationState: {
            chatTriggerType: 'MANUAL',
            conversationId: stableConversationId(list),
            currentMessage: { userInputMessage: userInput },
        },
    };
    if (history.length > 0)
        payload.conversationState.history = history;
    if (profileArn)
        payload.profileArn = profileArn;
    // Keep request below Kiro's payload ceiling by dropping oldest complete turns without leaving orphan assistant or toolResults entries.
    let encoded = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    while (encoded > KIRO_MAX_PAYLOAD_BYTES && history.length > 0) {
        history.shift();
        while (history.length > 0 &&
            (history[0].assistantResponseMessage ||
                (history[0].userInputMessage?.userInputMessageContext?.toolResults?.length ?? 0) > 0)) {
            history.shift();
        }
        if (history.length === 0) {
            delete payload.conversationState.history;
            if (userInput.userInputMessageContext?.toolResults?.length) {
                const fallbackText = userInput.userInputMessageContext.toolResults
                    .map((tr) => tr.content?.map((c) => c.text).join('\n') || '')
                    .filter(Boolean)
                    .join('\n');
                if (fallbackText) {
                    userInput.content = `${userInput.content}\n\n[Previous Tool Results]\n${fallbackText}`.trim();
                }
                delete userInput.userInputMessageContext.toolResults;
                if (Object.keys(userInput.userInputMessageContext).length === 0) {
                    delete userInput.userInputMessageContext;
                }
            }
        }
        encoded = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    }
    return payload;
}

function classifyKiroUpstreamError(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const lower = text.toLowerCase();
    if (status === 401 ||
        status === 403 ||
        /(?:access|refresh|id|bearer|auth|security)?[ _-]?token.{0,24}(?:expired|invalid)|(?:expired|invalid).{0,24}(?:access|refresh|id|bearer|auth|security)?[ _-]?token|unauthorized/i.test(lower))
        return 'token_expired';
    if (isContextLengthError(status, lower))
        return 'fatal';
    if (status === 402 || lower.includes('quota') || lower.includes('monthly limit') || lower.includes('allowance'))
        return 'quota_limited';
    if (status === 529 || lower.includes('limitexceededexception') || lower.includes('throttlingexception') || lower.includes('toomanyrequestsexception') || lower.includes('too many concurrent') || lower.includes('concurrent request'))
        return 'concurrency_limited';
    if (status === 429 || lower.includes('throttl'))
        return 'quota_limited';
    if (lower.includes('content filter') || lower.includes('content_filter') || lower.includes('content policy')
        || lower.includes('stopped this reply') || lower.includes('automated check') || lower.includes('did not pass') || lower.includes('guardrail') || lower.includes('blocked'))
        return 'content_blocked';
    if (status === 400 || status === 404 || status === 413 || status === 422)
        return 'fatal';
    if (status >= 500)
        return 'upstream_error';
    return 'transient';
}

export function createKiroChannel(transport) {
    async function refreshCredentials(account) {
        const endpoints = resolveKiroEndpoints(account);
        const refreshToken = endpoints.refreshToken;
        if (!refreshToken)
            throw new Error('Kiro 账号缺少 refreshToken，无法刷新令牌');
        const useOidc = Boolean(endpoints.clientId && endpoints.clientSecret);
        const url = useOidc ? endpoints.oidcUrl : endpoints.refreshUrl;
        const headers = {
            'Content-Type': 'application/json',
            'User-Agent': `KiroIDE-${getKiroIdeVersion()}-${endpoints.fingerprint}`,
        };
        const body = useOidc
            ? {
                grantType: 'refresh_token',
                clientId: endpoints.clientId,
                clientSecret: endpoints.clientSecret,
                refreshToken,
            }
            : { refreshToken };
        const res = await transport.requestJson(account, { method: 'POST', url, headers, body, timeoutMs: 25_000 });
        if (res.status < 200 || res.status >= 300) {
            const msg = res.data?.message || res.data?.error?.message || res.rawText.slice(0, 200) || `HTTP ${res.status}`;
            throw new Error(`Kiro 令牌刷新失败 (HTTP ${res.status}): ${msg}`);
        }
        const data = res.data || {};
        const accessToken = strVal(data.accessToken, data.access_token);
        if (!accessToken)
            throw new Error('Kiro 令牌刷新响应缺少 accessToken');
        const expiresIn = Number(data.expiresIn ?? data.expires_in ?? 3600) || 3600;
        const nextRefresh = strVal(data.refreshToken, data.refresh_token) || refreshToken;
        const profileArn = strVal(data.profileArn, data.profile_arn) || endpoints.profileArn;
        return {
            credentials: {
                ...(account.credentials || {}),
                accessToken,
                refreshToken: nextRefresh,
                expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
                ...(profileArn ? { profileArn } : {}),
            },
        };
    }
    return {
        meta: {
            id: 'kiro',
            name: 'AWS Kiro (Amazon Q Developer)',
            shortName: 'Kiro',
            region: 'intl',
            badge: 'kiro.dev',
            description: 'AWS Kiro / Amazon Q Developer (CodeWhisperer) 独立反代：支持 Kiro Desktop 与 AWS SSO OIDC 双刷新链路、Claude 4.x / DeepSeek / GLM / MiniMax / Qwen 模型、工具调用与图片输入',
            defaultEndpoint: KIRO_API_HOST_TEMPLATE.replace('{region}', KIRO_DEFAULT_REGION),
            defaultMaxConcurrency: 2,
            loginModes: [
                { id: 'poll', label: 'AWS Builder ID 在线授权登录（推荐 · 设备码轮询 / 云端浏览器）', description: '通过 AWS SSO OIDC 设备码流程登录 AWS Builder ID，支持云端隔离浏览器或本地浏览器一键确认后自动入库并支持 OIDC 自动续期' },
                { id: 'token', label: '粘贴 Kiro 凭据 JSON / Refresh Token', description: '支持 credentials.json 全文、纯 refreshToken，或带 clientId/clientSecret 的 AWS SSO OIDC 凭据' },
            ],
            authFields: [
                { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: true, placeholder: 'Kiro Desktop refreshToken 或 AWS SSO refresh_token' },
                { key: 'accessToken', label: 'Access Token（可选）', type: 'password', required: false, placeholder: '留空将自动用 refreshToken 换取' },
                { key: 'profileArn', label: 'Profile ARN（可选）', type: 'text', required: false, placeholder: 'arn:aws:codewhisperer:us-east-1:...:profile/...' },
                { key: 'region', label: 'Region', type: 'text', required: false, default: 'us-east-1', placeholder: 'us-east-1 / eu-central-1' },
                { key: 'clientId', label: 'SSO Client ID（可选）', type: 'text', required: false, placeholder: 'AWS IAM Identity Center OIDC clientId' },
                { key: 'clientSecret', label: 'SSO Client Secret（可选）', type: 'password', required: false, placeholder: 'AWS IAM Identity Center OIDC clientSecret' },
                { key: 'endpoint', label: 'API 端点覆盖（可选）', type: 'text', required: false, placeholder: '默认 https://runtime.{region}.kiro.dev' },
            ],
            defaultModels: KIRO_FALLBACK_MODELS.map((m) => ({
                modelId: m.modelId,
                upstreamId: m.modelId,
                displayName: m.displayName,
                aliases: m.aliases,
                capabilities: m.capabilities,
            })),
            // Kiro/Amazon Q exposes no queryable balance endpoint; keep an empty
            // array so the SPA's 反代专区 card (meta.activities.length) never
            // dereferences undefined.
            activities: [],
        },

        prepareChatRequest(account, req) {
            const endpoints = resolveKiroEndpoints(account);
            const modelId = normalizeKiroModel(req.upstreamModel || req.model || req.body?.model || 'auto');
            const toolNameMap = {};
            const payload = buildKiroPayload(req.body, { modelId, profileArn: endpoints.profileArn, toolNameMapOut: toolNameMap });
            return {
                url: `${endpoints.apiHost}/generateAssistantResponse`,
                method: 'POST',
                headers: buildKiroHeaders(account, endpoints.accessToken),
                body: payload,
                disguiseReport: `Kiro IDE ${getKiroIdeVersion()} · AWS Q Developer / CodeWhisperer · ${endpoints.region}`,
                upstreamProtocol: 'kiro-native',
                forceUpstreamStream: true,
                ...(Object.keys(toolNameMap).length > 0 ? { streamOptions: { toolNameMap } } : {}),
            };
        },

        classifyUpstreamError: classifyKiroUpstreamError,
        getUpstreamCooldownMs: (status, body, headers) => {
            const parsed = parseUpstreamQuotaCooldownMs(status, body, headers);
            return parsed != null ? Math.min(parsed, 6 * 3600_000) : 60_000;
        },
        refreshCredentials,

        async syncModels() {
            return KIRO_FALLBACK_MODELS.map((m) => ({
                modelId: m.modelId,
                upstreamId: m.modelId,
                displayName: m.displayName,
                aliases: m.aliases,
                capabilities: m.capabilities,
            }));
        },
    };
}
